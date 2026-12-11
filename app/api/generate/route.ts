import JSZip from "jszip";
import { NextRequest } from "next/server";

import { renderRunSheetPdf, makeRunSheetFilename } from "@/lib/pdfRunSheet";
import { formatEventDateDisplay } from "@/lib/eventDate";
import { generateCards } from "@/lib/generator";
import {
  normalizeGameTheme,
  parseGameSongsText,
  resolveChallengeSong,
  resolveChallengeSongs,
} from "@/lib/gameInput";
import { loadEventsForPack } from "@/lib/eventFeed";
import { promotionHeaders } from "@/lib/eventFeed/promotionStatus";
import type { NormalisedEvent } from "@/lib/eventFeed";
import {
  loadDefaultLogoPngBytes,
  renderCardsPdf,
  renderEventsPage,
} from "@/lib/pdf";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { cookies } from "next/headers";
import {
  getOrRefreshAccessToken,
  spotifyApiRequest,
  SPOTIFY_COOKIE_ACCESS,
} from "@/lib/spotifyWeb";
import { sortSongsBySpotifyOrder, type SpotifyTrack } from "@/lib/spotifyPlaylistOrder";
import type { Card, ParseResult, Song } from "@/lib/types";
import { sanitizeFilenamePart } from "@/lib/utils";
import { resolveBrandConfig, getBrandFeedConfig } from "@/lib/brands/brandRepo";
import { fetchBrandLogoPngBytes } from "@/lib/brands/brandStorage";
import type { BrandConfig } from "@/lib/brands/types";
import { requireStaff } from "@/lib/auth/routeGuard";
import { reportError } from "@/lib/reportError";
import { resolvePrintStyle, type PrintStyle } from "@/lib/printStyle";

export const runtime = "nodejs";

function asString(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value : "";
}


const COOKIE_REFRESH = "spotify_refresh_token";

/**
 * Fetch playlist tracks from Spotify and return them in playlist order.
 * Returns null on any failure so callers can degrade gracefully to user-input order.
 *
 * Token handling: cookies() returns ReadonlyRequestCookies in Route Handlers so
 * token write-back is not possible here without threading results through to a
 * NextResponse. The generate route is not the primary auth surface — the dedicated
 * /api/spotify/playlist/[id]/tracks route handles rotation. Token rotation here is
 * therefore best-effort: reads use the current cached token, rotated values are
 * discarded. In practice this is rare and the user will re-authenticate naturally
 * on the next interactive Spotify request.
 */
async function fetchSpotifyPlaylistTracks(
  playlistId: string,
  origin: string
): Promise<SpotifyTrack[] | null> {
  if (!playlistId.trim()) return null;

  const cookieStore = await cookies();
  const refreshToken = cookieStore.get(COOKIE_REFRESH)?.value ?? "";
  if (!refreshToken.trim()) return null;

  let accessToken: string;
  try {
    const result = await getOrRefreshAccessToken({
      refreshToken,
      cachedRaw: cookieStore.get(SPOTIFY_COOKIE_ACCESS)?.value ?? null,
      origin,
    });
    accessToken = result.accessToken;
  } catch {
    console.warn("[music-bingo] Could not refresh Spotify token for clipboard ordering — using input order.");
    return null;
  }

  try {
    const tracks: SpotifyTrack[] = [];
    const fields = encodeURIComponent("items(track(id,name,artists(name))),next,total");
    let url: string | null = `https://api.spotify.com/v1/playlists/${encodeURIComponent(playlistId)}/tracks?fields=${fields}&limit=100`;

    while (url) {
      const res = await spotifyApiRequest({ accessToken, url });
      if (!res.ok) {
        console.warn(`[music-bingo] Spotify playlist fetch failed (HTTP ${res.status}) — using input order.`);
        return null;
      }
      const json = (await res.json()) as { items?: unknown[]; next?: string | null };
      for (const item of json.items ?? []) {
        const t = (item as { track?: { id?: string; name?: string; artists?: { name?: string }[] } })?.track;
        if (!t || typeof t.id !== "string") continue;
        const artist = Array.isArray(t.artists) && t.artists.length > 0
          ? String(t.artists[0]?.name ?? "")
          : "";
        tracks.push({ trackId: t.id, title: String(t.name ?? ""), artist });
      }
      url = json.next ?? null;
    }

    return tracks;
  } catch {
    console.warn("[music-bingo] Error fetching Spotify playlist for clipboard ordering — using input order.");
    return null;
  }
}

