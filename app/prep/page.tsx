"use client";

import { spotifyAuthorizeUrl, takeSpotifyOutcome } from "@/lib/spotifyReturnPath";
import Link from "next/link";

import { useCallback, useEffect, useMemo, useRef, useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";

import { AppHeader } from "@/components/layout/AppHeader";
import { promotionNotice } from "@/lib/eventFeed/promotionStatus";
import { formatEventDateDisplay } from "@/lib/eventDate";
import { isPrintStyleChoice, type PrintStyleChoice } from "@/lib/printStyle";
import { DEFAULT_GAME_THEME, makeSongSelectionValue } from "@/lib/gameInput";
import { assertSignedIn } from "@/lib/live/signInGuard";
import { exportLiveSessionJson, getLiveSession, upsertLiveSession } from "@/lib/live/sessionApi";
import {
  formatSecondsInput,
  parseRevealConfigInputs,
} from "@/lib/live/timing";
import {
  DEFAULT_CHALLENGE_BONUS_POINTS,
  DEFAULT_REVEAL_CONFIG,
  getChallengeSongs,
  getIntroSongs,
  LIVE_SESSION_VERSION,
  sanitizeChallengeBonusPoints,
  type IntroSong,
  type LiveGameConfig,
  type LiveSessionV1,
} from "@/lib/live/types";
import { parseSongListText } from "@/lib/parser";
import {
  clearPrepDraft,
  makeEmptyChallengeEntries,
  playlistInputSignature as signPlaylistInputs,
  readPrepDraft,
  sanitizePrepDraftPlaylists,
  writePrepDraft,
  type ChallengeEntry,
  type PrepDraftPlaylists,
  type PrepDraftV1,
} from "@/lib/prepDraft";
import { parseSpotifyTrackUrl } from "@/lib/spotifyTrackUrl";
import { sanitizeFilenamePart } from "@/lib/utils";
import { DEFAULT_BREAK_PLAYLIST_URL, resolveBreakPlaylist } from "@/lib/spotifyPlaylistId";
import { canSubmitPrep } from "@/lib/prepSubmit";
import { songStartsFromSongs } from "@/lib/live/songStart";
import type { Song } from "@/lib/types";
import { StepEventSetup } from "./StepEventSetup";
import { StepGameConfig } from "./StepGameConfig";
import { StepGenerateConnect } from "./StepGenerateConnect";
import { Banner, Button, buttonClass } from "@anchor-nights/kit/ui";

const STEPS = [
  { label: "Event Setup" },
  { label: "Game 1" },
  { label: "Game 2" },
  { label: "Generate" },
];

type SpotifyPlaylistResult = {
  gameNumber: number;
  theme: string;
  playlistId: string | null;
  playlistName: string;
  playlistUrl: string | null;
  totalSongs: number;
  addedCount: number;
  notFoundCount: number;
  notFound: Array<{ artist: string; title: string }>;
};

type PlaylistPhaseResult = {
  gameNumber: 1 | 2;
  playlistId: string;
  // Spotify may omit the link; the playlist still counts as made.
  playlistUrl: string | null;
  addedCount: number;
  totalSongs: number;
  notFoundSongs: Array<{ artist: string; title: string }>;
};

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** The game's start times ("@0:40" in the song list), when it has any. */
function withSongStarts(songs: Song[]): { songStarts?: ReturnType<typeof songStartsFromSongs> } {
  const songStarts = songStartsFromSongs(songs);
  return songStarts.length ? { songStarts } : {};
}

function parseChallengeSongSelection(selection: string): { artist: string; title: string } {
  const delim = selection.indexOf("|||");
  if (delim > 0 && delim < selection.length - 3) {
    return { artist: selection.slice(0, delim).trim(), title: selection.slice(delim + 3).trim() };
  }
  return { artist: "", title: "" };
}

function parseChallengeBonusInput(input: string): number {
  const trimmed = input.trim();
  return sanitizeChallengeBonusPoints(
    trimmed ? Number(trimmed) : DEFAULT_CHALLENGE_BONUS_POINTS
  );
}

/**
 * Build the wizard's ChallengeEntry[] (length 5) from a persisted game config.
 * Reads the AUTHORITATIVE challenge songs (with their real type) via
 * getChallengeSongs — prepData would lose the dance-along/sing-along type.
 * The `value` is encoded as `${artist}|||${title}` to match
 * makeSongSelectionValue / parseChallengeSongSelection so it survives the
 * song-list pruning effects and round-trips correctly on save.
 */
function challengeEntriesFromGame(game: LiveGameConfig): ChallengeEntry[] {
  const entries: ChallengeEntry[] = makeEmptyChallengeEntries();
  getChallengeSongs(game)
    .slice(0, 5)
    .forEach((cs, idx) => {
      if (!cs.artist || !cs.title) return;
      entries[idx] = { value: `${cs.artist}|||${cs.title}`, type: cs.type };
    });
  return entries;
}

function makeSessionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `session-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function normaliseIntroSongsForSignature(songs: IntroSong[]): IntroSong[] {
  return [...songs].sort((a, b) => a.type.localeCompare(b.type));
}

/** The intro songs a saved game restores into one slot, and the link shown for it. */
function savedIntro(game: LiveGameConfig | undefined, type: IntroSong["type"]): { songs: IntroSong[]; url: string } {
  const songs = game ? getIntroSongs(game) : [];
  return { songs, url: songs.find((s) => s.type === type)?.spotifyUrl ?? songs[0]?.spotifyUrl ?? "" };
}

/** The wizard's playlist state, rebuilt from playlists kept by a draft or a saved game. */
function playlistStateFromSaved(saved: PrepDraftPlaylists): {
  spotifyResult: SpotifyPlaylistResult[];
  playlistResults: PlaylistPhaseResult[];
} {
  return {
    spotifyResult: saved.games.map((game) => ({ ...game, notFoundCount: game.notFound.length })),
    playlistResults: saved.games.map((game) => ({
      gameNumber: game.gameNumber,
      playlistId: game.playlistId,
      playlistUrl: game.playlistUrl,
      addedCount: game.addedCount,
      totalSongs: game.totalSongs,
      notFoundSongs: game.notFound,
    })),
  };
}

/** Identifies an unmatched song, as the Resolve rows do. */
function missingSongKey(gameNumber: number, song: { artist: string; title: string }): string {
  return `${gameNumber}:${song.artist}:${song.title}`;
}

/** The playlists worth keeping in the draft: those made for the current inputs. */
function savedPlaylistsFromState(
  signature: string | null,
  spotifyResult: SpotifyPlaylistResult[] | null,
  playlistResults: PlaylistPhaseResult[] | null,
  resolvedMissing: string[]
): PrepDraftPlaylists | null {
  if (!signature || !spotifyResult) return null;
  return sanitizePrepDraftPlaylists({
    signature,
    games: spotifyResult.map((result) => {
      // Refresh updates counts and clears unmatched songs on playlistResults,
      // which is what the page shows; keep that version.
      const shown = playlistResults?.find((p) => p.gameNumber === result.gameNumber);
      return {
        ...result,
        totalSongs: shown?.totalSongs ?? result.totalSongs,
        addedCount: shown?.addedCount ?? result.addedCount,
        // Songs already resolved are left out: Resolve adds the track without
        // checking, so offering one again after a reload could add it twice.
        notFound: (shown?.notFoundSongs ?? result.notFound).filter(
          (song) => !resolvedMissing.includes(missingSongKey(result.gameNumber, song))
        ),
      };
    }),
  });
}

function draftSavedAtDisplay(draft: PrepDraftV1): string {
  const savedAt = draft.savedAt ? new Date(draft.savedAt) : null;
  return savedAt && !Number.isNaN(savedAt.getTime()) ? savedAt.toLocaleString("en-GB") : "";
}

function PrepPageInner() {
  const searchParams = useSearchParams();
  const editSessionParam = searchParams.get("session");

  const [currentStep, setCurrentStep] = useState(0);
  // When editing an existing session we preserve its id so upsert overwrites it
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingSessionName, setEditingSessionName] = useState<string>("");
  const [editHydrationNotice, setEditHydrationNotice] = useState<string>("");

  // Step 0 fields
  const [eventDate, setEventDate] = useState<string>(todayIso());
  const [countInput, setCountInput] = useState<string>("40");
  const [songPlaySecondsInput, setSongPlaySecondsInput] = useState<string>(
    formatSecondsInput(DEFAULT_REVEAL_CONFIG.nextMs)
  );
  const [albumRevealSecondsInput, setAlbumRevealSecondsInput] = useState<string>(
    formatSecondsInput(DEFAULT_REVEAL_CONFIG.albumMs)
  );
  const [titleRevealSecondsInput, setTitleRevealSecondsInput] = useState<string>(
    formatSecondsInput(DEFAULT_REVEAL_CONFIG.titleMs)
  );
  const [artistRevealSecondsInput, setArtistRevealSecondsInput] = useState<string>(
    formatSecondsInput(DEFAULT_REVEAL_CONFIG.artistMs)
  );
  const [liveSessionName, setLiveSessionName] = useState<string>("");
  const [liveSessionNameDirty, setLiveSessionNameDirty] = useState<boolean>(false);
  const [breakPlaylistId, setBreakPlaylistId] = useState<string>(DEFAULT_BREAK_PLAYLIST_URL);
  const [printStyle, setPrintStyle] = useState<PrintStyleChoice>("auto");
  const [selectedBrandId, setSelectedBrandId] = useState<string | null>(null);

  // Step 1 fields
  const [game1Theme, setGame1Theme] = useState<string>(DEFAULT_GAME_THEME);
  const [game1SongsText, setGame1SongsText] = useState<string>("");
  const [game1ChallengeSongs, setGame1ChallengeSongs] = useState<ChallengeEntry[]>(
    makeEmptyChallengeEntries()
  );
  const [game1ChallengeBonusPointsInput, setGame1ChallengeBonusPointsInput] = useState<string>(
    String(DEFAULT_CHALLENGE_BONUS_POINTS)
  );
  const [game1IntroUrl, setGame1IntroUrl] = useState<string>("");
  const [game1IntroSongs, setGame1IntroSongs] = useState<IntroSong[]>([]);

  // Step 2 fields
  const [game2Theme, setGame2Theme] = useState<string>(DEFAULT_GAME_THEME);
  const [game2SongsText, setGame2SongsText] = useState<string>("");
  const [game2ChallengeSongs, setGame2ChallengeSongs] = useState<ChallengeEntry[]>(
    makeEmptyChallengeEntries()
  );
  const [game2ChallengeBonusPointsInput, setGame2ChallengeBonusPointsInput] = useState<string>(
    String(DEFAULT_CHALLENGE_BONUS_POINTS)
  );
  const [game2IntroUrl, setGame2IntroUrl] = useState<string>("");
  const [game2IntroSongs, setGame2IntroSongs] = useState<IntroSong[]>([]);

  // Legacy single challenge song (backward compat — derived from first element)
  const game1ChallengeSong = game1ChallengeSongs[0]?.value ?? "";
  const game2ChallengeSong = game2ChallengeSongs[0]?.value ?? "";

  // Step 3 state
  const [error, setError] = useState<string>("");
  const [qrNotice, setQrNotice] = useState<string>("");
  const [busy, setBusy] = useState<boolean>(false);
  const [spotifyConnected, setSpotifyConnected] = useState<boolean>(false);
  const [spotifyConnecting, setSpotifyConnecting] = useState<boolean>(false);
  const [spotifyCreating, setSpotifyCreating] = useState<boolean>(false);
  const [spotifyResult, setSpotifyResult] = useState<SpotifyPlaylistResult[] | null>(null);
  const [spotifyCallbackUrl, setSpotifyCallbackUrl] = useState<string>("/api/spotify/callback");
  const [liveSessionNotice, setLiveSessionNotice] = useState<string>("");
  const [playlistResults, setPlaylistResults] = useState<PlaylistPhaseResult[] | null>(null);
  const [playlistsCreated, setPlaylistsCreated] = useState(false);
  // Signature of the inputs the current playlists were built from; null when none.
  // Kept in state (not a ref) so a restore lands in the same render as the form.
  const [playlistSignature, setPlaylistSignature] = useState<string | null>(null);
  // Unmatched songs resolved this visit (missingSongKey), left out of the draft.
  const [resolvedMissing, setResolvedMissing] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const pendingAutoSave = useRef(false);
  const saveLiveSessionRef = useRef<(() => Promise<void>) | undefined>(undefined);
  const [savingLive, setSavingLive] = useState(false);
  // Draft autosave (new-game mode): guards against losing typed prep on refresh
  const [draftNotice, setDraftNotice] = useState<string>("");
  const [draftReady, setDraftReady] = useState(false);
  // Remembers the id of the last successful save so repeat saves overwrite the
  // same session instead of minting a new one each time
  const savedSessionIdRef = useRef<string | null>(null);
  // The edited/first-saved session's createdAt, so re-saves update the modified
  // time but never the created date
  const sessionCreatedAtRef = useRef<string | null>(null);
  // Draft signature at restore/hydration time; drafts are only written once the
  // form differs from this baseline
  const hydratedSignatureRef = useRef<string | null>(null);

  const parsedGame1 = useMemo(() => parseSongListText(game1SongsText), [game1SongsText]);
  const parsedGame2 = useMemo(() => parseSongListText(game2SongsText), [game2SongsText]);
  const normalSongSeconds = Number(songPlaySecondsInput);
  const playlistInputSignature = useMemo(
    () =>
      signPlaylistInputs({
        eventDate,
        game1Theme,
        game2Theme,
        game1SongsText,
        game2SongsText,
        game1IntroUrl,
        game2IntroUrl,
        game1IntroSongs,
        game2IntroSongs,
      }),
    [
      eventDate,
      game1IntroSongs,
      game1IntroUrl,
      game1SongsText,
      game1Theme,
      game2IntroSongs,
      game2IntroUrl,
      game2SongsText,
      game2Theme,
    ]
  );
  const formInputSignature = useMemo(
    () =>
      JSON.stringify({
        eventDate,
        countInput,
        songPlaySecondsInput,
        albumRevealSecondsInput,
        titleRevealSecondsInput,
        artistRevealSecondsInput,
        breakPlaylistId,
        printStyle,
        selectedBrandId,
        game1Theme,
        game1SongsText,
        game1ChallengeSongs,
        game1ChallengeBonusPointsInput,
        game1IntroUrl,
        game1IntroSongs: normaliseIntroSongsForSignature(game1IntroSongs),
        game2Theme,
        game2SongsText,
        game2ChallengeSongs,
        game2ChallengeBonusPointsInput,
        game2IntroUrl,
        game2IntroSongs: normaliseIntroSongsForSignature(game2IntroSongs),
      }),
    [
      albumRevealSecondsInput,
      artistRevealSecondsInput,
      breakPlaylistId,
      countInput,
      eventDate,
      game1ChallengeBonusPointsInput,
      game1ChallengeSongs,
      game1IntroSongs,
      game1IntroUrl,
      game1SongsText,
      game1Theme,
      game2ChallengeBonusPointsInput,
      game2ChallengeSongs,
      game2IntroSongs,
      game2IntroUrl,
      game2SongsText,
      game2Theme,
      printStyle,
      selectedBrandId,
      songPlaySecondsInput,
      titleRevealSecondsInput,
    ]
  );
  const formSignatureRef = useRef<string>(formInputSignature);

  const draftPayload = useMemo<PrepDraftV1>(
    () => ({
      version: 1,
      savedAt: new Date().toISOString(),
      currentStep,
      eventDate,
      countInput,
      songPlaySecondsInput,
      albumRevealSecondsInput,
      titleRevealSecondsInput,
      artistRevealSecondsInput,
      liveSessionName,
      liveSessionNameDirty,
      breakPlaylistId,
      printStyle,
      selectedBrandId,
      game1Theme,
      game1SongsText,
      game1ChallengeSongs,
      game1ChallengeBonusPointsInput,
      game1IntroUrl,
      game1IntroSongs,
      game2Theme,
      game2SongsText,
      game2ChallengeSongs,
      game2ChallengeBonusPointsInput,
      game2IntroUrl,
      game2IntroSongs,
      playlists: savedPlaylistsFromState(playlistSignature, spotifyResult, playlistResults, resolvedMissing),
    }),
    [
      albumRevealSecondsInput,
      artistRevealSecondsInput,
      breakPlaylistId,
      countInput,
      currentStep,
      eventDate,
      game1ChallengeBonusPointsInput,
      game1ChallengeSongs,
      game1IntroSongs,
      game1IntroUrl,
      game1SongsText,
      game1Theme,
      game2ChallengeBonusPointsInput,
      game2ChallengeSongs,
      game2IntroSongs,
      game2IntroUrl,
      game2SongsText,
      game2Theme,
      liveSessionName,
      liveSessionNameDirty,
      playlistResults,
      playlistSignature,
      printStyle,
      resolvedMissing,
      selectedBrandId,
      songPlaySecondsInput,
      spotifyResult,
      titleRevealSecondsInput,
    ]
  );

  /** Forget this prep's playlists; they stay in Spotify. */
  const clearPlaylists = useCallback((): void => {
    setSpotifyResult(null);
    setPlaylistResults(null);
    setPlaylistsCreated(false);
    setPlaylistSignature(null);
    setResolvedMissing([]);
  }, []);

  /** Reattach playlists made earlier, kept by the draft or the saved game. */
  const attachPlaylists = useCallback((saved: PrepDraftPlaylists): void => {
    const restored = playlistStateFromSaved(saved);
    setSpotifyResult(restored.spotifyResult);
    setPlaylistResults(restored.playlistResults);
    setPlaylistsCreated(true);
    setPlaylistSignature(saved.signature);
    setResolvedMissing([]);
  }, []);

  function resetRevealTimingDefaults() {
    const revealConfig = DEFAULT_REVEAL_CONFIG;
    setSongPlaySecondsInput(formatSecondsInput(revealConfig.nextMs));
    setAlbumRevealSecondsInput(formatSecondsInput(revealConfig.albumMs));
    setTitleRevealSecondsInput(formatSecondsInput(revealConfig.titleMs));
    setArtistRevealSecondsInput(formatSecondsInput(revealConfig.artistMs));
  }

  /** Throw away the restored draft: edit mode reloads the saved game, new mode resets to blank. */
  function discardDraft() {
    clearPrepDraft(editSessionParam);
    setDraftNotice("");
    if (editSessionParam) {
      // Reload so the wizard re-hydrates from the saved session state
      window.location.reload();
      return;
    }
    setCurrentStep(0);
    setEventDate(todayIso());
    setCountInput("40");
    resetRevealTimingDefaults();
    setLiveSessionName("");
    setLiveSessionNameDirty(false);
    setBreakPlaylistId(DEFAULT_BREAK_PLAYLIST_URL);
    setPrintStyle("auto");
    setSelectedBrandId(null);
    setGame1Theme(DEFAULT_GAME_THEME);
    setGame1SongsText("");
    setGame1ChallengeSongs(makeEmptyChallengeEntries());
    setGame1ChallengeBonusPointsInput(String(DEFAULT_CHALLENGE_BONUS_POINTS));
    setGame1IntroUrl("");
    setGame1IntroSongs([]);
    setGame2Theme(DEFAULT_GAME_THEME);
    setGame2SongsText("");
    setGame2ChallengeSongs(makeEmptyChallengeEntries());
    setGame2ChallengeBonusPointsInput(String(DEFAULT_CHALLENGE_BONUS_POINTS));
    setGame2IntroUrl("");
    setGame2IntroSongs([]);
    window.scrollTo(0, 0);
  }

  useEffect(() => {
    setSpotifyCallbackUrl(`${window.location.origin}/api/spotify/callback`);
    fetch("/api/spotify/status", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setSpotifyConnected(Boolean(data?.connected)))
      .catch(() => {});
    // Back from a full-page Spotify sign-in (?spotify=connected|error).
    const outcome = takeSpotifyOutcome();
    if (outcome === "error") setError("Spotify sign-in did not finish. Try Connect Spotify again.");
  }, []);

  /** Apply a stored draft over the wizard state (new-game restore and edit-mode restore). */
  const applyDraftToState = useCallback((draft: PrepDraftV1): void => {
    setCurrentStep(draft.currentStep);
    setEventDate(draft.eventDate || todayIso());
    setCountInput(draft.countInput);
    if (draft.songPlaySecondsInput) setSongPlaySecondsInput(draft.songPlaySecondsInput);
    if (draft.albumRevealSecondsInput) setAlbumRevealSecondsInput(draft.albumRevealSecondsInput);
    if (draft.titleRevealSecondsInput) setTitleRevealSecondsInput(draft.titleRevealSecondsInput);
    if (draft.artistRevealSecondsInput) setArtistRevealSecondsInput(draft.artistRevealSecondsInput);
    setLiveSessionName(draft.liveSessionName);
    setLiveSessionNameDirty(draft.liveSessionNameDirty);
    setBreakPlaylistId(resolveBreakPlaylist(draft.breakPlaylistId));
    setPrintStyle(isPrintStyleChoice(draft.printStyle) ? draft.printStyle : "auto");
    setSelectedBrandId(draft.selectedBrandId);
    setGame1Theme(draft.game1Theme || DEFAULT_GAME_THEME);
    setGame1SongsText(draft.game1SongsText);
    setGame1ChallengeSongs(draft.game1ChallengeSongs);
    setGame1ChallengeBonusPointsInput(
      draft.game1ChallengeBonusPointsInput || String(DEFAULT_CHALLENGE_BONUS_POINTS)
    );
    setGame1IntroUrl(draft.game1IntroUrl);
    setGame1IntroSongs(draft.game1IntroSongs);
    setGame2Theme(draft.game2Theme || DEFAULT_GAME_THEME);
    setGame2SongsText(draft.game2SongsText);
    setGame2ChallengeSongs(draft.game2ChallengeSongs);
    setGame2ChallengeBonusPointsInput(
      draft.game2ChallengeBonusPointsInput || String(DEFAULT_CHALLENGE_BONUS_POINTS)
    );
    setGame2IntroUrl(draft.game2IntroUrl);
    setGame2IntroSongs(draft.game2IntroSongs);
    // Playlists made before a reload come back too; the signature check drops
    // them if the restored songs no longer match.
    if (draft.playlists) attachPlaylists(draft.playlists);
  }, [attachPlaylists]);

  // Hydrate wizard state when ?session=<id> is present (edit mode)
  useEffect(() => {
    if (!editSessionParam) return;

    let cancelled = false;
    void (async () => {
      try {
        const loaded = await getLiveSession(editSessionParam);
        if (cancelled) return;

        if (!loaded || !loaded.prepData) {
          setDraftReady(true);
          setEditHydrationNotice(
            "Could not reconstruct the original song text for this session — the prep data is missing. " +
            "You can duplicate it from the dashboard or proceed as a new game."
          );
          return;
        }

        const pd = loaded.prepData;
        // The persisted game configs are AUTHORITATIVE for challenge-song types
        // and intro songs (prepData is lossy: it drops intro songs and the
        // dance-along/sing-along type). Read scalars from prepData, but read
        // challenge/intro songs from loaded.games[i].
        const games = Array.isArray(loaded.games) ? loaded.games : [];
        const findGame = (n: 1 | 2): LiveGameConfig | undefined =>
          games.find((g) => g?.gameNumber === n);
        const game1 = findGame(1);
        const game2 = findGame(2);
        const game1Intro = savedIntro(game1, "dance-along");
        const game2Intro = savedIntro(game2, "sing-along");
        // The playlist inputs are restored exactly as signed for the saved
        // playlists below, so those stay attached until one of them changes.
        const restoredPlaylistInputs = {
          eventDate: loaded.eventDateInput || todayIso(),
          game1Theme: pd.game1Theme || DEFAULT_GAME_THEME,
          game2Theme: pd.game2Theme || DEFAULT_GAME_THEME,
          game1SongsText: pd.game1SongsText || "",
          game2SongsText: pd.game2SongsText || "",
          game1IntroUrl: game1Intro.url,
          game2IntroUrl: game2Intro.url,
          game1IntroSongs: game1Intro.songs,
          game2IntroSongs: game2Intro.songs,
        };

        // Hydrate step-0 fields
        setEventDate(restoredPlaylistInputs.eventDate);
        if (typeof pd.cardCount === "number") setCountInput(String(pd.cardCount));
        if (loaded.revealConfig) {
          setSongPlaySecondsInput(formatSecondsInput(loaded.revealConfig.nextMs));
          setAlbumRevealSecondsInput(formatSecondsInput(loaded.revealConfig.albumMs));
          setTitleRevealSecondsInput(formatSecondsInput(loaded.revealConfig.titleMs));
          setArtistRevealSecondsInput(formatSecondsInput(loaded.revealConfig.artistMs));
        }
        if (loaded.name) {
          setLiveSessionName(loaded.name);
          setLiveSessionNameDirty(true);
        }
        setBreakPlaylistId(resolveBreakPlaylist(loaded.breakPlaylistId));
        setPrintStyle(isPrintStyleChoice(pd.printStyle) ? pd.printStyle : "auto");
        if (loaded.brandId != null) setSelectedBrandId(loaded.brandId);

        // Hydrate step-1 fields
        setGame1Theme(restoredPlaylistInputs.game1Theme);
        setGame1SongsText(restoredPlaylistInputs.game1SongsText);
        if (game1) {
          const entries = challengeEntriesFromGame(game1);
          if (entries.some((c) => c.value)) setGame1ChallengeSongs(entries);
          setGame1ChallengeBonusPointsInput(
            String(sanitizeChallengeBonusPoints(game1.challengeBonusPoints ?? pd.game1ChallengeBonusPoints))
          );
        }
        setGame1IntroSongs(restoredPlaylistInputs.game1IntroSongs);
        setGame1IntroUrl(restoredPlaylistInputs.game1IntroUrl);

        // Hydrate step-2 fields
        setGame2Theme(restoredPlaylistInputs.game2Theme);
        setGame2SongsText(restoredPlaylistInputs.game2SongsText);
        if (game2) {
          const entries = challengeEntriesFromGame(game2);
          if (entries.some((c) => c.value)) setGame2ChallengeSongs(entries);
          setGame2ChallengeBonusPointsInput(
            String(sanitizeChallengeBonusPoints(game2.challengeBonusPoints ?? pd.game2ChallengeBonusPoints))
          );
        }
        setGame2IntroSongs(restoredPlaylistInputs.game2IntroSongs);
        setGame2IntroUrl(restoredPlaylistInputs.game2IntroUrl);

        // The saved game's playlists come back with it, so it can be edited and
        // saved again without making new ones.
        const savedPlaylists = sanitizePrepDraftPlaylists({
          signature: signPlaylistInputs(restoredPlaylistInputs),
          games,
        });
        if (savedPlaylists) attachPlaylists(savedPlaylists);

        // Preserve the session id so save overwrites the same record
        setEditingSessionId(loaded.id);
        setEditingSessionName(loaded.name);
        // Re-saves keep the original created date; upsert bumps updated_at
        sessionCreatedAtRef.current = loaded.createdAt ?? null;

        // Unsaved edits to this game from a previous visit win over server state
        const draft = readPrepDraft(editSessionParam);
        if (draft) {
          applyDraftToState(draft);
          const savedAtDisplay = draftSavedAtDisplay(draft);
          setDraftNotice(
            savedAtDisplay
              ? `Restored unsaved edits to this game (autosaved ${savedAtDisplay}). Save the live session to keep them, or discard.`
              : "Restored unsaved edits to this game. Save the live session to keep them, or discard."
          );
        }
        setDraftReady(true);
      } catch {
        if (!cancelled) {
          setEditHydrationNotice(
            "Failed to load the session for editing. You can proceed as a new game."
          );
          setDraftReady(true);
        }
      }
    })();

    return () => { cancelled = true; };
  // Run once on mount when the param is present
  }, [applyDraftToState, attachPlaylists, editSessionParam]);

  // Restore an unsaved prep draft (new-game mode; edit mode restores its own
  // per-session draft after server hydration above). A draft exists whenever
  // the form was changed but the live session was never saved, e.g. after an
  // accidental refresh or tab close.
  useEffect(() => {
    if (editSessionParam) return;
    const draft = readPrepDraft();
    if (draft) {
      applyDraftToState(draft);
      const savedAtDisplay = draftSavedAtDisplay(draft);
      setDraftNotice(
        savedAtDisplay
          ? `Restored your unsaved prep draft (autosaved ${savedAtDisplay}).`
          : "Restored your unsaved prep draft."
      );
    }
    setDraftReady(true);
  }, [applyDraftToState, editSessionParam]);

  // Signature of the draftable form state (ignoring timestamps and the current
  // step) used to detect real changes against the restore/hydration baseline.
  const draftSignature = useMemo(
    () => JSON.stringify({ ...draftPayload, savedAt: "", currentStep: 0 }),
    [draftPayload]
  );

  // Capture the baseline on the first render after restore/hydration.
  useEffect(() => {
    if (draftReady && hydratedSignatureRef.current === null) {
      hydratedSignatureRef.current = draftSignature;
    }
  }, [draftReady, draftSignature]);

  // Debounced draft autosave, scoped per session in edit mode. Nothing is
  // written until the form differs from the baseline, and a new-game draft
  // with no songs is removed so fresh visits start clean.
  useEffect(() => {
    if (!draftReady) return;
    const handle = window.setTimeout(() => {
      if (
        !editSessionParam &&
        !draftPayload.game1SongsText.trim() &&
        !draftPayload.game2SongsText.trim()
      ) {
        clearPrepDraft();
        return;
      }
      if (draftSignature === hydratedSignatureRef.current) return;
      writePrepDraft(draftPayload, editSessionParam);
    }, 400);
    return () => window.clearTimeout(handle);
  }, [draftPayload, draftReady, draftSignature, editSessionParam]);

  useEffect(() => {
    if (formSignatureRef.current === formInputSignature) return;
    formSignatureRef.current = formInputSignature;
    setError("");
    setQrNotice("");
  }, [formInputSignature]);

  // Playlists belong to the inputs they were built from: changing the songs,
  // themes, date or intro songs discards them (they stay in Spotify).
  useEffect(() => {
    if (playlistSignature === null || playlistSignature === playlistInputSignature) return;
    clearPlaylists();
    setLiveSessionNotice("");
    pendingAutoSave.current = false;
  }, [clearPlaylists, playlistInputSignature, playlistSignature]);

  // Prune challenge selections that are no longer in Game 1's song list
  useEffect(() => {
    if (!parsedGame1.songs.length) {
      if (game1ChallengeSongs.some((c) => c.value)) {
        setGame1ChallengeSongs(
          makeEmptyChallengeEntries()
        );
      }
      return;
    }
    const validValues = new Set(parsedGame1.songs.map(makeSongSelectionValue));

    const pruned = game1ChallengeSongs.map((c) =>
      c.value && validValues.has(c.value) ? c : { ...c, value: "" }
    );
    const prunedChanged = pruned.some((c, i) => c.value !== game1ChallengeSongs[i]?.value);

    // No auto-pick: a game may have no challenge song (Peter, 13 November 2026).
    if (prunedChanged) setGame1ChallengeSongs(pruned);
  }, [parsedGame1.songs, game1ChallengeSongs]);

  // Prune challenge selections that are no longer in Game 2's song list
  useEffect(() => {
    if (!parsedGame2.songs.length) {
      if (game2ChallengeSongs.some((c) => c.value)) {
        setGame2ChallengeSongs(
          makeEmptyChallengeEntries()
        );
      }
      return;
    }
    const validValues = new Set(parsedGame2.songs.map(makeSongSelectionValue));

    const pruned = game2ChallengeSongs.map((c) =>
      c.value && validValues.has(c.value) ? c : { ...c, value: "" }
    );
    const prunedChanged = pruned.some((c, i) => c.value !== game2ChallengeSongs[i]?.value);

    if (prunedChanged) setGame2ChallengeSongs(pruned);
  }, [parsedGame2.songs, game2ChallengeSongs]);

  useEffect(() => {
    const eventDateDisplay = formatEventDateDisplay(eventDate) || eventDate || todayIso();
    const defaultName = `Music Bingo - ${eventDateDisplay}`;
    setLiveSessionName((prev) => (!liveSessionNameDirty || !prev.trim() ? defaultName : prev));
  }, [eventDate, liveSessionNameDirty]);

  const livePlaylistByGame = useMemo(() => {
    if (!spotifyResult?.length) return null;
    const game1 = spotifyResult.find((item) => item.gameNumber === 1 && item.playlistId);
    const game2 = spotifyResult.find((item) => item.gameNumber === 2 && item.playlistId);
    if (!game1 || !game2) return null;
    return { game1, game2 };
  }, [spotifyResult]);

  useEffect(() => {
    if (!pendingAutoSave.current || !livePlaylistByGame) return;
    pendingAutoSave.current = false;
    saveLiveSessionRef.current?.();
  }, [livePlaylistByGame]);

  const canSubmit = useMemo(
    () =>
      canSubmitPrep({
        eventDate,
        countInput,
        game1: { songCount: parsedGame1.songs.length, poolSize: parsedGame1.combinedPool.length },
        game2: { songCount: parsedGame2.songs.length, poolSize: parsedGame2.combinedPool.length },
      }),
    [
      countInput,
      eventDate,
      parsedGame1.combinedPool.length,
      parsedGame2.combinedPool.length,
      parsedGame1.songs.length,
      parsedGame2.songs.length,
    ]
  );

  function buildBaseFormData(overrides?: {
    game1IntroSongs?: IntroSong[];
    game2IntroSongs?: IntroSong[];
  }): FormData {
    const effectiveGame1IntroSongs = overrides?.game1IntroSongs ?? game1IntroSongs;
    const effectiveGame2IntroSongs = overrides?.game2IntroSongs ?? game2IntroSongs;
    const form = new FormData();
    form.set("event_date", eventDate);
    form.set("print_style", printStyle);
    form.set("song_play_seconds", songPlaySecondsInput);
    form.set("game1_theme", game1Theme);
    form.set("game2_theme", game2Theme);
    form.set("game1_songs", game1SongsText);
    form.set("game2_songs", game2SongsText);
    form.set("game1_challenge_song", game1ChallengeSong);
    form.set("game2_challenge_song", game2ChallengeSong);
    form.set("game1_challenge_bonus_points", String(parseChallengeBonusInput(game1ChallengeBonusPointsInput)));
    form.set("game2_challenge_bonus_points", String(parseChallengeBonusInput(game2ChallengeBonusPointsInput)));
    const g1ChallengeValues = game1ChallengeSongs.filter((c) => c.value).map((c) => c.value);
    const g2ChallengeValues = game2ChallengeSongs.filter((c) => c.value).map((c) => c.value);
    form.set("game1_challenge_songs", JSON.stringify(g1ChallengeValues));
    form.set("game2_challenge_songs", JSON.stringify(g2ChallengeValues));
    const g1ChallengeTypes = game1ChallengeSongs.filter((c) => c.value).map((c) => c.type);
    const g2ChallengeTypes = game2ChallengeSongs.filter((c) => c.value).map((c) => c.type);
    form.set("game1_challenge_song_types", g1ChallengeTypes.join(","));
    form.set("game2_challenge_song_types", g2ChallengeTypes.join(","));
    if (game1IntroUrl.trim()) form.set("game1_intro_url", game1IntroUrl.trim());
    if (game2IntroUrl.trim()) form.set("game2_intro_url", game2IntroUrl.trim());
    if (effectiveGame1IntroSongs.length) form.set("game1_intro_songs", JSON.stringify(effectiveGame1IntroSongs));
    if (effectiveGame2IntroSongs.length) form.set("game2_intro_songs", JSON.stringify(effectiveGame2IntroSongs));
    if (effectiveGame1IntroSongs[0]?.artist && effectiveGame1IntroSongs[0]?.title) {
      form.set("game1_intro_artist", effectiveGame1IntroSongs[0].artist);
      form.set("game1_intro_title", effectiveGame1IntroSongs[0].title);
    }
    if (effectiveGame2IntroSongs[0]?.artist && effectiveGame2IntroSongs[0]?.title) {
      form.set("game2_intro_artist", effectiveGame2IntroSongs[0].artist);
      form.set("game2_intro_title", effectiveGame2IntroSongs[0].title);
    }
    if (livePlaylistByGame?.game1.playlistId) {
      form.set("game1_playlist_id", livePlaylistByGame.game1.playlistId);
    }
    if (livePlaylistByGame?.game2.playlistId) {
      form.set("game2_playlist_id", livePlaylistByGame.game2.playlistId);
    }
    if (playlistResults) {
      const g1Playlist = playlistResults.find((p) => p.gameNumber === 1);
      const g2Playlist = playlistResults.find((p) => p.gameNumber === 2);
      if (g1Playlist) form.set("spotify_playlist_id_game1", g1Playlist.playlistId);
      if (g2Playlist) form.set("spotify_playlist_id_game2", g2Playlist.playlistId);
    }
    if (selectedBrandId) {
      form.set("brand_id", selectedBrandId);
    }
    return form;
  }

  function buildLiveSessionPayload(): LiveSessionV1 {
    if (!livePlaylistByGame) {
      throw new Error("Create both Spotify playlists first, then save the live session.");
    }
    const eventDateDisplay = formatEventDateDisplay(eventDate) || eventDate || todayIso();
    const sessionName = liveSessionName.trim() || `Music Bingo - ${eventDateDisplay}`;
    const { game1, game2 } = livePlaylistByGame;
    const count = Number.parseInt(countInput, 10);
    const revealConfig = parseRevealConfigInputs({
      albumSeconds: albumRevealSecondsInput,
      titleSeconds: titleRevealSecondsInput,
      artistSeconds: artistRevealSecondsInput,
      songPlaySeconds: songPlaySecondsInput,
    });
    if (!revealConfig) {
      throw new Error("Song timing must be ordered as album, title, artist, next song.");
    }
    return {
      version: LIVE_SESSION_VERSION,
      // Reuse the edit-mode id, else the id from an earlier save this visit, so
      // repeat saves (including the event-pack auto-save) overwrite one row
      // instead of creating duplicate sessions
      id: editingSessionId ?? savedSessionIdRef.current ?? makeSessionId(),
      name: sessionName,
      // Preserved across edits and re-saves; only a brand-new game stamps now.
      // The repo bumps updated_at on every upsert.
      createdAt: sessionCreatedAtRef.current ?? new Date().toISOString(),
      eventDateInput: eventDate,
      eventDateDisplay,
      revealConfig,
      breakPlaylistId: resolveBreakPlaylist(breakPlaylistId),
      games: [
        {
          gameNumber: 1,
          theme: game1.theme,
          playlistId: game1.playlistId as string,
          playlistName: game1.playlistName,
          playlistUrl: game1.playlistUrl,
          totalSongs: game1.totalSongs,
          addedCount: game1.addedCount,
          challengeSongArtist: parseChallengeSongSelection(game1ChallengeSong).artist,
          challengeSongTitle: parseChallengeSongSelection(game1ChallengeSong).title,
          challengeBonusPoints: parseChallengeBonusInput(game1ChallengeBonusPointsInput),
          challengeSongs: game1ChallengeSongs
            .filter((c) => c.value)
            .map((c) => ({ ...parseChallengeSongSelection(c.value), type: c.type })),
          introSongs: game1IntroSongs.length > 0 ? game1IntroSongs : undefined,
          introSongArtist: game1IntroSongs[0]?.artist,
          introSongTitle: game1IntroSongs[0]?.title,
          ...withSongStarts(parsedGame1.songs),
        },
        {
          gameNumber: 2,
          theme: game2.theme,
          playlistId: game2.playlistId as string,
          playlistName: game2.playlistName,
          playlistUrl: game2.playlistUrl,
          totalSongs: game2.totalSongs,
          addedCount: game2.addedCount,
          challengeSongArtist: parseChallengeSongSelection(game2ChallengeSong).artist,
          challengeSongTitle: parseChallengeSongSelection(game2ChallengeSong).title,
          challengeBonusPoints: parseChallengeBonusInput(game2ChallengeBonusPointsInput),
          challengeSongs: game2ChallengeSongs
            .filter((c) => c.value)
            .map((c) => ({ ...parseChallengeSongSelection(c.value), type: c.type })),
          introSongs: game2IntroSongs.length > 0 ? game2IntroSongs : undefined,
          introSongArtist: game2IntroSongs[0]?.artist,
          introSongTitle: game2IntroSongs[0]?.title,
          ...withSongStarts(parsedGame2.songs),
        },
      ],
      prepData: {
        game1SongsText,
        game2SongsText,
        game1Theme,
        game2Theme,
        game1ChallengeSong,
        game2ChallengeSong,
        cardCount: Number.isFinite(count) ? count : 40,
        game1ChallengeSongs: game1ChallengeSongs.filter((c) => c.value).map((c) => c.value),
        game2ChallengeSongs: game2ChallengeSongs.filter((c) => c.value).map((c) => c.value),
        game1ChallengeBonusPoints: parseChallengeBonusInput(game1ChallengeBonusPointsInput),
        game2ChallengeBonusPoints: parseChallengeBonusInput(game2ChallengeBonusPointsInput),
        printStyle,
      },
      brandId: selectedBrandId ?? undefined,
    };
  }

  /** Build, upsert, and remember the session id; clears the device draft. */
  async function persistLiveSession(): Promise<LiveSessionV1> {
    const session = buildLiveSessionPayload();
    await upsertLiveSession(session);
    savedSessionIdRef.current = session.id;
    sessionCreatedAtRef.current = session.createdAt;
    // The prep is now safely on the server, the device draft has done its job.
    // The saved state becomes the new baseline for future draft writes.
    clearPrepDraft(editSessionParam);
    setDraftNotice("");
    hydratedSignatureRef.current = draftSignature;
    return session;
  }

  async function saveLiveSession() {
    setSavingLive(true);
    try {
      const session = await persistLiveSession();
      setLiveSessionNotice(`Saved live session: ${session.name}`);
      setError("");
    } catch (err: unknown) {
      setLiveSessionNotice("");
      setError(err instanceof Error ? err.message : "Failed to save live session.");
    } finally {
      setSavingLive(false);
    }
  }
  saveLiveSessionRef.current = saveLiveSession;

  async function exportLiveSession() {
    setSavingLive(true);
    try {
      const session = await persistLiveSession();
      const json = exportLiveSessionJson(session);
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      downloadBlob(
        blob,
        `music-bingo-live-session-${sanitizeFilenamePart(session.name, "session")}.json`
      );
      setLiveSessionNotice(`Exported live session: ${session.name}`);
      setError("");
    } catch (err: unknown) {
      setLiveSessionNotice("");
      setError(err instanceof Error ? err.message : "Failed to export live session.");
    } finally {
      setSavingLive(false);
    }
  }

  async function onDownloadOnly() {
    setError("");
    setQrNotice("");
    setBusy(true);
    try {
      const count = Number.parseInt(countInput, 10);
      if (!Number.isFinite(count) || count < 1 || count > 200) {
        throw new Error("Pages must be a whole number between 1 and 200.");
      }

      const pdfForm = buildBaseFormData();
      pdfForm.set("count", String(count));

      const res = await fetch("/api/generate", { method: "POST", body: pdfForm });
      assertSignedIn(res);
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || "Failed to generate output bundle.");
      }

      setQrNotice(promotionNotice(res.headers));

      const blob = await res.blob();
      const filename =
        res.headers.get("content-disposition")?.match(/filename="(.+)"/)?.[1] ??
        "music-bingo-event-pack.zip";
      downloadBlob(blob, filename);
    } catch (err: any) {
      setError(err?.message ?? "Failed to generate output bundle.");
    } finally {
      setBusy(false);
    }
  }

  async function connectSpotify(opts: { clearError?: boolean } = {}): Promise<boolean> {
    const clearError = opts.clearError ?? true;
    // Playlists already made stay attached: they exist in Spotify whatever the
    // connection, and dropping only some of their state locked Save.
    if (clearError) setError("");
    setSpotifyConnecting(true);
    try {
      const w = window.open("/api/spotify/authorize", "spotify_auth", "popup,width=520,height=720");
      if (!w) {
        // Popup blocked (common on iPhone): sign in on this page and come back.
        window.location.assign(spotifyAuthorizeUrl(window.location));
        return false;
      }

      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          window.removeEventListener("message", onMessage);
          window.clearInterval(timer);
        };
        const onMessage = (event: MessageEvent) => {
          if (event.origin !== window.location.origin) return;
          const data = event.data as any;
          if (!data || typeof data !== "object") return;
          if (data.type !== "spotify-auth") return;
          cleanup();
          if (data.ok) resolve();
          else reject(new Error(data.error || "Spotify auth failed."));
        };
        const timer = window.setInterval(() => {
          if (w.closed) {
            cleanup();
            reject(
              new Error(
                "Spotify login window closed.\n\n"
                  + "If you saw \"INVALID_CLIENT: Invalid redirect URI\", add this Redirect URI in your Spotify app settings:\n"
                  + `  ${spotifyCallbackUrl}\n`
                  + "\nAlso consider adding the localhost version:\n"
                  + "  http://localhost:3000/api/spotify/callback"
              )
            );
          }
        }, 400);
        window.addEventListener("message", onMessage);
      });

      const status = await fetch("/api/spotify/status", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : { connected: false }))
        .catch(() => ({ connected: false }));
      setSpotifyConnected(Boolean(status.connected));
      return Boolean(status.connected);
    } catch (err: any) {
      setError(err?.message ?? "Failed to connect Spotify.");
      setSpotifyConnected(false);
      return false;
    } finally {
      setSpotifyConnecting(false);
    }
  }

  async function disconnectSpotify() {
    setError("");
    setSpotifyConnecting(true);
    try {
      await fetch("/api/spotify/disconnect", { method: "POST" });
      setSpotifyConnected(false);
    } catch (err: any) {
      setError(err?.message ?? "Failed to disconnect Spotify.");
    } finally {
      setSpotifyConnecting(false);
    }
  }

  function introSongMatchesUrl(songs: IntroSong[], type: IntroSong["type"], rawUrl: string): boolean {
    const url = rawUrl.trim();
    return songs.some((song) => song.type === type && song.trackId && song.spotifyUrl.trim() === url);
  }

  async function resolveIntroSongUrl(
    type: IntroSong["type"],
    rawUrl: string,
    label: string
  ): Promise<IntroSong | null> {
    const url = rawUrl.trim();
    if (!url) return null;

    const parseResult = parseSpotifyTrackUrl(url);
    if ("error" in parseResult) {
      throw new Error(`${label}: ${parseResult.error}`);
    }

    const res = await fetch(`/api/spotify/track/${encodeURIComponent(parseResult.trackId)}`);
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: "Request failed" }));
      const message = typeof body?.error === "string" ? body.error : "Request failed";
      throw new Error(`${label}: ${message}`);
    }

    const data = (await res.json()) as {
      trackId: string;
      title: string;
      artist: string;
    };

    return {
      type,
      spotifyUrl: url,
      trackId: data.trackId,
      artist: data.artist,
      title: data.title,
    };
  }

  async function resolvePendingIntroSongs(): Promise<{
    game1IntroSongs: IntroSong[];
    game2IntroSongs: IntroSong[];
  }> {
    let nextGame1IntroSongs = game1IntroSongs;
    let nextGame2IntroSongs = game2IntroSongs;

    if (game1IntroUrl.trim() && !introSongMatchesUrl(nextGame1IntroSongs, "dance-along", game1IntroUrl)) {
      const resolved = await resolveIntroSongUrl("dance-along", game1IntroUrl, "Game 1 dance along song");
      if (resolved) {
        nextGame1IntroSongs = [
          ...nextGame1IntroSongs.filter((song) => song.type !== "dance-along"),
          resolved,
        ];
        setGame1IntroSongs(nextGame1IntroSongs);
      }
    }

    if (game2IntroUrl.trim() && !introSongMatchesUrl(nextGame2IntroSongs, "sing-along", game2IntroUrl)) {
      const resolved = await resolveIntroSongUrl("sing-along", game2IntroUrl, "Game 2 sing along song");
      if (resolved) {
        nextGame2IntroSongs = [
          ...nextGame2IntroSongs.filter((song) => song.type !== "sing-along"),
          resolved,
        ];
        setGame2IntroSongs(nextGame2IntroSongs);
      }
    }

    return {
      game1IntroSongs: nextGame1IntroSongs,
      game2IntroSongs: nextGame2IntroSongs,
    };
  }

  async function createSpotifyPlaylists(
    opts: { form?: FormData; clearError?: boolean } = {}
  ): Promise<SpotifyPlaylistResult[] | null> {
    const clearError = opts.clearError ?? true;
    if (clearError) { setError(""); clearPlaylists(); }
    setSpotifyCreating(true);
    try {
      const form = opts.form ?? buildBaseFormData();
      const res = await fetch("/api/spotify/create-playlist", { method: "POST", body: form });
      if (!res.ok) {
        const msg = await res.text().catch(() => "");
        if (res.status === 401) setSpotifyConnected(false);
        throw new Error(msg || "Failed to create Spotify playlists.");
      }
      const data = await res.json();
      const playlists = Array.isArray(data?.playlists)
        ? data.playlists
            .map((item: any) => ({
              gameNumber: Number(item?.gameNumber ?? 0),
              theme: typeof item?.theme === "string" ? item.theme : DEFAULT_GAME_THEME,
              playlistId: typeof item?.playlistId === "string" ? item.playlistId : null,
              playlistName: String(item?.playlistName ?? "Music Bingo"),
              playlistUrl: typeof item?.playlistUrl === "string" ? item.playlistUrl : null,
              totalSongs: Number(item?.totalSongs ?? 0),
              addedCount: Number(item?.addedCount ?? 0),
              notFoundCount: Number(item?.notFoundCount ?? 0),
              notFound: Array.isArray(item?.notFound)
                ? item.notFound
                    .map((s: any) => ({
                      artist: typeof s?.artist === "string" ? s.artist : "",
                      title: typeof s?.title === "string" ? s.title : "",
                    }))
                    .filter((s: any) => Boolean(s.artist && s.title))
                : [],
            }))
            .filter(
              (item: SpotifyPlaylistResult) => item.gameNumber === 1 || item.gameNumber === 2
            )
        : [];
      setSpotifyResult(playlists);
      return playlists;
    } catch (err: any) {
      setError(err?.message ?? "Failed to create Spotify playlists.");
      return null;
    } finally {
      setSpotifyCreating(false);
    }
  }

  async function handleCreatePlaylists() {
    setError("");
    setQrNotice("");
    clearPlaylists();
    setLiveSessionNotice("");
    setBusy(true);
    try {
      if (!spotifyConnected) {
        const ok = await connectSpotify({ clearError: false });
        if (!ok) return;
      }
      const resolvedIntroSongs = await resolvePendingIntroSongs();
      // Sign after the intro lookup, using the songs it filled in. Signed
      // before it, the inputs stopped matching as soon as the lookup landed and
      // the new playlists were discarded at once (16 October 2026).
      const createdSignature = signPlaylistInputs({
        eventDate,
        game1Theme,
        game2Theme,
        game1SongsText,
        game2SongsText,
        game1IntroUrl,
        game2IntroUrl,
        ...resolvedIntroSongs,
      });
      const form = buildBaseFormData(resolvedIntroSongs);
      const created = await createSpotifyPlaylists({ form, clearError: false });
      if (!created?.length) return;

      setPlaylistSignature(createdSignature);
      const mapped: PlaylistPhaseResult[] = created
        .filter((r): r is SpotifyPlaylistResult & { playlistId: string } =>
          r.playlistId !== null && (r.gameNumber === 1 || r.gameNumber === 2)
        )
        .map((r) => ({
          gameNumber: r.gameNumber as 1 | 2,
          playlistId: r.playlistId,
          playlistUrl: r.playlistUrl,
          addedCount: r.addedCount,
          totalSongs: r.totalSongs,
          notFoundSongs: r.notFound,
        }));
      if (mapped.length > 0) {
        setPlaylistResults(mapped);
        setPlaylistsCreated(true);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to create playlists.";
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateEventPack() {
    setError("");
    setQrNotice("");
    setBusy(true);
    try {
      const count = Number.parseInt(countInput, 10);
      if (!Number.isFinite(count) || count < 1 || count > 200) {
        throw new Error("Pages must be a whole number between 1 and 200.");
      }

      const pdfForm = buildBaseFormData();
      pdfForm.set("count", String(count));

      const res = await fetch("/api/generate", { method: "POST", body: pdfForm });
      assertSignedIn(res);
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || "Failed to generate output bundle.");
      }

      setQrNotice(promotionNotice(res.headers));

      const blob = await res.blob();
      const filename =
        res.headers.get("content-disposition")?.match(/filename="(.+)"/)?.[1] ??
        "music-bingo-event-pack.zip";
      downloadBlob(blob, filename);

      pendingAutoSave.current = true;
      if (livePlaylistByGame) {
        saveLiveSessionRef.current?.();
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to generate output bundle.";
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  /** Resolve a missing song row by posting a Spotify track URL to the resolve-missing route. */
  async function handleResolveMissingSong(opts: {
    gameNumber: 1 | 2;
    artist: string;
    title: string;
    spotifyTrackUrl: string;
  }): Promise<{ ok: true; trackId: string } | { ok: false; error: string }> {
    const playlistId =
      opts.gameNumber === 1
        ? (livePlaylistByGame?.game1.playlistId ?? playlistResults?.find((p) => p.gameNumber === 1)?.playlistId)
        : (livePlaylistByGame?.game2.playlistId ?? playlistResults?.find((p) => p.gameNumber === 2)?.playlistId);

    if (!playlistId) {
      return { ok: false, error: "Playlist not yet created — create Spotify playlists first." };
    }

    try {
      const res = await fetch(`/api/spotify/playlist/${encodeURIComponent(playlistId)}/resolve-missing`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          resolutions: [{ artist: opts.artist, title: opts.title, spotifyTrackUrl: opts.spotifyTrackUrl }],
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        return { ok: false, error: (data as any)?.error ?? `Server error ${res.status}` };
      }
      const resolved = (data as any)?.resolved ?? [];
      const failed = (data as any)?.failed ?? [];
      if (resolved.length > 0 && resolved[0]?.trackId) {
        setResolvedMissing((prev) => [...prev, missingSongKey(opts.gameNumber, opts)]);
        return { ok: true, trackId: resolved[0].trackId as string };
      }
      const failMsg = failed[0]?.error ?? "Track not found on Spotify.";
      return { ok: false, error: failMsg };
    } catch (err: unknown) {
      return { ok: false, error: err instanceof Error ? err.message : "Network error." };
    }
  }

  async function handleRefreshFromSpotify() {
    setRefreshing(true);
    try {
      if (!playlistResults) return;
      const updated = await Promise.all(
        playlistResults.map(async (pr) => {
          const res = await fetch(`/api/spotify/playlist-tracks/${pr.playlistId}`);
          if (!res.ok) return pr;
          const data = await res.json();
          return {
            ...pr,
            addedCount: Number(data.total ?? pr.addedCount),
            totalSongs: Number(data.total ?? pr.totalSongs),
            notFoundSongs: [],
          };
        })
      );
      setPlaylistResults(updated);
    } finally {
      setRefreshing(false);
    }
  }

  function goToStep(step: number) {
    setCurrentStep(step);
    window.scrollTo(0, 0);
  }

  return (
    <div className="host-root theme-desk">
      <AppHeader
        title="Music Bingo"
        subtitle="Event Prep"
        actions={
          <Link href="/host" className={buttonClass({ variant: "outline", size: "sm" })}>Live Host Console</Link>
        }
      />


      <main className="max-w-2xl mx-auto px-4 py-8">
        {editHydrationNotice && (
          <Banner tone="warning" className="mb-4">{editHydrationNotice}</Banner>
        )}

        {draftNotice && (
          <Banner tone="info" className="mb-4">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <span>{draftNotice}</span>
              <Button type="button" variant="outline" size="sm" onClick={discardDraft}>
                Discard draft
              </Button>
            </div>
          </Banner>
        )}

        {editingSessionId && !editHydrationNotice && (
          <div className="editbanner">
            <span className="pillmini">Editing</span>
            <span>
              <b>{editingSessionName || liveSessionName}</b> — changes save to the same game, so your host link &amp; cards stay valid.
            </span>
          </div>
        )}

        <div className="stepper">
          {STEPS.map((s, i) => (
            <button
              key={s.label}
              type="button"
              className={`stp${i === currentStep ? " active" : i < currentStep ? " done" : ""}`}
              onClick={() => i <= currentStep && goToStep(i)}
              aria-current={i === currentStep ? "step" : undefined}
            >
              <span className="num">{i < currentStep ? "✓" : i + 1}</span>
              <span className="lbl">{s.label}</span>
            </button>
          ))}
        </div>

        {currentStep === 0 && (
          <StepEventSetup
            eventDate={eventDate}
            onEventDate={setEventDate}
            countInput={countInput}
            onCountInput={setCountInput}
            songPlaySecondsInput={songPlaySecondsInput}
            onSongPlaySecondsInput={setSongPlaySecondsInput}
            albumRevealSecondsInput={albumRevealSecondsInput}
            onAlbumRevealSecondsInput={setAlbumRevealSecondsInput}
            titleRevealSecondsInput={titleRevealSecondsInput}
            onTitleRevealSecondsInput={setTitleRevealSecondsInput}
            artistRevealSecondsInput={artistRevealSecondsInput}
            onArtistRevealSecondsInput={setArtistRevealSecondsInput}
            onResetRevealDefaults={resetRevealTimingDefaults}
            sessionName={liveSessionName}
            onSessionName={(v) => {
              setLiveSessionName(v);
              setLiveSessionNameDirty(true);
            }}
            breakPlaylistId={breakPlaylistId}
            onBreakPlaylistId={setBreakPlaylistId}
            printStyle={printStyle}
            onPrintStyle={setPrintStyle}
            selectedBrandId={selectedBrandId}
            onSelectedBrandId={setSelectedBrandId}
            onNext={() => goToStep(1)}
          />
        )}

        {currentStep === 1 && (
          <StepGameConfig
            gameNumber={1}
            gameLabel="Dancing Challenge"
            theme={game1Theme}
            onTheme={setGame1Theme}
            songsText={game1SongsText}
            onSongsText={setGame1SongsText}
            challengeSongs={game1ChallengeSongs}
            onChallengeSongs={setGame1ChallengeSongs}
            challengeBonusPointsInput={game1ChallengeBonusPointsInput}
            onChallengeBonusPointsInput={setGame1ChallengeBonusPointsInput}
            introUrl={game1IntroUrl}
            onIntroUrlChange={setGame1IntroUrl}
            introSongs={game1IntroSongs}
            onIntroSongsChange={setGame1IntroSongs}
            spotifyConnected={spotifyConnected}
            parsed={parsedGame1}
            normalSongSeconds={normalSongSeconds}
            onBack={() => goToStep(0)}
            onNext={() => goToStep(2)}
            nextLabel="Next: Game 2 →"
          />
        )}

        {currentStep === 2 && (
          <StepGameConfig
            gameNumber={2}
            gameLabel="Sing-Along Challenge"
            theme={game2Theme}
            onTheme={setGame2Theme}
            songsText={game2SongsText}
            onSongsText={setGame2SongsText}
            challengeSongs={game2ChallengeSongs}
            onChallengeSongs={setGame2ChallengeSongs}
            challengeBonusPointsInput={game2ChallengeBonusPointsInput}
            onChallengeBonusPointsInput={setGame2ChallengeBonusPointsInput}
            introUrl={game2IntroUrl}
            onIntroUrlChange={setGame2IntroUrl}
            introSongs={game2IntroSongs}
            onIntroSongsChange={setGame2IntroSongs}
            spotifyConnected={spotifyConnected}
            parsed={parsedGame2}
            normalSongSeconds={normalSongSeconds}
            onBack={() => goToStep(1)}
            onNext={() => goToStep(3)}
            nextLabel="Next: Generate →"
          />
        )}

        {currentStep === 3 && (
          <StepGenerateConnect
            canSubmit={canSubmit}
            busy={busy}
            saving={savingLive}
            spotifyConnected={spotifyConnected}
            spotifyConnecting={spotifyConnecting}
            spotifyCreating={spotifyCreating}
            spotifyCallbackUrl={spotifyCallbackUrl}
            spotifyResult={spotifyResult}
            livePlaylistByGame={livePlaylistByGame}
            playlistsCreated={playlistsCreated}
            playlistResults={playlistResults}
            liveSessionName={liveSessionName}
            onLiveSessionName={(v) => {
              setLiveSessionName(v);
              setLiveSessionNameDirty(true);
            }}
            liveSessionNotice={liveSessionNotice}
            error={error}
            qrNotice={qrNotice}
            onCreatePlaylists={() => void handleCreatePlaylists()}
            onRefreshFromSpotify={() => void handleRefreshFromSpotify()}
            onGenerateEventPack={() => void handleGenerateEventPack()}
            onDownloadOnly={() => void onDownloadOnly()}
            onConnectSpotify={() => void connectSpotify()}
            onDisconnectSpotify={() => void disconnectSpotify()}
            onSaveLiveSession={() => void saveLiveSession()}
            onExportLiveSession={() => void exportLiveSession()}
            onBack={() => goToStep(2)}
            refreshing={refreshing}
            onResolveMissingSong={handleResolveMissingSong}
          />
        )}
      </main>
    </div>
  );
}

export default function PrepPage() {
  return (
    <Suspense>
      <PrepPageInner />
    </Suspense>
  );
}