function makeBundleFilename(eventDate: string): string {
  return `music-bingo-event-pack-${sanitizeFilenamePart(eventDate, "event")}.zip`;
}

function makeGamePdfFilename(eventDate: string, gameNumber: 1 | 2): string {
  return `music-bingo-game-${gameNumber}-${sanitizeFilenamePart(eventDate, "event")}.pdf`;
}

async function renderGamePdfWithEvents(params: {
  cards: Card[];
  eventDate: string;
  theme: string;
  logoLeftPngBytes: Uint8Array | null;
  logoRightPngBytes: Uint8Array | null;
  events: NormalisedEvent[];
  brandConfig: BrandConfig | null;
  style: PrintStyle;
}): Promise<Uint8Array> {
  const cardsPdfBytes = await renderCardsPdf(params.cards, {
    eventDate: params.eventDate,
    theme: params.theme,
    logoLeftPngBytes: params.logoLeftPngBytes,
    logoRightPngBytes: params.logoRightPngBytes,
    showCardId: true,
    brandConfig: params.brandConfig,
    style: params.style,
  });

  const pdf = await PDFDocument.load(cardsPdfBytes);
  const cardPageCount = pdf.getPageCount();

  // The What's-On page is identical for every card sheet. Render it ONCE, then
  // copy it in after each card page. (It was previously re-rendered in full —
  // fresh fonts + QR codes included — once per card page, which scaled O(cards)
  // and dominated generation time.)
  const eventsPdf = await PDFDocument.create();
  const eventsFont = await eventsPdf.embedFont(StandardFonts.Helvetica);
  const eventsFontBold = await eventsPdf.embedFont(StandardFonts.HelveticaBold);
  await renderEventsPage(eventsPdf, eventsFont, eventsFontBold, {
    events: params.events,
    logoLeftPngBytes: params.logoLeftPngBytes,
    logoRightPngBytes: params.logoRightPngBytes,
    brandConfig: params.brandConfig,
    style: params.style,
  });

  // copyPages shares the source page's resources (e.g. the QR image) across all
  // copies made within a single call, so this stays cheap and compact.
  const eventsCopies = await pdf.copyPages(eventsPdf, new Array(cardPageCount).fill(0));
  for (let i = cardPageCount - 1; i >= 0; i--) {
    pdf.insertPage(i + 1, eventsCopies[i]);
  }

  return new Uint8Array(await pdf.save());
}

export async function POST(request: NextRequest) {
  try {
    const gate = await requireStaff(request);
    if (!gate.ok) return gate.response;
    const form = await request.formData();

    const eventDateInput = asString(form.get("event_date")).trim();
    if (!eventDateInput) {
      return new Response("Event date is required.", { status: 400 });
    }
    const eventDateDisplay = formatEventDateDisplay(eventDateInput);
    const printStyle = resolvePrintStyle(asString(form.get("print_style")), eventDateInput);

    const CARDS_PER_PAGE = 3;
    const pagesRaw = asString(form.get("count")).trim() || "40";
    const pages = Number.parseInt(pagesRaw, 10);
    if (!Number.isFinite(pages) || pages < 1 || pages > 200) {
      return new Response("Pages must be a whole number between 1 and 200.", { status: 400 });
    }
    const count = pages * CARDS_PER_PAGE;

    const seed = asString(form.get("seed")).trim();
    const songPlaySecondsRaw = Number(asString(form.get("song_play_seconds")).trim());
    const normalSongSeconds =
      Number.isFinite(songPlaySecondsRaw) && songPlaySecondsRaw > 0
        ? songPlaySecondsRaw
        : undefined;
    const game1SongsText = asString(form.get("game1_songs"));
    const game2SongsText = asString(form.get("game2_songs"));
    const game1Theme = normalizeGameTheme(asString(form.get("game1_theme")));
    const game2Theme = normalizeGameTheme(asString(form.get("game2_theme")));

    const spotifyPlaylistIdGame1 = asString(form.get("spotify_playlist_id_game1")).trim();
    const spotifyPlaylistIdGame2 = asString(form.get("spotify_playlist_id_game2")).trim();
    const game1ChallengeSongTypesRaw = asString(form.get("game1_challenge_song_types"));
    const game2ChallengeSongTypesRaw = asString(form.get("game2_challenge_song_types"));
    const game1IntroSongsJson = asString(form.get("game1_intro_songs"));
    const game2IntroSongsJson = asString(form.get("game2_intro_songs"));

    const g1ChallengeTypes = game1ChallengeSongTypesRaw ? game1ChallengeSongTypesRaw.split(",") : [];
    const g2ChallengeTypes = game2ChallengeSongTypesRaw ? game2ChallengeSongTypesRaw.split(",") : [];
    const g1IntroSongs: Array<{ type: string; artist: string; title: string }> = game1IntroSongsJson
      ? JSON.parse(game1IntroSongsJson)
      : [];
    const g2IntroSongs: Array<{ type: string; artist: string; title: string }> = game2IntroSongsJson
      ? JSON.parse(game2IntroSongsJson)
      : [];

    let parsedGame1: ParseResult;
    let parsedGame2: ParseResult;
    let game1ChallengeSongsList: Song[];
    let game2ChallengeSongsList: Song[];
    let game1IntroSong: Song | undefined;
    let game2IntroSong: Song | undefined;

    try {
      parsedGame1 = parseGameSongsText(game1SongsText, "Game 1");
      parsedGame2 = parseGameSongsText(game2SongsText, "Game 2");

      const game1ChallengeRaw = asString(form.get("game1_challenge_songs"));
      const game2ChallengeRaw = asString(form.get("game2_challenge_songs"));
      const game1ChallengeArr: string[] = game1ChallengeRaw ? JSON.parse(game1ChallengeRaw) : [];
      const game2ChallengeArr: string[] = game2ChallengeRaw ? JSON.parse(game2ChallengeRaw) : [];

      if (game1ChallengeArr.length > 0) {
        game1ChallengeSongsList = resolveChallengeSongs(game1ChallengeArr, parsedGame1.songs, "Game 1 challenge");
      } else {
        // No challenge song is allowed (Peter, 13 November 2026); only a
        // legacy single selection, when sent, still has to be valid.
        const legacy = asString(form.get("game1_challenge_song"));
        game1ChallengeSongsList = legacy
          ? [resolveChallengeSong(legacy, parsedGame1.songs, "Game 1 dancing challenge")]
          : [];
      }
      if (game2ChallengeArr.length > 0) {
        game2ChallengeSongsList = resolveChallengeSongs(game2ChallengeArr, parsedGame2.songs, "Game 2 challenge");
      } else {
        const legacy = asString(form.get("game2_challenge_song"));
        game2ChallengeSongsList = legacy
          ? [resolveChallengeSong(legacy, parsedGame2.songs, "Game 2 sing-along challenge")]
          : [];
      }

      const game1IntroRaw = asString(form.get("game1_intro_song"));
      const game2IntroRaw = asString(form.get("game2_intro_song"));
      if (game1IntroRaw) {
        game1IntroSong = resolveChallengeSong(game1IntroRaw, parsedGame1.songs, "Game 1 intro");
      }
      if (game2IntroRaw) {
        game2IntroSong = resolveChallengeSong(game2IntroRaw, parsedGame2.songs, "Game 2 intro");
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Invalid game inputs.";
      return new Response(message, { status: 400 });
    }

    let cardsGame1: Card[];
    let cardsGame2: Card[];
    try {
      cardsGame1 = generateCards({
        combinedPool: parsedGame1.combinedPool,
        count,
        seed: seed || undefined,
      });
      cardsGame2 = generateCards({
        combinedPool: parsedGame2.combinedPool,
        count,
        seed: seed ? `${seed}-game-2` : undefined,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to generate cards.";
      return new Response(message, { status: 400 });
    }

    const origin = new URL(request.url).origin;
    const game1PlaylistId = asString(form.get("game1_playlist_id")).trim();
    const game2PlaylistId = asString(form.get("game2_playlist_id")).trim();
    const game1OrderPlaylistId = spotifyPlaylistIdGame1 || game1PlaylistId;
    const game2OrderPlaylistId = spotifyPlaylistIdGame2 || game2PlaylistId;
    const [spotifyTracksGame1Sort, spotifyTracksGame2Sort] = await Promise.all([
      game1OrderPlaylistId ? fetchSpotifyPlaylistTracks(game1OrderPlaylistId, origin) : Promise.resolve(null),
      game2OrderPlaylistId ? fetchSpotifyPlaylistTracks(game2OrderPlaylistId, origin) : Promise.resolve(null),
    ]);
    const sortedGame1Songs = sortSongsBySpotifyOrder(parsedGame1.songs, spotifyTracksGame1Sort);
    const sortedGame2Songs = sortSongsBySpotifyOrder(parsedGame2.songs, spotifyTracksGame2Sort);

    const brandId = asString(form.get("brand_id")).trim() || null;
    const brandConfig = await resolveBrandConfig(brandId);

    const eventFeed = await loadEventsForPack(
      () => brandConfig ? getBrandFeedConfig(brandConfig.id) : Promise.resolve(null),
      eventDateInput,
    );
    const upcomingEvents = eventFeed.events;

    let logoRightPngBytes: Uint8Array | null = null;
    let logoLeftPngBytes: Uint8Array | null = null;
    if (brandConfig) {
      const [darkLogo, lightLogo] = await Promise.all([
        fetchBrandLogoPngBytes(brandConfig.logo_dark_url),
        fetchBrandLogoPngBytes(brandConfig.logo_light_url),
      ]);
      logoRightPngBytes = darkLogo;
      logoLeftPngBytes = lightLogo;
    }
    if (!logoLeftPngBytes) {
      logoLeftPngBytes = await loadDefaultLogoPngBytes({ origin });
    }

    // Shared input shape for the host run sheet.
    const runOfShowInput = {
      eventDateInput,
      game1: {
        theme: game1Theme,
        songs: sortedGame1Songs,
        challengeSongs: game1ChallengeSongsList,
        introSong: game1IntroSong,
        challengeTypes: g1ChallengeTypes.length > 0 ? g1ChallengeTypes : undefined,
        introSongs: g1IntroSongs.length > 0 ? g1IntroSongs : undefined,
      },
      game2: {
        theme: game2Theme,
        songs: sortedGame2Songs,
        challengeSongs: game2ChallengeSongsList,
        introSong: game2IntroSong,
        challengeTypes: g2ChallengeTypes.length > 0 ? g2ChallengeTypes : undefined,
        introSongs: g2IntroSongs.length > 0 ? g2IntroSongs : undefined,
      },
      upcomingEvents,
      normalSongSeconds,
      brandConfig,
      logoPngBytes: logoLeftPngBytes,
      style: printStyle,
    };

    const [pdfGame1Bytes, pdfGame2Bytes, runSheetBytes] = await Promise.all([
      renderGamePdfWithEvents({
        cards: cardsGame1,
        eventDate: eventDateDisplay,
        theme: game1Theme,
        logoLeftPngBytes,
        logoRightPngBytes,
        events: upcomingEvents,
        brandConfig,
        style: printStyle,
      }),
      renderGamePdfWithEvents({
        cards: cardsGame2,
        eventDate: eventDateDisplay,
        theme: game2Theme,
        logoLeftPngBytes,
        logoRightPngBytes,
        events: upcomingEvents,
        brandConfig,
        style: printStyle,
      }),
      renderRunSheetPdf(runOfShowInput),
    ]);

    const zip = new JSZip();
    zip.file(makeGamePdfFilename(eventDateDisplay, 1), pdfGame1Bytes);
    zip.file(makeGamePdfFilename(eventDateDisplay, 2), pdfGame2Bytes);
    zip.file(makeRunSheetFilename(eventDateDisplay), runSheetBytes);

    const zipBytes = await zip.generateAsync({
      type: "uint8array",
      compression: "DEFLATE",
      compressionOptions: { level: 9 },
    });

    const filename = makeBundleFilename(eventDateDisplay);
    const body = new Uint8Array(zipBytes);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        ...promotionHeaders(eventFeed),
      },
    });
  } catch (err: unknown) {
    await reportError({ scope: "api:generate:post" }, err);
    const msg = err instanceof Error ? err.message : "Failed to generate output bundle.";
    console.error("[music-bingo] /api/generate failed:", err instanceof Error ? err.stack ?? err.message : err);
    return new Response(msg, { status: 500 });
  }
}
