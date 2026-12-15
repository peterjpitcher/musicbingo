"use client";

import { spotifyAuthorizeUrl, takeSpotifyOutcome } from "@/lib/spotifyReturnPath";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useWakeLock } from "@anchor-nights/kit/tv";
import { PairTvForm } from "@anchor-nights/kit/pairing/screens";
import { AnchorLogo, Banner, buttonClass, Card, Dock } from "@anchor-nights/kit/ui";
import { pairTv } from "@/app/tv/actions";
import { useHostControl } from "@/hooks/useHostControl";
import { assertSignedIn, SignInRequiredError } from "@/lib/live/signInGuard";
import { publishLiveMessage } from "@/lib/live/channel";
import { ensureHostDeviceId, HOST_DEVICE_HEADER } from "@/lib/live/hostDevice";
import type { RemoteAction, RemoteArgs } from "@/lib/live/remoteActions";
import {
  HANDOVER_GRACE_MS,
  isHolderStale,
  isRemoteRole,
  shouldAutoTakeOver,
  shouldRequestHandover,
} from "@/lib/live/remoteRole";
import { parseSongListText } from "@/lib/parser";
import { TAKEOVER_AFTER_S } from "@/lib/live/hostControl";
import { NowPlayingPanel } from "@/components/host/NowPlayingPanel";
import { GameFlowPanel } from "@/components/host/GameFlowPanel";
import { TimingPanel } from "@/components/host/TimingPanel";
import { ContentPanel } from "@/components/host/ContentPanel";
import { WelcomeSongPanel } from "@/components/host/WelcomeSongPanel";
import { PlaylistPanel } from "@/components/host/PlaylistPanel";
import { AwardPointsModal, type AwardPreset } from "@/components/host/AwardPointsModal";
import { SpeakerModal } from "@/components/host/SpeakerModal";
import { speakerMismatch } from "@/lib/live/speaker";
import { SPLIT_VIEW_QUERY } from "@/lib/live/splitView";
import { SCREEN_REGISTRY } from "@/components/screens/registry";
import { ScoreToastOverlay } from "@/components/screens/ScoreToastOverlay";
import { EditContext, type EditContextValue } from "@/components/motifs/EditContext";
import { TvCornerLogo } from "@/components/motifs/TvCornerLogo";
import { gameSongTotal } from "@/lib/live/songCount";
import { SHOW_STEPS, adjacentShowStep, normalizeScreenId, showStepsFor, type ScreenId } from "@/lib/live/runOfShow";
import { resolveBreakPlaylist } from "@/lib/spotifyPlaylistId";
import { deriveScreenId } from "@/lib/live/deriveScreen";
import { getContent, type ContentKey } from "@/lib/live/content";
import { DEFAULT_BRAND_CONFIG } from "@/lib/brands/defaultBrand";
import type { BrandConfig } from "@/lib/brands/types";
import {
  computeRevealState,
  shouldRecoverRunningMode,
  shouldTriggerNextForTrack,
  updateAdvanceTrackMarker,
} from "@/lib/live/reveal";
import { makeIntroTracking, trackIntroPlayback, type IntroTracking } from "@/lib/live/introState";
import {
  findSongStartMs,
  nextSongStartMs,
  songProgressMs,
  songStartSeekIgnored,
  songStartSeekMs,
} from "@/lib/live/songStart";
import { getLiveSession, upsertLiveSession } from "@/lib/live/sessionApi";
import {
  formatSecondsInput,
  formatTimingMs,
  parseRevealConfigInputs,
} from "@/lib/live/timing";
import { readRuntimeState, writeRuntimeState } from "@/lib/live/storage";
import {
  clearQueuedRuntime,
  isQueuedRuntimeStale,
  pushRuntimeState,
  queueRuntime,
  readQueuedRuntime,
  shouldRetry,
  syncStateFor,
  type SyncState,
} from "@/lib/live/runtimeSync";
import { matchChallengeSong } from "@/lib/live/challenge";
import {
  CHALLENGE_REVEAL_CONFIG,
  DEFAULT_CHALLENGE_BONUS_POINTS,
  DEFAULT_WELCOME_SONG,
  DEFAULT_REVEAL_CONFIG,
  MAX_SONG_EXTENSION_MS,
  MAX_SONG_PLAY_MS,
  MAX_TEAM_SCORE,
  MIN_SONG_PLAY_MS,
  LIVE_RUNTIME_VERSION,
  getRevealConfigWithExtension,
  getChallengeSongs,
  getIntroSongs,
  hasPlayableWarmup,
  makeEmptyRuntimeState,
  sanitizeChallengeBonusPoints,
  withDefaultWelcomeSong,
  type LiveRuntimeState,
  type LiveSessionV1,
  type LiveTeamScore,
  type LiveTrackSnapshot,
  type RevealConfig,
} from "@/lib/live/types";

// Reading the game from the server on open: tries before the console gives up.
const RUNTIME_LOAD_ATTEMPTS = 4;
const RUNTIME_LOAD_ERROR =
  "Could not read this game from the server, so this console has not taken control and has changed nothing. Check the connection, then reload this page.";

const AWARD_PRESETS: AwardPreset[] = [
  { label: "1 Line", points: 15 },
  { label: "2 Lines", points: 25 },
  { label: "Full House", points: 50 },
  { label: "KaraFun 1st", points: 30 },
  { label: "KaraFun 2nd", points: 20 },
  { label: "KaraFun 3rd", points: 10 },
];

function getChallengeBonusPoints(game: LiveSessionV1["games"][number] | null): number {
  return sanitizeChallengeBonusPoints(game?.challengeBonusPoints ?? DEFAULT_CHALLENGE_BONUS_POINTS);
}

function getRevealConfig(
  session: LiveSessionV1,
  activeGameNumber: 1 | 2 | null,
  track: { title: string; artist: string } | null,
  normalRevealConfig: RevealConfig = session.revealConfig
): RevealConfig {
  const game = activeGameNumber
    ? session.games.find((g) => g.gameNumber === activeGameNumber) ?? null
    : null;
  return matchChallengeSong(track, game) ? CHALLENGE_REVEAL_CONFIG : normalRevealConfig;
}

type LiveStatusResponse = {
  connected?: boolean;
  canControlPlayback?: boolean;
  activeDevice?: {
    id?: string | null;
    name?: string;
    type?: string;
    isActive?: boolean;
    isRestricted?: boolean;
  } | null;
  playback?: {
    trackId?: string | null;
    title?: string;
    artist?: string;
    albumImageUrl?: string | null;
    progressMs?: number;
    durationMs?: number;
    isPlaying?: boolean;
  } | null;
  warnings?: unknown;
  error?: { code?: string; message?: string };
};

type LiveCommandResponse = LiveStatusResponse & {
  ok?: boolean;
  action?: string;
  /** A problem the host should see even though the command went through. */
  hostWarning?: string | null;
};

function makeScoreId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function getWinnersRevealTotal(runtime: LiveRuntimeState): number {
  const scoredTeamCount = runtime.teamScores.filter((team) => team.name.trim()).length;
  return scoredTeamCount > 0 ? scoredTeamCount : 2;
}

function getWinnersRevealCount(runtime: LiveRuntimeState): number {
  return Math.min(getWinnersRevealTotal(runtime), Math.max(0, runtime.winnersRevealCount));
}

function normalizeWarnings(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((value) => (typeof value === "string" && value.trim() ? value.trim() : null))
    .filter((value): value is string => Boolean(value));
}

function normalizeTrackSnapshot(
  playback: LiveStatusResponse["playback"]
): LiveTrackSnapshot | null {
  if (!playback || typeof playback !== "object") return null;
  return {
    trackId: typeof playback.trackId === "string" ? playback.trackId : null,
    title: typeof playback.title === "string" ? playback.title : "",
    artist: typeof playback.artist === "string" ? playback.artist : "",
    albumImageUrl:
      typeof playback.albumImageUrl === "string" ? playback.albumImageUrl : null,
    progressMs:
      typeof playback.progressMs === "number" && Number.isFinite(playback.progressMs)
        ? playback.progressMs
        : 0,
    durationMs:
      typeof playback.durationMs === "number" && Number.isFinite(playback.durationMs)
        ? playback.durationMs
        : 0,
    isPlaying: Boolean(playback.isPlaying),
  };
}

/** The game's break playlist, or the default one; empty only before the game loads. */
function sessionBreakPlaylist(session: { breakPlaylistId?: string | null } | null | undefined): string {
  return session ? resolveBreakPlaylist(session.breakPlaylistId) : "";
}

export default function HostSessionControllerPage() {
  const params = useParams<{ sessionId: string }>();
  const sessionId = useMemo(
    () => (typeof params?.sessionId === "string" ? params.sessionId : ""),
    [params?.sessionId]
  );

  const wakeLock = useWakeLock();

  // This tab's console id for the server-held control lock (spec M-9).
  const [deviceId, setDeviceId] = useState<string | null>(null);
  useEffect(() => {
    if (sessionId) setDeviceId(ensureHostDeviceId(sessionId));
  }, [sessionId]);
  // Set once this game's runtime has been read from the server. Until then
  // this tab never asks for control, so it can never save a blank or
  // out-of-date game over the live one (the reset of 11 December 2026: a
  // phone reloaded, took control, could not read the game and saved a blank one).
  const [runtimeReady, setRuntimeReady] = useState<boolean>(false);
  const control = useHostControl(sessionId, runtimeReady ? deviceId : null);
  const isController = control.state.status === "held";
  const { markLost, takeOver, release: releaseControl, takeIfReleased } = control;
  const isControllerRef = useRef(false);
  useEffect(() => {
    isControllerRef.current = isController;
  }, [isController]);
  // The runtime version this console last saw from the server; every save
  // presents it, and the server refuses an out-of-date one (spec M-9).
  const versionRef = useRef<number | null>(null);
  const runtimeRef = useRef<LiveRuntimeState>(makeEmptyRuntimeState(sessionId || "pending"));
  const pollAbortRef = useRef<AbortController | null>(null);
  // Circuit-breaker: stop polling after a 401 until the user reconnects Spotify.
  const spotifyDisconnectedRef = useRef<boolean>(false);
  const [session, setSession] = useState<LiveSessionV1 | null>(null);
  const [runtime, setRuntime] = useState<LiveRuntimeState>(
    makeEmptyRuntimeState(sessionId || "pending")
  );
  const [notice, setNotice] = useState<string>("");
  const [noticeVariant, setNoticeVariant] = useState<"success" | "warning">("success");
  const [syncState, setSyncState] = useState<SyncState>({ status: "saved" });
  const pollFailCountRef = useRef<number>(0);
  const [error, setError] = useState<string>("");
  // Set when Spotify accepted a play command but nothing started playing.
  // Its own banner, so the success notices callers set cannot overwrite it,
  // and it clears itself as soon as a status poll sees music playing.
  const [playbackWarning, setPlaybackWarning] = useState<string>("");
  const [spotifyDisconnected, setSpotifyDisconnected] = useState<boolean>(false);
  const [linksBusy, setLinksBusy] = useState<"copy" | "cancel" | null>(null);
  const [linksNotice, setLinksNotice] = useState<string>("");
  const [_commandBusy, setCommandBusy] = useState<boolean>(false);
  // Welcome Song control: in-flight flag and inline error for the "Set song" resolve step.
  const [welcomeSongBusy, setWelcomeSongBusy] = useState<boolean>(false);
  const [welcomeSongError, setWelcomeSongError] = useState<string | null>(null);
  const [_playedTrackIds, setPlayedTrackIds] = useState<Set<string>>(new Set());
  const lastPlayedTrackIdRef = useRef<string | null>(null);
  const [playlistTracks, setPlaylistTracks] = useState<{ trackId: string; title: string; artist: string }[]>([]);
  const playlistTracksRef = useRef<{ trackId: string; title: string; artist: string }[]>([]);
  const loadedPlaylistIdRef = useRef<string | null>(null);
  // Guards against concurrent in-flight fetches for the same playlist.
  const fetchingPlaylistIdRef = useRef<string | null>(null);
  const [_playlistLoadError, setPlaylistLoadError] = useState<boolean>(false);
  const [playlistRetryCount, _setPlaylistRetryCount] = useState<number>(0);
  const [songPlaySecondsInput, setSongPlaySecondsInput] = useState<string>("");
  const [albumRevealSecondsInput, setAlbumRevealSecondsInput] = useState<string>("");
  const [titleRevealSecondsInput, setTitleRevealSecondsInput] = useState<string>("");
  const [artistRevealSecondsInput, setArtistRevealSecondsInput] = useState<string>("");
  const [awardModalOpen, setAwardModalOpen] = useState<boolean>(false);
  const [speakerModalOpen, setSpeakerModalOpen] = useState<boolean>(false);
  /** The device Spotify last reported as playing, to warn when it is not the pinned speaker. */
  const [activeSpotifyDevice, setActiveSpotifyDevice] = useState<{ id: string | null; name: string } | null>(null);
  const [_timingSaving, setTimingSaving] = useState<boolean>(false);
  // Resolved Spotify track IDs for all challenge songs of the active game.
  const challengeTrackIdsRef = useRef<Set<string>>(new Set());
  // Resolved Spotify track ID for the intro song (first track in playlist when introSongArtist is set).
  const introTrackIdRef = useRef<string | null>(null);
  // Start times ("@0:40" in the song list) by playlist track id, resolved when
  // the playlist loads; the text match covers relinked tracks.
  const songStartByTrackIdRef = useRef<Map<string, number>>(new Map());
  // The track the console last jumped to its start time, so it seeks once.
  const songStartSeekedTrackRef = useRef<string | null>(null);
  const songStartSeekedAtRef = useRef(0);
  // Anchor-based intro tracking set by playIntroSong; survives stale status
  // reports and market-relinked track ids (see lib/live/introState.ts).
  const introAnchorRef = useRef<IntroTracking | null>(null);
  // Auto-advance guards: one skip command in flight at a time, and a count of
  // consecutive failures so the retry loop can surface a warning.
  const advanceInFlightRef = useRef<boolean>(false);
  const advanceFailCountRef = useRef<number>(0);
  // Consecutive polls seen with the runtime on "paused" while Spotify reports
  // real playback on a game screen. Used to restore auto-advance (see pollStatus).
  const pausedButPlayingPollsRef = useRef<number>(0);
  // When the tab went hidden (browser throttling suspends the poll loop).
  const hiddenAtMsRef = useRef<number | null>(null);

  // ---- After Hours console additions ----
  const [brand, setBrand] = useState<BrandConfig | null>(null);
  const [editing, setEditing] = useState<boolean>(false);
  const [contentCollapsed, setContentCollapsed] = useState<boolean>(false);
  // Phone and tablet layout (1080px and below): the setup panels and the TV
  // preview start folded away. CSS does the hiding (data attributes on the
  // root), so nothing is ever unmounted when the screen folds or unfolds.
  const [setupOpen, setSetupOpen] = useState<boolean>(false);
  const [tvPreviewOpen, setTvPreviewOpen] = useState<boolean>(false);
  // TV preview scale (ResizeObserver on the frame container)
  const [previewScale, setPreviewScale] = useState<number>(0.27);
  const tvFrameRef = useRef<HTMLDivElement | null>(null);

  // Load brand from the session API.
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    fetch(`/api/sessions/${encodeURIComponent(sessionId)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { brand?: BrandConfig } | null) => {
        if (data?.brand && !cancelled) setBrand(data.brand);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  // TV preview scale: fit the 1920px canvas into the frame container.
  useEffect(() => {
    const fit = (): void => {
      // A hidden preview (display: none) measures 0: keep the last good scale
      // rather than setting 0 or NaN, and refit when it is shown again.
      const width = tvFrameRef.current?.clientWidth ?? 0;
      if (width > 0) setPreviewScale(width / 1920);
    };
    fit();
    const ro = new ResizeObserver(fit);
    if (tvFrameRef.current) ro.observe(tvFrameRef.current);
    window.addEventListener("resize", fit);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, []);

  useEffect(() => {
    runtimeRef.current = runtime;
  }, [runtime]);

  useEffect(() => {
    playlistTracksRef.current = playlistTracks;
  }, [playlistTracks]);

  useEffect(() => {
    if (!session) return;
    setSongPlaySecondsInput(formatSecondsInput(session.revealConfig.nextMs));
    setAlbumRevealSecondsInput(formatSecondsInput(session.revealConfig.albumMs));
    setTitleRevealSecondsInput(formatSecondsInput(session.revealConfig.titleMs));
    setArtistRevealSecondsInput(formatSecondsInput(session.revealConfig.artistMs));
  }, [session]);

  // Track which song IDs have been played so far.
  // When the playlist is loaded, mark all tracks up to and including the current one
  // as played — this ensures resuming from a break shows the correct history.
  useEffect(() => {
    const track = runtime.currentTrack;
    if (!track?.trackId || track.trackId === lastPlayedTrackIdRef.current) return;
    lastPlayedTrackIdRef.current = track.trackId;
    const tracks = playlistTracksRef.current;
    const currentIndex = tracks.findIndex((t) => t.trackId === track.trackId);
    if (currentIndex >= 0) {
      // Mark every track up to the current one as played.
      const preceding = tracks.slice(0, currentIndex + 1).map((t) => t.trackId);
      setPlayedTrackIds((prev) => new Set([...prev, ...preceding]));
    } else {
      // Playlist not loaded yet or track not found — fall back to incremental add.
      setPlayedTrackIds((prev) => new Set([...prev, track.trackId!]));
    }
  }, [runtime.currentTrack]);

  // Fetch the full playlist track listing when the active game changes.
  // Once loaded, resolve challenge songs and intro song to their exact Spotify track IDs.
  // playlistRetryCount is incremented by the Retry button to force a re-fetch after failure.
  useEffect(() => {
    // Before a game starts, load game 1's playlist so the song list shows
    // Spotify's own order (the playlist was shuffled when it was made, so the
    // prep list's order is not the order it plays in).
    const gameNumber = runtime.activeGameNumber ?? 1;
    const game = session?.games.find((g) => g.gameNumber === gameNumber) ?? null;
    const playlistId = game?.playlistId ?? null;
    // Skip if no playlist, already successfully loaded, or a fetch is already in flight.
    if (!playlistId || playlistId === loadedPlaylistIdRef.current || playlistId === fetchingPlaylistIdRef.current) return;
    fetchingPlaylistIdRef.current = playlistId;
    setPlaylistLoadError(false);
    setPlaylistTracks([]);
    challengeTrackIdsRef.current = new Set();
    songStartByTrackIdRef.current = new Map();
    introTrackIdRef.current = null;
    void fetch(`/api/spotify/playlist/${encodeURIComponent(playlistId)}/tracks`, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) {
          fetchingPlaylistIdRef.current = null;
          setPlaylistLoadError(true);
          return;
        }
        const data = (await res.json()) as { tracks?: { trackId: string; title: string; artist: string }[] };
        if (!data.tracks) {
          fetchingPlaylistIdRef.current = null;
          setPlaylistLoadError(true);
          return;
        }
        // Lock the success ref only after a successful response so failures stay retryable.
        loadedPlaylistIdRef.current = playlistId;
        fetchingPlaylistIdRef.current = null;
        setPlaylistTracks(data.tracks);
        // Resolve all challenge song track IDs against Spotify metadata using the same
        // matcher as runtime detection, including legacy swapped title/artist data.
        if (game) {
          const matched = new Set<string>();
          for (const playlistTrack of data.tracks) {
            if (playlistTrack.trackId && matchChallengeSong(playlistTrack, game)) {
              matched.add(playlistTrack.trackId);
            }
          }
          challengeTrackIdsRef.current = matched;
          const starts = new Map<string, number>();
          for (const playlistTrack of data.tracks) {
            const startMs = playlistTrack.trackId ? findSongStartMs(playlistTrack, game.songStarts) : 0;
            if (startMs > 0) starts.set(playlistTrack.trackId, startMs);
          }
          songStartByTrackIdRef.current = starts;
        }
        if (game) {
          const intros = getIntroSongs(game);
          if (intros.length > 0 && intros[0].trackId) {
            introTrackIdRef.current = intros[0].trackId;
          } else if (game.introSongArtist && data.tracks.length > 0) {
            introTrackIdRef.current = data.tracks[0].trackId ?? null;
          }
        }
      })
      .catch(() => {
        fetchingPlaylistIdRef.current = null;
        setPlaylistLoadError(true);
      });
  }, [runtime.activeGameNumber, session, playlistRetryCount]);

  // ---- Saving the runtime (spec M-9, S4.3, S4.4) ----
  // One save in flight at a time, newest runtime next. Each save presents the
  // version this console last saw; the server holds it to the control lock
  // and that version, and answers why when it refuses. A refusal is shown and
  // never retried; a save that could not reach the server is kept and retried
  // every 5 seconds.
  const pendingSaveRef = useRef<LiveRuntimeState | null>(null);
  const saveInFlightRef = useRef<boolean>(false);
  // A runtime adopted from the server (after a conflict or a takeover) is not saved back.
  const adoptedRuntimeRef = useRef<LiveRuntimeState | null>(null);

  const adoptServerRuntime = useCallback(async (): Promise<void> => {
    if (!sessionId) return;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/runtime`, { cache: "no-store" });
      assertSignedIn(res);
      if (!res.ok) return;
      const data = (await res.json()) as { runtime: LiveRuntimeState | null; version: number };
      versionRef.current = data.version;
      if (data.runtime) {
        const adopted = withDefaultWelcomeSong(data.runtime);
        // A save queued before this (made from an older game) must never follow it.
        pendingSaveRef.current = null;
        clearQueuedRuntime(sessionId);
        adoptedRuntimeRef.current = adopted;
        runtimeRef.current = adopted;
        setRuntime(adopted);
      }
    } catch {
      // The next save or heartbeat says what is wrong.
    }
  }, [sessionId]);

  const flushSaves = useCallback(async (): Promise<void> => {
    if (!sessionId || !deviceId || saveInFlightRef.current) return;
    const next = pendingSaveRef.current;
    if (!next || versionRef.current === null || !isControllerRef.current) return;
    pendingSaveRef.current = null;
    saveInFlightRef.current = true;
    setSyncState((current) => (current.status === "retrying" ? current : { status: "saving" }));
    const outcome = await pushRuntimeState(sessionId, next, { deviceId, expectedVersion: versionRef.current });
    saveInFlightRef.current = false;

    if (outcome.kind === "saved") {
      versionRef.current = outcome.version;
      clearQueuedRuntime(sessionId);
      if (!pendingSaveRef.current) setSyncState({ status: "saved" });
    } else if (shouldRetry(outcome)) {
      // Keep the newest runtime for the retry, here and across a reload.
      pendingSaveRef.current = pendingSaveRef.current ?? next;
      queueRuntime(sessionId, pendingSaveRef.current);
      setSyncState(syncStateFor(outcome));
      return;
    } else {
      pendingSaveRef.current = null;
      clearQueuedRuntime(sessionId);
      setSyncState(syncStateFor(outcome));
      if (outcome.kind === "signed_out") {
        assertSignedIn(new Response(null, { status: outcome.status }));
      } else if (outcome.kind === "not_controller") {
        markLost(outcome.secondsSinceSeen);
      } else if (outcome.kind === "conflict") {
        await adoptServerRuntime();
      }
      return;
    }
    if (pendingSaveRef.current) void flushSaves();
  }, [sessionId, deviceId, markLost, adoptServerRuntime]);

  // Queue each new runtime once (the same object is never saved twice).
  const queuedRuntimeRef = useRef<LiveRuntimeState | null>(null);
  useEffect(() => {
    if (!sessionId || !isController) return;
    if (adoptedRuntimeRef.current === runtime || queuedRuntimeRef.current === runtime) return;
    queuedRuntimeRef.current = runtime;
    pendingSaveRef.current = runtime;
    void flushSaves();
  }, [runtime, sessionId, isController, flushSaves]);

  // Retry a save that could not reach the server, every 5 seconds and when
  // the browser comes back online. A runtime queued before a reload goes first.
  useEffect(() => {
    if (!sessionId || !isController) return;
    const queued = readQueuedRuntime(sessionId);
    if (queued && !pendingSaveRef.current) pendingSaveRef.current = queued;
    const retry = (): void => void flushSaves();
    retry();
    window.addEventListener("online", retry);
    const id = window.setInterval(retry, 5_000);
    return () => {
      window.removeEventListener("online", retry);
      window.clearInterval(id);
    };
  }, [sessionId, isController, flushSaves]);

  // Taking control (on open or by takeover): start from the server's runtime
  // when another console saved since this one last looked. Only on the
  // change into control, so a heartbeat that crosses this console's own save
  // never drops a newer local change.
  const serverVersion = control.state.serverVersion;
  const wasControllerRef = useRef(false);
  useEffect(() => {
    const becameController = isController && !wasControllerRef.current;
    wasControllerRef.current = isController;
    if (!becameController || serverVersion === null) return;
    if (versionRef.current === null || serverVersion > versionRef.current) void adoptServerRuntime();
  }, [isController, serverVersion, adoptServerRuntime]);

  // A console without control follows the one that has it, every 3 seconds,
  // so it shows the game as it stands and a takeover starts from there.
  // A phone (coarse pointer) with another console in control is the remote.
  const [isPhone, setIsPhone] = useState<boolean>(false);
  const isPhoneRef = useRef(false);
  useEffect(() => {
    isPhoneRef.current = isPhone;
  }, [isPhone]);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(pointer: coarse)");
    setIsPhone(query.matches);
    const onChange = (): void => setIsPhone(query.matches);
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  }, []);
  // The split view (an unfolded phone or a tablet): the playlist and the run
  // of show share one half. The same rules are in app/globals.css.
  const [sideBySide, setSideBySide] = useState<boolean>(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(SPLIT_VIEW_QUERY);
    setSideBySide(query.matches);
    const onChange = (): void => setSideBySide(query.matches);
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  }, []);
  // "Run the show on this phone instead" turns the remote off for this tab.
  const [remoteOptOut, setRemoteOptOut] = useState<boolean>(false);
  const remoteOptOutRef = useRef(false);
  const optOutKey = `music-bingo-remote-off:${sessionId}`;
  useEffect(() => {
    if (!sessionId) return;
    try {
      setRemoteOptOut(window.sessionStorage.getItem(optOutKey) === "1");
    } catch {
      // Storage blocked: the remote stays on for this page.
    }
  }, [sessionId, optOutKey]);
  useEffect(() => {
    remoteOptOutRef.current = remoteOptOut;
  }, [remoteOptOut]);
  const remoteMode = isRemoteRole({ isPhone, optedOut: remoteOptOut, status: control.state.status });
  const remoteModeRef = useRef(false);
  useEffect(() => {
    remoteModeRef.current = remoteMode;
  }, [remoteMode]);
  // The phone's own Spotify status poll and engine stay off while it is the remote.
  useEffect(() => {
    // Spotify belongs to the laptop while this phone is the remote: forget any sign-in trouble seen before the role was known.
    if (!remoteMode) return;
    spotifyDisconnectedRef.current = false;
    setSpotifyDisconnected(false);
  }, [remoteMode]);
  const remoteHandlersRef = useRef<Partial<Record<RemoteAction, (args: RemoteArgs) => unknown>> | null>(null);
  const suppressAutoTakeoverUntilRef = useRef(0);

  // The phone remote follows every second, so what it pressed shows at once.
  useEffect(() => {
    if (!sessionId || isController || control.state.status === "checking") return;
    const id = window.setInterval(() => void adoptServerRuntime(), remoteMode ? 1_000 : 3_000);
    return () => window.clearInterval(id);
  }, [sessionId, isController, control.state.status, adoptServerRuntime, remoteMode]);

  // ---- The phone remote (Peter, 11 December 2026) ----
  // The laptop in the cupboard runs the show and holds control; this phone,
  // finding another console in control, is its remote: each show button is
  // queued in the database and the console in control carries it out. The
  // roles are automatic (lib/live/remoteRole.ts). Nothing here changes a
  // console that holds control, or a laptop beside another laptop.
  const sendIntentRaw = useCallback(
    async (action: RemoteAction, args: RemoteArgs): Promise<Response | null> => {
      if (!sessionId || !deviceId) return null;
      try {
        return await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/intents`, {
          method: "POST",
          headers: { "Content-Type": "application/json", [HOST_DEVICE_HEADER]: deviceId },
          body: JSON.stringify({ action, args }),
          cache: "no-store",
        });
      } catch {
        return null;
      }
    },
    [sessionId, deviceId]
  );

  const recentSendsRef = useRef<Map<string, number>>(new Map());
  const sendIntent = useCallback(
    async (action: RemoteAction, args: RemoteArgs): Promise<boolean> => {
      // The same press twice inside a second is a double tap on a slow link, not two requests.
      const key = `${action}:${JSON.stringify(args)}`;
      const now = Date.now();
      const last = recentSendsRef.current.get(key);
      const repeatable = action === "extend" || action === "skip_30";
      if (!repeatable && last !== undefined && now - last < 1_000) return true;
      recentSendsRef.current.set(key, now);
      const res = await sendIntentRaw(action, args);
      if (!res) {
        setError("Could not reach the server to send that to the laptop.");
        return false;
      }
      if (res.status === 401 || res.status === 403) {
        try {
          assertSignedIn(res);
        } catch (err) {
          if (err instanceof SignInRequiredError) return false;
        }
      }
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(data?.error ?? "Could not send that to the laptop.");
        return false;
      }
      // No "Sent" notice (Peter, 11 December 2026): it made the page jump on
      // every press. The phone shows the result once the laptop has run it.
      setError("");
      return true;
    },
    [sendIntentRaw]
  );


  // The console in control claims the remote's queue about once a second (one
  // call in flight, five seconds after a failure) and runs each request in
  // order through the same handler its own button uses. A refusal that says
  // control moved stops the loop; the control hook decides what happens next.
  const handingOverRef = useRef(false);
  useEffect(() => {
    if (!sessionId || !deviceId || !isController) return;
    let stopped = false;
    let timer: number | undefined;
    const pause = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));

    const handOver = async (): Promise<boolean> => {
      // Only a phone gives the show back, and not one whose host chose to run it.
      if (!isPhoneRef.current || remoteOptOutRef.current || handingOverRef.current) return false;
      handingOverRef.current = true;
      try {
        await flushSaves();
        suppressAutoTakeoverUntilRef.current = Date.now() + HANDOVER_GRACE_MS;
        return await releaseControl();
      } finally {
        handingOverRef.current = false;
      }
    };

    const tick = async (): Promise<void> => {
      let delay = 1_000;
      try {
        const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/intents/claim`, {
          method: "POST",
          headers: { [HOST_DEVICE_HEADER]: deviceId },
          cache: "no-store",
        });
        if (res.status === 409) {
          stopped = true;
          return;
        }
        if (!res.ok) throw new Error(`The remote queue answered ${res.status}.`);
        const data = (await res.json()) as { intents?: { id: number; action: RemoteAction; args: RemoteArgs }[] };
        const intents = data.intents ?? [];
        for (let i = 0; i < intents.length; i += 1) {
          const intent = intents[i];
          if (stopped || !isControllerRef.current) break;
          try {
            if (intent.action === "handover") {
              // Ignored by a laptop (or a phone that chose to run the show): carry on with the rest.
              if (await handOver()) {
                // The claim already marked the rest of this batch as done:
                // queue them again so the laptop, now taking control, runs them.
                for (const rest of intents.slice(i + 1)) {
                  if (rest.action !== "handover") await sendIntentRaw(rest.action, rest.args);
                }
                break;
              }
              continue;
            }
            await remoteHandlersRef.current?.[intent.action]?.(intent.args);
          } catch (err) {
            console.warn("[remote] a request failed", intent.action, err);
          }
          // Let React settle the runtime before the next one reads it (two Nexts in a row move two screens).
          await pause(80);
        }
      } catch (err) {
        console.warn("[remote] could not read the queue", err);
        delay = 5_000;
      }
      if (!stopped) timer = window.setTimeout(() => void tick(), delay);
    };
    timer = window.setTimeout(() => void tick(), 500);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [sessionId, deviceId, isController, flushSaves, releaseControl, sendIntentRaw]);

  // A remote whose laptop has been silent for 30 seconds runs the show itself.
  const autoTakeoverBusyRef = useRef(false);
  useEffect(() => {
    if (!remoteMode || !control.takeoverReady) return;
    const attempt = (): void => {
      const now = Date.now();
      if (!shouldAutoTakeOver({ remote: remoteMode, takeoverReady: control.takeoverReady, now, suppressedUntil: suppressAutoTakeoverUntilRef.current })) {
        return;
      }
      if (autoTakeoverBusyRef.current) return;
      autoTakeoverBusyRef.current = true;
      void takeOver()
        .then((ok) => {
          if (!ok) return;
          setNoticeVariant("warning");
          setNotice("The laptop stopped answering, so this phone is running the show.");
        })
        .finally(() => {
          autoTakeoverBusyRef.current = false;
        });
    };
    // First try after a pause: a laptop that is only reloading lets go and re-takes within a second or two.
    const id = window.setInterval(attempt, 3_000);
    return () => window.clearInterval(id);
  }, [remoteMode, control.takeoverReady, takeOver]);

  // A visible laptop that finds a phone running the show asks for it back
  // (at most every 10 seconds), then tries to take it as soon as the phone
  // lets go. A hidden laptop never asks: Chrome throttles hidden windows.
  const lastHandoverAtRef = useRef<number | null>(null);
  const laptopStatus = control.state.status;
  useEffect(() => {
    if (!sessionId || !deviceId || isPhone || laptopStatus !== "lost") return;
    const timers: number[] = [];
    const ask = (): void => {
      const now = Date.now();
      if (
        !shouldRequestHandover({
          isPhone,
          status: laptopStatus,
          visible: document.visibilityState === "visible",
          now,
          lastRequestedAt: lastHandoverAtRef.current,
        })
      ) {
        return;
      }
      lastHandoverAtRef.current = now;
      void sendIntentRaw("handover", { kind: "laptop" });
      for (const ms of [2_000, 4_000, 6_000, 8_000]) timers.push(window.setTimeout(() => void takeIfReleased(), ms));
    };
    ask();
    const id = window.setInterval(ask, 2_000);
    document.addEventListener("visibilitychange", ask);
    return () => {
      window.clearInterval(id);
      timers.forEach((t) => window.clearTimeout(t));
      document.removeEventListener("visibilitychange", ask);
    };
  }, [sessionId, deviceId, isPhone, laptopStatus, sendIntentRaw, takeIfReleased]);

  const persistAndBroadcastRuntime = useCallback(
    (next: LiveRuntimeState) => {
      if (!sessionId) return;
      writeRuntimeState(sessionId, next);
      // Only the console in control speaks for the game on this device's TV window.
      if (isControllerRef.current) publishLiveMessage(sessionId, { type: "runtime_update", runtime: next });
    },
    [sessionId]
  );

  const commitRuntime = useCallback(
    (updater: LiveRuntimeState | ((prev: LiveRuntimeState) => LiveRuntimeState)) => {
      // Only the console in control changes the game (spec M-9); the others are read only.
      if (!sessionId || !isControllerRef.current) return;
      setRuntime((prev) => {
        const computed = typeof updater === "function" ? updater(prev) : updater;
        const next: LiveRuntimeState = {
          ...computed,
          version: LIVE_RUNTIME_VERSION,
          sessionId,
          updatedAtMs: Date.now(),
        };
        persistAndBroadcastRuntime(next);
        return next;
      });
    },
    [persistAndBroadcastRuntime, sessionId]
  );

  function addTeamScore(name: string): void {
    const trimmed = name.trim();
    if (!trimmed) return;
    commitRuntime((prev) => {
      const duplicate = prev.teamScores.some(
        (team) => team.name.trim().toLowerCase() === trimmed.toLowerCase()
      );
      if (duplicate) return prev;
      return {
        ...prev,
        teamScores: [
          ...prev.teamScores,
          { id: makeScoreId("team"), name: trimmed.slice(0, 80), score: 0 },
        ],
      };
    });
  }

  // "Open Display" on the laptop opens /tv (spec M-9). Signed in, the laptop
  // shows this game there without being paired; the console's
  // BroadcastChannel keeps that window instant.
  function openPrivateDisplay(): void {
    if (!sessionId) return;
    window.open(`/tv?session=${encodeURIComponent(sessionId)}`, "music_bingo_display");
  }

  // The fallback for a screen that cannot be paired: a TV link for this game,
  // copied to the clipboard. It works for 24 hours, or until links are cancelled.
  async function copyTvLink(): Promise<void> {
    if (!sessionId) return;
    setLinksBusy("copy");
    setLinksNotice("");
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/links`, { cache: "no-store" });
      assertSignedIn(res);
      const data = (await res.json().catch(() => null)) as { displayUrl?: string; error?: string } | null;
      if (!res.ok || !data?.displayUrl) throw new Error(data?.error ?? "Could not make a TV link.");
      await navigator.clipboard.writeText(data.displayUrl);
      setLinksNotice("TV link copied. It works for 24 hours, or until you cancel links.");
    } catch (err) {
      if (err instanceof SignInRequiredError) return;
      setError(err instanceof Error ? err.message : "Could not make a TV link.");
    } finally {
      setLinksBusy(null);
    }
  }

  // Cancels every host and TV link made so far for this game. Paired TVs carry on.
  async function cancelLinks(): Promise<void> {
    if (!sessionId) return;
    setLinksBusy("cancel");
    setLinksNotice("");
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/links`, { method: "DELETE" });
      assertSignedIn(res);
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? "Could not cancel the links. Try again.");
      }
      setLinksNotice("Every host and TV link made before now has stopped working. Paired TVs are not affected.");
    } catch (err) {
      if (err instanceof SignInRequiredError) return;
      setError(err instanceof Error ? err.message : "Could not cancel the links. Try again.");
    } finally {
      setLinksBusy(null);
    }
  }

  function removeTeamScore(teamId: string): void {
    commitRuntime((prev) => ({
      ...prev,
      teamScores: prev.teamScores.filter((team) => team.id !== teamId),
      scoreToast: prev.scoreToast?.teamId === teamId ? null : prev.scoreToast,
    }));
  }

  function awardTeamPoints(team: LiveTeamScore, points: number, label: string): void {
    const safePoints = Math.min(MAX_TEAM_SCORE, Math.max(0, Math.round(points)));
    if (!safePoints) return;
    commitRuntime((prev) => {
      const current = prev.teamScores.find((item) => item.id === team.id);
      if (!current) return prev;
      const nextTotal = Math.min(MAX_TEAM_SCORE, current.score + safePoints);
      return {
        ...prev,
        teamScores: prev.teamScores.map((item) =>
          item.id === team.id ? { ...item, score: nextTotal } : item
        ),
        scoreToast: {
          id: makeScoreId("score"),
          teamId: team.id,
          teamName: current.name,
          points: safePoints,
          label,
          total: nextTotal,
          createdAtMs: Date.now(),
        },
      };
    });
  }

  const applyStatusSnapshot = useCallback(
    (
      payload: LiveStatusResponse,
      opts?: { mode?: LiveRuntimeState["mode"] }
    ) => {
      if (!session) return;
      const warnings = normalizeWarnings(payload.warnings);
      const track = normalizeTrackSnapshot(payload.playback);
      setActiveSpotifyDevice(
        payload.activeDevice
          ? { id: payload.activeDevice.id ?? null, name: payload.activeDevice.name ?? "another device" }
          : null
      );
      commitRuntime((prev) => {
        const game = prev.activeGameNumber
          ? session.games.find((g) => g.gameNumber === prev.activeGameNumber) ?? null
          : null;
        const trackChanged = track?.trackId != null && track.trackId !== prev.currentTrack?.trackId;

        // --- Intro song detection ---
        // Primary: anchor tracking set by playIntroSong. It holds the intro
        // flag through Spotify's stale post-command status and relinked track
        // ids, and only finishes when playback moves away from the observed
        // intro track, so the intro always plays in full.
        // Fallback (e.g. page refreshed mid-intro, no anchor): direct id
        // comparison. The intro only counts as finished when the changed-to
        // track is NOT the intro itself, so the first report of the intro
        // track cannot end it.
        let isIntroSong: boolean;
        let introFinished = false;
        if (prev.isIntroSong && !prev.introPlayed && introAnchorRef.current) {
          const introResult = trackIntroPlayback(introAnchorRef.current, track?.trackId ?? null);
          introAnchorRef.current = introResult.tracking;
          isIntroSong = introResult.isIntroSong;
          introFinished = introResult.introFinished;
        } else {
          isIntroSong = !prev.introPlayed
            && introTrackIdRef.current != null
            && track?.trackId === introTrackIdRef.current;
          introFinished = prev.isIntroSong && trackChanged && !isIntroSong;
        }
        const introPlayed = prev.introPlayed || introFinished;
        // Clear the anchor only when an intro actually ends. Snapshots that run
        // BEFORE playIntroSong's own runtime commit (the command response is
        // queued first, with prev.isIntroSong still false) must not wipe the
        // freshly set anchor.
        if (introFinished || (prev.isIntroSong && !isIntroSong)) {
          introAnchorRef.current = null;
        }

        // --- Challenge song detection (uses resolved Set; falls back to text matching) ---
        // Intro takes precedence: when intro is playing, challenge is false.
        // Always try both detection methods: ID-based first, then text-based fallback.
        // This handles the case where the playlist loaded but a particular challenge
        // song wasn't matched by the fuzzy ID resolution.
        const detectChallengeType = (t: typeof track): 'sing-along' | 'dance-along' | null => {
          if (!t) return null;
          const idHit = challengeTrackIdsRef.current.has(t.trackId ?? "");
          const textHit = matchChallengeSong(t, game);
          if (idHit) return textHit ?? 'sing-along';
          return textHit;
        };
        const detectedType = isIntroSong
          ? null
          : trackChanged
            ? detectChallengeType(track)
            : (prev.challengeType ?? detectChallengeType(track));
        const isChallengeSong = detectedType !== null;
        const challengeType = detectedType;
        const challengeBonusPoints = isChallengeSong
          ? getChallengeBonusPoints(game)
          : DEFAULT_CHALLENGE_BONUS_POINTS;
        if (trackChanged && track) {
          const songs = game ? getChallengeSongs(game) : [];
          console.log("[music-bingo] challenge detection", {
            trackTitle: track.title,
            trackArtist: track.artist,
            trackId: track.trackId,
            gameNumber: prev.activeGameNumber,
            gameFound: !!game,
            challengeSongsCount: songs.length,
            challengeSongs: songs.map((s) => `${s.artist} — ${s.title}`),
            idSetSize: challengeTrackIdsRef.current.size,
            idHit: challengeTrackIdsRef.current.has(track.trackId ?? ""),
            textHit: matchChallengeSong(track, game),
            isIntroSong,
            detectedType,
            isChallengeSong,
          });
        }
        const baseCfg = isChallengeSong ? CHALLENGE_REVEAL_CONFIG : (prev.revealConfig ?? session.revealConfig);
        const extensionMs = trackChanged ? 0 : prev.extensionMs;
        const cfg = getRevealConfigWithExtension(baseCfg, extensionMs);
        // A song with a start time is counted from that point (the console
        // seeks there below). Not for the warm-up, free play or manual control.
        const configuredStartMs = track?.trackId
          ? songStartByTrackIdRef.current.get(track.trackId) ?? findSongStartMs(track, game?.songStarts)
          : 0;
        const songStartMs = nextSongStartMs({
          trackChanged,
          previousStartMs: prev.songStartMs,
          configuredStartMs,
          durationMs: track?.durationMs,
          isIntroSong,
          freePlay: prev.freePlay,
          canControlPlayback: Boolean(payload.canControlPlayback),
        });

        // When intro or free play is active, show all metadata immediately (no timed reveal).
        const computedRevealState = (isIntroSong || prev.freePlay)
          ? { showAlbum: true, showTitle: true, showArtist: true, shouldAdvance: false }
          : computeRevealState(songProgressMs(track?.progressMs ?? 0, songStartMs), cfg);
        const revealState = trackChanged
          ? computedRevealState
          : {
            showAlbum: prev.revealState.showAlbum || computedRevealState.showAlbum,
            showTitle: prev.revealState.showTitle || computedRevealState.showTitle,
            showArtist: prev.revealState.showArtist || computedRevealState.showArtist,
            shouldAdvance: computedRevealState.shouldAdvance,
          };
        const marker = updateAdvanceTrackMarker({
          trackId: track?.trackId ?? null,
          advanceTriggeredForTrackId: prev.advanceTriggeredForTrackId,
        });

        // Accumulate the now-playing song into the game's played list (oldest
        // first) so the Bingo Claim screen can list it. Only on a genuine track
        // change, only for tracks with a real id, and deduped so repeats/polls
        // never add the same song twice. Stored as a minimal {trackId,title,
        // artist} record to keep every runtime broadcast/write small. Reset
        // happens in startGame().
        const prevPlayed = prev.playedTracks ?? [];
        const isRecordingGameScreen =
          prev.mode === "running" &&
          (prev.screenId === "game1" || prev.screenId === "game2" || prev.screenId == null);
        const shouldRecordPlayedTrack =
          isRecordingGameScreen && !isIntroSong && !prev.isIntroSong && !prev.freePlay;
        const playedTracks =
          shouldRecordPlayedTrack && trackChanged && track?.trackId && !prevPlayed.some((t) => t.trackId === track.trackId)
            ? [...prevPlayed, { trackId: track.trackId, title: track.title, artist: track.artist }]
            : prevPlayed;

        return {
          ...prev,
          mode: opts?.mode ?? prev.mode,
          spotifyControlAvailable: Boolean(payload.canControlPlayback),
          currentTrack: track,
          playedTracks,
          revealState,
          revealConfig: prev.revealConfig ?? session.revealConfig,
          isChallengeSong,
          challengeType,
          challengeBonusPoints,
          isIntroSong,
          introPlayed,
          extensionMs,
          songStartMs,
          advanceTriggeredForTrackId: marker,
          warningMessage: warnings[0] ?? (payload.error?.message ?? null),
        };
      });
    },
    [commitRuntime, session]
  );

  useEffect(() => {
    if (!sessionId) {
      setError("Invalid session id.");
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const loaded = await getLiveSession(sessionId);
        if (cancelled) return;
        if (!loaded) {
          setError(
            "Live session not found. Open /host and create/import a session first."
          );
          return;
        }
        setSession(loaded);
        setError("");
        // The game as the server has it. A console never starts without it:
        // a few tries, then an error, and never a blank game in its place.
        let stored: { runtime: LiveRuntimeState | null; version: number } | null = null;
        for (let attempt = 0; attempt < RUNTIME_LOAD_ATTEMPTS && !stored; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => window.setTimeout(resolve, 1_500));
          if (cancelled) return;
          try {
            const runtimeRes = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/runtime`, {
              cache: "no-store",
            });
            assertSignedIn(runtimeRes);
            if (runtimeRes.ok) {
              const body = (await runtimeRes.json()) as { runtime?: LiveRuntimeState | null; version?: unknown };
              if (typeof body.version === "number") stored = { runtime: body.runtime ?? null, version: body.version };
            }
          } catch (err) {
            if (err instanceof SignInRequiredError) return;
          }
        }
        if (cancelled) return;
        if (!stored) {
          setError(RUNTIME_LOAD_ERROR);
          return;
        }
        versionRef.current = stored.version;
        const serverRuntime = stored.runtime;
        // A save this device queued earlier and never sent is dropped when
        // the server's game is newer: sending it on taking control would put
        // an old game over the live one.
        if (isQueuedRuntimeStale(readQueuedRuntime(sessionId), serverRuntime)) clearQueuedRuntime(sessionId);
        // Only a game the server has never saved may start from this device's own copy.
        const persistedRuntime = serverRuntime ? null : readRuntimeState(sessionId);
        const initial = withDefaultWelcomeSong({
          ...(serverRuntime ?? persistedRuntime ?? makeEmptyRuntimeState(sessionId)),
          revealConfig: loaded.revealConfig,
        });
        setRuntime(initial);
        runtimeRef.current = initial;
        // The server's own runtime is not saved straight back.
        if (serverRuntime) adoptedRuntimeRef.current = initial;
        setRuntimeReady(true);
      } catch (err: any) {
        if (!cancelled) setError(err?.message ?? "Failed to load session.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  const pollStatus = useCallback(async () => {
    if (!session) return;
    // The phone remote leaves Spotify to the laptop.
    if (remoteModeRef.current) return;
    // Circuit-breaker: don't keep hammering the token endpoint after a 401.
    if (spotifyDisconnectedRef.current) return;
    pollAbortRef.current?.abort();
    const controller = new AbortController();
    pollAbortRef.current = controller;
    try {
      const res = await fetch("/api/spotify/live/status", {
        cache: "no-store",
        signal: controller.signal,
      });
      // Became the remote while the request was out: its answer is not this phone's business.
      if (remoteModeRef.current) return;
      if (res.status === 401) {
        const bodyText = await res.text().catch(() => "");
        const msg = bodyText.trim() || "Spotify auth expired. Use the Reconnect button below.";
        if (remoteModeRef.current) return;
        spotifyDisconnectedRef.current = true;
        setSpotifyDisconnected(true);
        pollFailCountRef.current = 0;
        commitRuntime((prev) => ({
          ...prev,
          spotifyControlAvailable: false,
          warningMessage: msg,
        }));
        return;
      }
      if (!res.ok) {
        pollFailCountRef.current += 1;
        if (pollFailCountRef.current >= 3) {
          const msg = await res
            .text()
            .catch(() => "Failed to fetch live Spotify status.");
          setError(msg || "Failed to fetch live Spotify status.");
        }
        return;
      }
      pollFailCountRef.current = 0;
      const data = (await res.json()) as LiveStatusResponse;
      applyStatusSnapshot(data);
      if (data.playback?.isPlaying) setPlaybackWarning("");

      // --- Recover a stale "paused" mode from real playback ---
      // See shouldRecoverRunningMode: the engine below only runs in "running"
      // mode, and a runtime left on "paused" while Spotify actually plays used
      // to stop songs advancing for the rest of the game.
      const isPlayingNow = Boolean(data.playback?.isPlaying);
      pausedButPlayingPollsRef.current =
        runtimeRef.current.mode === "paused" && isPlayingNow
          ? pausedButPlayingPollsRef.current + 1
          : 0;
      if (
        shouldRecoverRunningMode({
          mode: runtimeRef.current.mode,
          screenId: normalizeScreenId(
            runtimeRef.current.screenId,
            deriveScreenId(runtimeRef.current)
          ),
          isPlaying: isPlayingNow,
          consecutivePlayingPolls: pausedButPlayingPollsRef.current,
        })
      ) {
        pausedButPlayingPollsRef.current = 0;
        commitRuntime((prev) => (prev.mode === "paused" ? { ...prev, mode: "running" } : prev));
        setNoticeVariant("warning");
        setNotice("Playback resumed outside the host controls, so auto-advance is back on.");
      }

      if (runtimeRef.current.mode !== "running") return;
      const track = normalizeTrackSnapshot(data.playback);
      const baseCfg = getRevealConfig(
        session,
        runtimeRef.current.activeGameNumber,
        track,
        runtimeRef.current.revealConfig ?? session.revealConfig
      );
      const extensionMs = runtimeRef.current.extensionMs;
      const cfg = getRevealConfigWithExtension(baseCfg, extensionMs);
      // Until the snapshot above has landed for this track, its start time is
      // not known here: wait for the next poll rather than advance early.
      if ((runtimeRef.current.currentTrack?.trackId ?? null) !== (track?.trackId ?? null)) return;
      const revealState = computeRevealState(
        songProgressMs(track?.progressMs ?? 0, runtimeRef.current.songStartMs),
        cfg
      );

      if (
        isController &&
        Boolean(data.canControlPlayback) &&
        !runtimeRef.current.freePlay &&
        !runtimeRef.current.isIntroSong &&
        !advanceInFlightRef.current &&
        shouldTriggerNextForTrack({
          trackId: track?.trackId ?? null,
          revealState,
          advanceTriggeredForTrackId: runtimeRef.current.advanceTriggeredForTrackId,
        })
      ) {
        const trackId = track?.trackId ?? null;
        // If this is the last track in the playlist, end the session instead of advancing.
        const tracks = playlistTracksRef.current;
        const isLastTrack =
          tracks.length > 0 &&
          trackId != null &&
          tracks[tracks.length - 1].trackId === trackId;
        if (isLastTrack) {
          commitRuntime((prev) => ({
            ...prev,
            mode: "ended",
            screenId: "winner-entry" as ScreenId,
            isIntroSong: false,
            isChallengeSong: false,
            challengeType: null,
            challengeBonusPoints: DEFAULT_CHALLENGE_BONUS_POINTS,
            advanceTriggeredForTrackId: null,
            extensionMs: 0,
            freePlay: false,
          }));
          await fetch("/api/spotify/live/command", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "pause", deviceId: runtimeRef.current.playbackDevice?.id }),
          }).catch(() => {});
          return;
        }
        // Send the skip first and only mark the track as advanced on success.
        // A failed skip leaves the marker clear, so the next 2-second poll
        // retries automatically instead of stalling on this song. The in-flight
        // ref stops overlapping skip commands from concurrent polls.
        advanceInFlightRef.current = true;
        try {
          const nextRes = await fetch("/api/spotify/live/command", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "next", deviceId: runtimeRef.current.playbackDevice?.id }),
          });
          if (nextRes.ok) {
            advanceFailCountRef.current = 0;
            if (trackId) {
              commitRuntime((prev) => ({
                ...prev,
                advanceTriggeredForTrackId: trackId,
              }));
            }
          } else {
            advanceFailCountRef.current += 1;
            if (advanceFailCountRef.current >= 3) {
              // The route answers with JSON for Spotify refusals and plain
              // text otherwise; show the message, never the raw body.
              const nextBody = await nextRes.text().catch(() => "");
              let nextError = nextBody.trim();
              try {
                const parsed = JSON.parse(nextBody) as LiveCommandResponse;
                if (typeof parsed?.error?.message === "string") nextError = parsed.error.message;
              } catch {}
              setError(
                `${nextError || "Failed to advance to next song."} Retrying automatically.`
              );
            }
          }
        } catch {
          advanceFailCountRef.current += 1;
        } finally {
          advanceInFlightRef.current = false;
        }
      }

      if (!data.canControlPlayback && !runtimeRef.current.warningMessage) {
        setNoticeVariant("warning");
        setNotice(
          "Manual host control mode active: control playback in Spotify app while this screen drives reveals."
        );
      }
      pollFailCountRef.current = 0;
    } catch (err: any) {
      if ((err as Error)?.name === "AbortError") return;
      pollFailCountRef.current += 1;
      // Only surface network errors after 3 consecutive failures to avoid transient noise
      if (pollFailCountRef.current >= 3) {
        setError(err?.message ?? "Failed to poll live status.");
      }
    }
  }, [applyStatusSnapshot, commitRuntime, isController, session]);

  useEffect(() => {
    if (!session) return;
    void pollStatus();
    const id = window.setInterval(() => void pollStatus(), 2_000);
    return () => {
      window.clearInterval(id);
      pollAbortRef.current?.abort();
    };
  }, [pollStatus, session]);

  // Browsers throttle timers in hidden tabs, which suspends the 2-second poll
  // that drives reveals and auto-skips. Poll immediately when the tab becomes
  // visible again so the game catches up at once, and warn the host if the
  // engine was suspended mid-game.
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hiddenAtMsRef.current = Date.now();
        return;
      }
      const hiddenForMs = hiddenAtMsRef.current ? Date.now() - hiddenAtMsRef.current : 0;
      hiddenAtMsRef.current = null;
      void pollStatus();
      if (hiddenForMs > 10_000 && runtimeRef.current.mode === "running") {
        setNoticeVariant("warning");
        setNotice(
          "Reveals and auto-skips pause while this tab is in the background. Keep the host screen visible during games."
        );
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [pollStatus]);

  // Spotify is connected again: reset the circuit-breaker, clear its warning,
  // say so, and resume polling.
  const markSpotifyConnected = useCallback(() => {
    spotifyDisconnectedRef.current = false;
    setSpotifyDisconnected(false);
    commitRuntime((prev) => ({ ...prev, warningMessage: null }));
    setNoticeVariant("success");
    setNotice("Spotify connected.");
    void pollStatus();
  }, [commitRuntime, pollStatus]);

  // On iPhone the sign-in tab may lose its link to this one, so this tab never
  // hears that sign-in finished. When it is seen again while marked
  // disconnected, ask the server once; if Spotify answers, recover by itself.
  // A 401 leaves the disconnected state exactly as it was.
  useEffect(() => {
    let checking = false;
    const recheck = () => {
      if (!spotifyDisconnectedRef.current || checking) return;
      if (document.visibilityState === "hidden") return;
      checking = true;
      fetch("/api/spotify/live/status", { cache: "no-store" })
        .then((res) => {
          if (res.ok && spotifyDisconnectedRef.current) markSpotifyConnected();
        })
        .catch(() => {})
        .finally(() => {
          checking = false;
        });
    };
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("focus", recheck);
    return () => {
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("focus", recheck);
    };
  }, [markSpotifyConnected]);

  const sendCommand = useCallback(
    async (
      action: "play_game" | "play_track" | "pause" | "resume" | "next" | "previous" | "seek" | "play_break" | "resume_from_track",
      payload?: Record<string, unknown>,
      opts?: { modeOnSuccess?: LiveRuntimeState["mode"] }
    ): Promise<boolean> => {
      setCommandBusy(true);
      setError("");
      setPlaybackWarning("");
      try {
        const res = await fetch("/api/spotify/live/command", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, ...(payload ?? {}), deviceId: runtimeRef.current.playbackDevice?.id }),
        });
        if (res.status === 401) {
          const bodyText = await res.text().catch(() => "");
          const msg = bodyText.trim() || "Spotify auth expired. Use the Reconnect button below.";
          spotifyDisconnectedRef.current = true;
          setSpotifyDisconnected(true);
          commitRuntime((prev) => ({
            ...prev,
            spotifyControlAvailable: false,
            warningMessage: msg,
          }));
          return false;
        }
        const data = (await res.json().catch(() => null)) as LiveCommandResponse | null;
        if (!res.ok || !data) {
          const msg =
            typeof data?.error?.message === "string"
              ? data.error.message
              : "Live command failed.";
          setError(msg);
          if (data) applyStatusSnapshot(data);
          return false;
        }
        applyStatusSnapshot(data, { mode: opts?.modeOnSuccess });
        if (typeof data.hostWarning === "string" && data.hostWarning) {
          setPlaybackWarning(data.hostWarning);
        }
        return data.ok !== false;
      } catch (err: any) {
        setError(err?.message ?? "Live command failed.");
        return false;
      } finally {
        setCommandBusy(false);
      }
    },
    [applyStatusSnapshot, commitRuntime]
  );

  // A song with a start time ("@0:40" in the song list): once Spotify reports
  // it, jump there, once per track. If the jump is refused, count the song
  // from the top again so the reveals still run on time.
  useEffect(() => {
    const track = runtime.currentTrack;
    const songStartMs = runtime.songStartMs ?? 0;
    // Another song since the last jump (the break playlist, say), in any
    // mode: this one may jump again when it comes back.
    if (track?.trackId && songStartSeekedTrackRef.current !== null && songStartSeekedTrackRef.current !== track.trackId) {
      songStartSeekedTrackRef.current = null;
    }
    if (!isController || !track?.trackId || runtime.mode !== "running") return;
    if (songStartSeekedTrackRef.current === track.trackId) {
      // Spotify took the jump but stayed near the top: count from the top.
      if (songStartSeekIgnored({
        songStartMs,
        progressMs: track.progressMs,
        msSinceSeek: Date.now() - songStartSeekedAtRef.current,
      })) {
        const ignoredTrackId = track.trackId;
        commitRuntime((prev) =>
          prev.currentTrack?.trackId === ignoredTrackId ? { ...prev, songStartMs: 0 } : prev
        );
      }
      return;
    }
    const seekTo = songStartSeekMs({ songStartMs, progressMs: track.progressMs });
    if (seekTo === null) {
      if (songStartMs > 0) songStartSeekedTrackRef.current = track.trackId;
      return;
    }
    songStartSeekedTrackRef.current = track.trackId;
    songStartSeekedAtRef.current = Date.now();
    const trackId = track.trackId;
    void sendCommand("seek", { positionMs: seekTo }).then((ok) => {
      if (ok) return;
      commitRuntime((prev) =>
        prev.currentTrack?.trackId === trackId ? { ...prev, songStartMs: 0 } : prev
      );
    });
  }, [commitRuntime, isController, runtime.currentTrack, runtime.mode, runtime.songStartMs, sendCommand]);

  // Pre-show music: the host's Pre-Show Music button on the Welcome screen
  // plays the break playlist on shuffle as background music while guests
  // arrive. It never starts by itself (owner's call, 16 October 2026); Play
  // Welcome Intro replaces it with the welcome song.
  const startPreShowMusic = useCallback(async (): Promise<void> => {
    const playlistId = sessionBreakPlaylist(session);
    if (!playlistId || spotifyDisconnectedRef.current) return;
    const ok = await sendCommand("play_break", { playlistId }, { modeOnSuccess: "idle" });
    if (ok) {
      setNoticeVariant("success");
      setNotice("Pre-show music: the break playlist is playing on shuffle until you press Play Welcome Intro.");
    }
  }, [sendCommand, session]);

  async function startGame(gameNumber: 1 | 2) {
    if (!session || !isController) return;
    const game = session.games.find((item) => item.gameNumber === gameNumber);
    if (!game) {
      setError(`Game ${gameNumber} playlist not found in this session.`);
      return;
    }
    setNotice("");
    introAnchorRef.current = null;
    const ok = await sendCommand(
      "play_game",
      { playlistId: game.playlistId },
      { modeOnSuccess: "running" }
    );
    if (ok) {
      commitRuntime((prev) => {
        const startedTrack =
          prev.currentTrack && prev.activeGameNumber === gameNumber && !prev.isIntroSong
            ? prev.currentTrack
            : null;
        return {
          ...prev,
          mode: "running",
          activeGameNumber: gameNumber,
          screenId: (gameNumber === 1 ? "game1" : "game2") as ScreenId,
          currentTrack: startedTrack,
          advanceTriggeredForTrackId: null,
          // Fresh game → start a new played-songs list for the Bingo Claim screen.
          playedTracks: startedTrack?.trackId
            ? [{ trackId: startedTrack.trackId, title: startedTrack.title, artist: startedTrack.artist }]
            : [],
          isChallengeSong: false,
          challengeType: null,
          challengeBonusPoints: DEFAULT_CHALLENGE_BONUS_POINTS,
          isIntroSong: false,
          introPlayed: false,
          freePlay: false,
          extensionMs: 0,
        };
      });
      setNoticeVariant("success");
      setNotice(`Started Game ${gameNumber}: ${game.theme}`);
    } else {
      commitRuntime((prev) => ({
        ...prev,
        mode: "running",
        activeGameNumber: gameNumber,
        spotifyControlAvailable: false,
        currentTrack: null,
        // Fresh game → start a new played-songs list for the Bingo Claim screen.
        playedTracks: [],
        isChallengeSong: false,
        challengeType: null,
        challengeBonusPoints: DEFAULT_CHALLENGE_BONUS_POINTS,
        freePlay: false,
        extensionMs: 0,
        warningMessage: prev.warningMessage || "Manual host control mode active.",
      }));
      setNoticeVariant("warning");
      setNotice(
        "Spotify control unavailable. Continue in manual host control mode."
      );
    }
  }

  async function playIntroSong(gameNumber: 1 | 2) {
    if (!session || !isController) return;
    const game = session.games.find((item) => item.gameNumber === gameNumber);
    if (!game) return;
    const intros = getIntroSongs(game);
    if (intros.length === 0 || !intros[0].trackId) {
      setError(`No intro song configured for Game ${gameNumber}.`);
      return;
    }
    setNotice("");
    const ok = await sendCommand("play_track", { trackId: intros[0].trackId });
    if (ok) {
      // Track the intro from command time: status may still report the
      // pre-intro track for a tick or two, or report a relinked track id.
      introAnchorRef.current = makeIntroTracking({
        expectedTrackId: intros[0].trackId,
        currentTrackId: runtimeRef.current.currentTrack?.trackId ?? null,
      });
      commitRuntime((prev) => {
        const introTrack = prev.currentTrack?.trackId === intros[0].trackId ? prev.currentTrack : null;
        return {
          ...prev,
          mode: "running",
          activeGameNumber: gameNumber,
          screenId: (gameNumber === 1 ? "dance" : "sing") as ScreenId,
          currentTrack: introTrack,
          playedTracks:
            prev.screenId === "game1" || prev.screenId === "game2" || prev.screenId === "claim"
              ? (prev.playedTracks ?? [])
              : [],
          isIntroSong: true,
          introPlayed: false,
          isChallengeSong: false,
          challengeType: null,
          challengeBonusPoints: DEFAULT_CHALLENGE_BONUS_POINTS,
          advanceTriggeredForTrackId: null,
          extensionMs: 0,
          freePlay: false,
        };
      });
      const label = intros[0].type === "dance-along" ? "Dance Along" : "Sing Along";
      setNoticeVariant("success");
      setNotice(`Playing ${label}: ${intros[0].artist} — ${intros[0].title}`);
    }
  }

  function openBreakScreen() {
    // The song a break interrupts restarts from the top on resume, so it must
    // jump to its start time again, even if no other track played meanwhile.
    songStartSeekedTrackRef.current = null;
    // Only remember a resume point when the break interrupts an actual game
    // song (running, or paused mid-game). Breaks taken between games (or during
    // an intro, which is not part of the game playlist) have nothing to resume.
    const interruptedGame =
      (runtimeRef.current.mode === "running" || runtimeRef.current.mode === "paused") &&
      !runtimeRef.current.isIntroSong &&
      runtimeRef.current.activeGameNumber != null;
    const trackId = interruptedGame ? runtimeRef.current.currentTrack?.trackId ?? null : null;
    const gamePlaylistId = interruptedGame
      ? session?.games.find((g) => g.gameNumber === runtimeRef.current.activeGameNumber)?.playlistId ?? null
      : null;
    const spotifyAvailable = runtimeRef.current.spotifyControlAvailable;

    commitRuntime((prev) => ({
      ...prev,
      mode: "break",
      screenId: "break" as ScreenId,
      preBreakTrackId: trackId,
      preBreakPlaylistId: gamePlaylistId,
      breakStartedAtMs: Date.now(),
    }));

    if (spotifyAvailable) {
      if (sessionBreakPlaylist(session)) {
        void sendCommand("play_break", { playlistId: sessionBreakPlaylist(session) });
      } else {
        // No break playlist configured — pause Spotify so the game doesn't
        // keep advancing silently while the display shows the break screen.
        void sendCommand("pause");
      }
    }
  }

  function playBreakPlaylistAsBackground(modeOnSuccess: LiveRuntimeState["mode"]): void {
    if (!runtimeRef.current.spotifyControlAvailable) return;
    if (sessionBreakPlaylist(session)) {
      void sendCommand("play_break", { playlistId: sessionBreakPlaylist(session) }, { modeOnSuccess });
    } else {
      void sendCommand("pause", undefined, { modeOnSuccess });
    }
  }

  function showClosingScreen(screenId: Extract<ScreenId, "winner-entry" | "winners" | "thanks">): void {
    const alreadyPlayingClosingMusic =
      runtimeRef.current.mode === "ended" &&
      (
        runtimeRef.current.screenId === "winner-entry" ||
        runtimeRef.current.screenId === "winners" ||
        runtimeRef.current.screenId === "thanks"
      );

    commitRuntime((prev) => ({
      ...prev,
      mode: "ended",
      screenId,
      isIntroSong: false,
      isChallengeSong: false,
      challengeType: null,
      challengeBonusPoints: DEFAULT_CHALLENGE_BONUS_POINTS,
      winnersRevealCount: screenId === "winner-entry" || screenId === "winners" ? 0 : prev.winnersRevealCount,
      advanceTriggeredForTrackId: null,
      extensionMs: 0,
      freePlay: false,
    }));

    if (!alreadyPlayingClosingMusic) {
      playBreakPlaylistAsBackground("ended");
    }
  }

  function leaveBreakToScreen(screenId: ScreenId) {
    commitRuntime((prev) => ({
      ...prev,
      mode: "idle",
      screenId,
      preBreakTrackId: null,
      preBreakPlaylistId: null,
      breakStartedAtMs: null,
      isIntroSong: false,
      isChallengeSong: false,
      challengeType: null,
      challengeBonusPoints: DEFAULT_CHALLENGE_BONUS_POINTS,
      advanceTriggeredForTrackId: null,
      extensionMs: 0,
    }));

    // Half-time standings is still part of the interval beat, so the break
    // playlist plays on underneath the reveal. Everything else ends the break,
    // and gotoScreen stops the music when the show leaves standings.
    if (screenId !== "standings" && runtimeRef.current.spotifyControlAvailable) {
      void sendCommand("pause", undefined, { modeOnSuccess: "idle" });
    }
  }

  function resumeFromBreak() {
    const currentId = normalizeScreenId(runtimeRef.current.screenId, deriveScreenId(runtimeRef.current));
    // Off the show (an overlay or system screen), carry on from the interval.
    const fromId = SHOW_STEPS.some((s) => s.id === currentId) ? currentId : "break";
    leaveBreakToScreen(adjacentShowStep(SHOW_SCREENS, fromId, 1));
  }

  /** The game a mid-game break interrupted, or null when there is nothing to resume. */
  function breakResumeGameNumber(): 1 | 2 | null {
    // Reads render state (not runtimeRef) so the button appears/disappears in
    // the same render as the break state change.
    const playlistId = runtime.preBreakPlaylistId;
    const trackId = runtime.preBreakTrackId;
    if (!playlistId || !trackId) return null;
    return session?.games.find((g) => g.playlistId === playlistId)?.gameNumber ?? null;
  }

  /** Resume the interrupted game from the song it was on (restarts that song). */
  async function resumeGameFromBreak() {
    const playlistId = runtimeRef.current.preBreakPlaylistId;
    const trackId = runtimeRef.current.preBreakTrackId;
    const game = session?.games.find((g) => g.playlistId === playlistId);
    if (!session || !game || !playlistId || !trackId) return;

    const backToGame = (prev: LiveRuntimeState): LiveRuntimeState => ({
      ...prev,
      mode: "running",
      activeGameNumber: game.gameNumber,
      screenId: (game.gameNumber === 1 ? "game1" : "game2") as ScreenId,
      preBreakTrackId: null,
      preBreakPlaylistId: null,
      breakStartedAtMs: null,
      advanceTriggeredForTrackId: null,
      isIntroSong: false,
      extensionMs: 0,
      freePlay: false,
    });

    const ok = await sendCommand(
      "resume_from_track",
      { playlistId, trackId },
      { modeOnSuccess: "running" }
    );
    if (ok) {
      commitRuntime(backToGame);
      setNoticeVariant("success");
      setNotice(`Resumed Game ${game.gameNumber} from where it left off.`);
    } else {
      // Spotify unavailable: return the TV to the game screen anyway and let
      // the host drive playback by hand (manual host control mode).
      commitRuntime((prev) => ({
        ...backToGame(prev),
        spotifyControlAvailable: false,
        warningMessage: prev.warningMessage || "Manual host control mode active.",
      }));
      setNoticeVariant("warning");
      setNotice("Spotify control unavailable. Restart the game playlist in the Spotify app.");
    }
  }

  function openClaimScreen() {
    commitRuntime((prev) => ({
      ...prev,
      mode: "paused",
      screenId: "claim" as ScreenId,
    }));

    if (runtimeRef.current.spotifyControlAvailable) {
      void sendCommand("pause", undefined, { modeOnSuccess: "paused" });
    }
  }

  function returnFromClaimScreen() {
    const gameNumber = runtimeRef.current.activeGameNumber;
    if (!gameNumber) return;
    const screenId = (gameNumber === 2 ? "game2" : "game1") as ScreenId;

    commitRuntime((prev) => ({
      ...prev,
      mode: "running",
      screenId,
    }));

    if (runtimeRef.current.spotifyControlAvailable) {
      void sendCommand("resume", undefined, { modeOnSuccess: "running" });
    }
  }

  function restartSong() {
    const current = runtimeRef.current;
    const screenId = normalizeScreenId(current.screenId, deriveScreenId(current));
    const trackId = current.currentTrack?.trackId ?? null;
    const gamePlaylistId = current.activeGameNumber
      ? session?.games.find((g) => g.gameNumber === current.activeGameNumber)?.playlistId ?? null
      : null;
    // The welcome and intro songs play on their own, not from a game
    // playlist, so restart them as single tracks. Restarting them inside the
    // game playlist asks Spotify for a song that playlist may not hold, which
    // it refuses ("Restriction violated").
    if (screenId === "welcome" && !current.isIntroSong) {
      void playWelcomeSong();
      return;
    }
    commitRuntime((prev) => ({
      ...prev,
      extensionMs: 0,
      revealState: { showAlbum: false, showTitle: false, showArtist: false, shouldAdvance: false },
      advanceTriggeredForTrackId: null,
    }));
    // A restarted song with a start time jumps to it again.
    songStartSeekedTrackRef.current = null;
    if (current.isIntroSong && trackId) {
      void sendCommand("play_track", { trackId });
      return;
    }
    // Off the game screens (break, standings and so on) the song belongs to
    // whatever Spotify is playing, so restart it where it is, without
    // switching the show into running mode.
    const onGameScreen = screenId === "game1" || screenId === "game2" || screenId === "claim";
    if (!onGameScreen && trackId) {
      void sendCommand("seek", { positionMs: 0 });
      return;
    }
    void sendCommand(
      "resume_from_track",
      {
        ...(trackId ? { trackId } : {}),
        ...(gamePlaylistId ? { playlistId: gamePlaylistId } : {}),
      },
      { modeOnSuccess: "running" }
    );
  }

  async function saveSongTiming(inputs = {
    albumSeconds: albumRevealSecondsInput,
    titleSeconds: titleRevealSecondsInput,
    artistSeconds: artistRevealSecondsInput,
    songPlaySeconds: songPlaySecondsInput,
  }) {
    if (!session || !isController) return;
    const revealConfig = parseRevealConfigInputs(inputs);
    if (!revealConfig) {
      setError(
        `Timing must be ordered as album, title, artist, next song, with song play time between ${Math.floor(MIN_SONG_PLAY_MS / 1000)} and ${Math.floor(MAX_SONG_PLAY_MS / 1000)} seconds.`
      );
      return;
    }
    const updatedSession: LiveSessionV1 = {
      ...session,
      revealConfig,
    };
    setTimingSaving(true);
    setError("");
    try {
      await upsertLiveSession(updatedSession);
      setSession(updatedSession);
      commitRuntime((prev) => ({
        ...prev,
        revealConfig,
      }));
      setNoticeVariant("success");
      setNotice(`Song play time updated to ${formatTimingMs(revealConfig.nextMs)}.`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to update song timing.");
    } finally {
      setTimingSaving(false);
    }
  }

  async function reconnectSpotify() {
    setError("");
    try {
      const popup = window.open("/api/spotify/authorize", "spotify_auth", "popup,width=520,height=720");
      if (!popup) {
        // Popup blocked (common on iPhone): sign in on this page and come back.
        window.location.assign(spotifyAuthorizeUrl(window.location));
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          window.removeEventListener("message", onMessage);
          window.clearInterval(timer);
        };
        const onMessage = (event: MessageEvent) => {
          if (event.origin !== window.location.origin) return;
          const data = event.data as { type?: string; ok?: boolean; error?: string } | null;
          if (!data || data.type !== "spotify-auth") return;
          cleanup();
          if (data.ok) resolve();
          else reject(new Error(data.error || "Spotify auth failed."));
        };
        const timer = window.setInterval(() => {
          if (popup.closed) { cleanup(); reject(new Error("Spotify auth window was closed.")); }
        }, 500);
        window.addEventListener("message", onMessage);
      });
      // Success — reset circuit-breaker and resume polling.
      markSpotifyConnected();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to reconnect Spotify.");
    }
  }

  // Back from a full-page Spotify sign-in (?spotify=connected|error).
  useEffect(() => {
    const outcome = takeSpotifyOutcome();
    if (!outcome) return;
    if (outcome === "error") {
      setError("Spotify sign-in did not finish. Try Connect Spotify again.");
      return;
    }
    markSpotifyConnected();
    // Runs once on arrival; the handlers it calls are stable enough for that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- Screen navigation (Change 2) ----
  // The navigable show: excludes system (sys-*) and on-demand overlay screens
  // (e.g. Bingo Claim), so Prev/Next and the run-of-show list skip over them.
  // A game with no warm-up song has no warm-up step: the TV never shows an
  // empty dance-along or sing-along screen (Peter, 13 November 2026).
  const SHOW_SCREENS = showStepsFor((n) =>
    hasPlayableWarmup(session?.games.find((g) => g.gameNumber === n))
  );

  function hasAwardedTeams(): boolean {
    return runtimeRef.current.teamScores.some((team) => team.name.trim());
  }

  function requireScoredTeamsBeforeThanks(): boolean {
    if (hasAwardedTeams()) return true;
    setNoticeVariant("warning");
    setNotice("Add teams and scores in Award Points before moving to the thank you screen.");
    return false;
  }

  function requireScoredTeamsBeforeWinners(): boolean {
    if (hasAwardedTeams()) return true;
    setNoticeVariant("warning");
    setNotice("Add teams and scores in Award Points before revealing the winners screen.");
    return false;
  }

  function gotoScreen(id: ScreenId): void {
    const currentId = normalizeScreenId(runtimeRef.current.screenId, deriveScreenId(runtimeRef.current));
    if (currentId !== "winners" && id === "winners" && !requireScoredTeamsBeforeWinners()) {
      return;
    }
    if (currentId === "winners" && id === "thanks" && !requireScoredTeamsBeforeThanks()) {
      return;
    }
    // Every path to the break screen — Prev/Next, the run-of-show list, or the
    // dedicated button — must also enter break mode and start the break playlist
    // (when one is configured and Spotify is controllable). openBreakScreen owns
    // that; route break here so no path leaves the game silently advancing.
    if (id === "break") {
      openBreakScreen();
      return;
    }
    if (id === "winner-entry" || id === "winners" || id === "thanks") {
      showClosingScreen(id);
      return;
    }
    if (runtimeRef.current.mode === "break") {
      leaveBreakToScreen(id);
      return;
    }
    // Standings runs with the break playlist still going (see leaveBreakToScreen),
    // so stop it on the way out. The screens that want their own music route
    // above this and start it themselves.
    if (currentId === "standings" && runtimeRef.current.spotifyControlAvailable) {
      void sendCommand("pause", undefined, { modeOnSuccess: "idle" });
    }
    commitRuntime((prev) => ({ ...prev, screenId: id }));
  }

  function stepScreen(delta: 1 | -1): void {
    const currentId = normalizeScreenId(runtime.screenId, deriveScreenId(runtime));
    if (currentId === "winners") {
      const visibleCount = getWinnersRevealCount(runtimeRef.current);
      const revealTotal = getWinnersRevealTotal(runtimeRef.current);
      if (delta === 1 && visibleCount < revealTotal) {
        commitRuntime((prev) => ({
          ...prev,
          winnersRevealCount: Math.min(getWinnersRevealTotal(prev), getWinnersRevealCount(prev) + 1),
        }));
        return;
      }
      if (delta === -1 && visibleCount > 0) {
        commitRuntime((prev) => ({
          ...prev,
          winnersRevealCount: Math.max(0, getWinnersRevealCount(prev) - 1),
        }));
        return;
      }
    }
    gotoScreen(adjacentShowStep(SHOW_SCREENS, currentId, delta));
  }

  if (error && !session) {
    return (
      <div className="host-root">
        <div className="host-bar">
          <div className="brandlock">
            <AnchorLogo height={40} priority />
            <div className="host-title">
              Music Bingo
              <small>Host controller</small>
            </div>
          </div>
        </div>
        <main className="mx-auto max-w-2xl px-4 py-8">
          <Card className="flex flex-col gap-4 p-5">
            <Banner tone="danger">{error}</Banner>
            <Link href="/host" className={buttonClass({ variant: "outline", size: "sm", className: "self-start" })}>
              Back to the games list
            </Link>
          </Card>
        </main>
      </div>
    );
  }

  const activeGame = runtime.activeGameNumber
    ? session?.games.find((g) => g.gameNumber === runtime.activeGameNumber) ?? null
    : null;

  // ---- Derived values ----
  const localChallengeType = matchChallengeSong(runtime.currentTrack, activeGame);
  const isChallenge = runtime.isChallengeSong || localChallengeType !== null;
  const normalRevealConfig = runtime.revealConfig ?? session?.revealConfig ?? DEFAULT_REVEAL_CONFIG;
  // ---- After Hours console derived values ----
  const effectiveBrand = brand ?? DEFAULT_BRAND_CONFIG;
  const currentScreenId = normalizeScreenId(runtime.screenId, deriveScreenId(runtime));

  // Why songs are not auto-advancing right now, shown on the Now Playing panel
  // so a stalled game engine is never a silent surprise mid-show.
  const autoAdvanceOff =
    currentScreenId !== "game1" && currentScreenId !== "game2"
      ? null
      : !isController
        ? remoteMode
          ? "Auto-advance runs on the laptop"
          : "Auto-advance off: another tab has control"
        : runtime.mode !== "running"
          ? "Auto-advance off: paused"
          : !runtime.spotifyControlAvailable
            ? "Auto-advance off: no Spotify control"
            : null;

  // EditContext value — Change 3
  const editValue: EditContextValue = {
    editing,
    get: (key: string, fallback?: string): string =>
      getContent(key as ContentKey, { runtime, session, brand: effectiveBrand }) || (fallback ?? ""),
    set: (key: string, value: string): void => {
      // Write into runtime.content so the TV sees it immediately, and persist via upsertLiveSession.
      commitRuntime((prev) => ({
        ...prev,
        content: { ...(prev.content ?? {}), [key as ContentKey]: value },
      }));
      // Persist onto the session record (functional updater reads the latest
      // session, avoiding a stale closure if a poll/timing-save mutated it).
      setSession((prevSession) => {
        if (!prevSession) return prevSession;
        const updatedSession = {
          ...prevSession,
          content: { ...(prevSession.content ?? {}), [key as ContentKey]: value },
        };
        void upsertLiveSession(updatedSession).catch(() => {});
        return updatedSession;
      });
    },
  };

  // ---- Welcome Song handlers ----
  // Resolve a pasted Spotify track link, push the song text to the TV (introTitle/
  // introArtist content keys) and store the resolved track on the runtime so the
  // Play button always has the URI and the choice survives a refresh.
  const setWelcomeSongFromLink = async (url: string): Promise<void> => {
    setWelcomeSongBusy(true);
    setWelcomeSongError(null);
    try {
      const res = await fetch("/api/spotify/resolve-track", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = (await res.json().catch(() => null)) as
        | { trackId: string; uri: string; title: string; artist: string; error?: string }
        | null;
      if (!res.ok || !data || data.error) {
        setWelcomeSongError(data?.error ?? "Could not resolve that Spotify track.");
        return;
      }
      // Update the live on-screen display (Welcome screen reads these keys).
      editValue.set("introTitle", data.title);
      editValue.set("introArtist", data.artist);
      // Back the Play button with the resolved track.
      commitRuntime((prev) => ({
        ...prev,
        welcomeSong: {
          trackId: data.trackId,
          uri: data.uri,
          title: data.title,
          artist: data.artist,
        },
      }));
    } catch (err) {
      setWelcomeSongError(err instanceof Error ? err.message : "Could not resolve that Spotify track.");
    } finally {
      setWelcomeSongBusy(false);
    }
  };

  const playWelcomeSong = async (): Promise<void> => {
    const song = runtimeRef.current.welcomeSong ?? DEFAULT_WELCOME_SONG;
    const ok = await sendCommand("play_track", { trackId: song.trackId }, { modeOnSuccess: "idle" });
    if (!ok) return;
    commitRuntime((prev) => ({
      ...prev,
      mode: "idle",
      activeGameNumber: null,
      screenId: "welcome" as ScreenId,
      welcomeSong: song,
      isIntroSong: false,
      introPlayed: false,
      isChallengeSong: false,
      challengeType: null,
      challengeBonusPoints: DEFAULT_CHALLENGE_BONUS_POINTS,
      advanceTriggeredForTrackId: null,
      extensionMs: 0,
      freePlay: false,
    }));
  };

  const pauseWelcomeSong = async (): Promise<void> => {
    await sendCommand("pause");
  };

  // Disable Play only when Spotify is disconnected. With no active device the
  // command route sends the song to the one Spotify app that is open, or says
  // which app to press play in, so the button must stay usable to do that.
  const welcomeSongPlayDisabled = spotifyDisconnected;

  // Prefer the resolved track's labels; fall back to the live content keys.
  const welcomeSong = runtime.welcomeSong ?? DEFAULT_WELCOME_SONG;
  const welcomeSongTitle = welcomeSong.title || editValue.get("introTitle", "");
  const welcomeSongArtist = welcomeSong.artist || editValue.get("introArtist", "");
  const isWelcomeScreen = currentScreenId === "welcome";
  const isWelcomeSongCurrent = runtime.currentTrack?.trackId === welcomeSong.trackId;
  const isWelcomeSongPlaying = Boolean(isWelcomeSongCurrent && runtime.currentTrack?.isPlaying);
  const panelTrack = isWelcomeScreen && !isWelcomeSongCurrent
    ? {
      title: welcomeSongTitle || DEFAULT_WELCOME_SONG.title,
      artist: welcomeSongArtist || DEFAULT_WELCOME_SONG.artist,
      albumImageUrl: null,
    }
    : {
      title: runtime.currentTrack?.title ?? "—",
      artist: runtime.currentTrack?.artist ?? "",
      albumImageUrl: runtime.currentTrack?.albumImageUrl ?? null,
    };
  const panelPlaying = isWelcomeScreen
    ? isWelcomeSongPlaying
    : (runtime.currentTrack?.isPlaying ?? false);

  // Base reveal config in SECONDS for NowPlayingPanel. The panel applies the
  // +30s extension itself (via `extendedMs`), so pass the UN-extended config
  // here — otherwise the host readout would double-count the extension.
  const baseCfgForPanel = isChallenge ? CHALLENGE_REVEAL_CONFIG : normalRevealConfig;
  const timingForPanel = {
    song: Math.round(baseCfgForPanel.nextMs / 1000),
    album: Math.round(baseCfgForPanel.albumMs / 1000),
    title: Math.round(baseCfgForPanel.titleMs / 1000),
    artist: Math.round(baseCfgForPanel.artistMs / 1000),
  };

  // Current step is a play screen
  const currentStep = SHOW_SCREENS.find((s) => s.id === currentScreenId);
  const isOnPlayScreen = currentStep?.play === true;
  const hasScoreTeams = runtime.teamScores.some((team) => team.name.trim());
  const isAtLastScreen = SHOW_SCREENS.findIndex((s) => s.id === currentScreenId) === SHOW_SCREENS.length - 1;
  const nextScreenBlocked =
    (currentScreenId === "winner-entry" || currentScreenId === "winners") && !hasScoreTeams;
  const nextScreenBlockedTitle = currentScreenId === "winner-entry"
    ? "Add at least one team in Award Points before revealing the winners screen."
    : "Add at least one team in Award Points before continuing.";
  const winnersRevealTotal = currentScreenId === "winners" ? getWinnersRevealTotal(runtime) : 0;
  const winnersVisibleCount = currentScreenId === "winners" ? getWinnersRevealCount(runtime) : 0;
  const nextWinnerRank = winnersRevealTotal > winnersVisibleCount
    ? winnersRevealTotal - winnersVisibleCount
    : null;
  const claimAvailable =
    runtime.mode === "running" &&
    runtime.activeGameNumber != null &&
    isOnPlayScreen &&
    !runtime.isIntroSong;

  const wrongSpeaker = speakerMismatch(runtime.playbackDevice, activeSpotifyDevice);

  // Game 1 / Game 2 theme for PlaylistPanel
  const gameThemeKey = (runtime.activeGameNumber === 2 ? "g2theme" : "g1theme") as ContentKey;
  const gameThemeLabel = getContent(gameThemeKey, { runtime, session, brand: effectiveBrand });


  // ---- The phone remote: one dispatcher for every show button ----
  // The console in control runs the handler; a remote queues it for the
  // console in control (which runs the very same handler); anything else
  // does nothing, as a read-only console always has.
  const runTransport = (action: "previous" | "pause" | "resume" | "next"): void => {
    if (action === "pause" || action === "resume") {
      void sendCommand(action, undefined, {
        modeOnSuccess: action === "pause" ? "paused" : "running",
      });
    } else if (action === "next" || action === "previous") {
      // Skipping by hand on a bingo screen means the game is live,
      // so clear any stale "paused" at the same time. Without this
      // a host who paused, then kept the show moving with Next,
      // never got the auto-advance engine back.
      const onGameScreen = currentScreenId === "game1" || currentScreenId === "game2";
      void sendCommand(action, undefined, onGameScreen ? { modeOnSuccess: "running" } : undefined);
    }
  };
  const skipThirtySeconds = async (): Promise<void> => {
    const progressMs = runtime.currentTrack?.progressMs ?? 0;
    const durationMs = runtime.currentTrack?.durationMs ?? 0;
    const requestedPos = progressMs + 30_000;
    const maxSeekPos = durationMs > 1_000 ? Math.max(0, durationMs - 1_000) : requestedPos;
    const newPos = Math.max(progressMs, Math.min(requestedPos, maxSeekPos));
    const skippedMs = Math.max(0, newPos - progressMs);
    if (skippedMs === 0) return;
    commitRuntime((prev) => ({
      ...prev,
      extensionMs: Math.min(prev.extensionMs + skippedMs, MAX_SONG_EXTENSION_MS),
      advanceTriggeredForTrackId: null,
    }));
    // Awaited by the remote queue, so a second queued skip reads the new position.
    await sendCommand("seek", { positionMs: newPos });
  };
  const resetToLobby = (): boolean => {
    commitRuntime((prev) => ({
      ...prev,
      mode: "idle",
      screenId: "welcome" as ScreenId,
      activeGameNumber: null,
      currentTrack: null,
      playedTracks: [],
      revealState: { showAlbum: false, showTitle: false, showArtist: false, shouldAdvance: false },
      advanceTriggeredForTrackId: null,
      isChallengeSong: false,
      challengeType: null,
      challengeBonusPoints: DEFAULT_CHALLENGE_BONUS_POINTS,
      teamScores: [],
      scoreToast: null,
      winnersRevealCount: 0,
      isIntroSong: false,
      introPlayed: false,
      extensionMs: 0,
      freePlay: false,
    }));
    return true;
  };
  const remoteHandlers: Record<Exclude<RemoteAction, "handover">, (args: RemoteArgs) => unknown> = {
    step_screen: (a) => stepScreen(a.delta === -1 ? -1 : 1),
    goto_screen: (a) => gotoScreen(a.screenId as ScreenId),
    transport: (a) => runTransport(a.action as "previous" | "pause" | "resume" | "next"),
    welcome_intro: () => playWelcomeSong(),
    pre_show: () => startPreShowMusic(),
    toggle_free: () => commitRuntime((prev) => ({ ...prev, freePlay: !prev.freePlay })),
    extend: () =>
      commitRuntime((prev) => ({
        ...prev,
        extensionMs: Math.min(prev.extensionMs + 30_000, MAX_SONG_EXTENSION_MS),
        advanceTriggeredForTrackId: null,
      })),
    skip_30: () => skipThirtySeconds(),
    restart: () => restartSong(),
    intro: (a) => playIntroSong(a.game === 2 ? 2 : 1),
    start_game: (a) => startGame(a.game === 2 ? 2 : 1),
    break: () => openBreakScreen(),
    resume_break: () => resumeFromBreak(),
    resume_game: () => resumeGameFromBreak(),
    claim: () => openClaimScreen(),
    back_to_game: () => returnFromClaimScreen(),
    end_session: () => {
      showClosingScreen("winner-entry");
      return true;
    },
    reset_lobby: () => resetToLobby(),
    award: (a) => {
      const team = runtimeRef.current.teamScores.find((item) => item.id === a.teamId);
      if (!team) return false;
      awardTeamPoints(team, Number(a.points), String(a.label));
      return true;
    },
    add_team: (a) => addTeamScore(String(a.name)),
    remove_team: (a) => removeTeamScore(String(a.teamId)),
  };
  // Refreshed every render, so the claim loop always runs the latest closure.
  remoteHandlersRef.current = remoteHandlers;
  /** Returns whether the press was taken (the hold buttons need to know). */
  function act(action: Exclude<RemoteAction, "handover">, args: RemoteArgs = {}): boolean {
    if (isControllerRef.current) {
      const result = remoteHandlers[action](args);
      if (result instanceof Promise) {
        void result.catch((err: unknown) => console.warn("[console] an action failed", action, err));
      }
      return result !== false;
    }
    if (remoteModeRef.current) {
      void sendIntent(action, args);
      return true;
    }
    return false;
  }

  // Songs for the list in the right column: Spotify's own list for the
  // active game, else the game's own song list from the session (so the list
  // is never blank, even on a phone whose Spotify fetch fails or has not run).
  const listGameNumber = runtime.activeGameNumber ?? 1;
  const fallbackSongText =
    listGameNumber === 2 ? session?.prepData?.game2SongsText : session?.prepData?.game1SongsText;
  const listTracks: { title: string; artist: string }[] =
    playlistTracks.length > 0
      ? playlistTracks.map((t) => ({ title: t.title, artist: t.artist }))
      : fallbackSongText
        ? parseSongListText(fallbackSongText).songs.map((song) => ({ title: song.title, artist: song.artist }))
        : [];
  const listCurrentIdx = (() => {
    const current = runtime.currentTrack;
    // Before a game starts nothing in the game's list is "now" (pre-show music is another playlist).
    if (runtime.activeGameNumber == null) return -1;
    if (playlistTracks.length > 0) {
      if (!current?.trackId) return isOnPlayScreen ? 0 : -1;
      const idx = playlistTracks.findIndex((t) => t.trackId === current.trackId);
      return idx >= 0 ? idx : isOnPlayScreen ? 0 : -1;
    }
    if (!current?.title) return -1;
    const norm = (v: string): string => v.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const title = norm(current.title);
    if (!title) return -1;
    return listTracks.findIndex((t) => {
      const candidate = norm(t.title);
      return candidate === title || (candidate.length > 3 && (title.startsWith(candidate) || candidate.startsWith(title)));
    });
  })();

  const rosPanel = (
    <div className="panel hm-ros">
      <h2>
        Run Of Show{" "}
        <span className="meta">
          {SHOW_SCREENS.findIndex((s) => s.id === currentScreenId) + 1} / {SHOW_SCREENS.length}
        </span>
      </h2>
      <div className="ros">
        {SHOW_SCREENS.map((step, i) => {
          const isCurrent = step.id === currentScreenId;
          const currentIdx2 = SHOW_SCREENS.findIndex((s) => s.id === currentScreenId);
          const isDone = i < currentIdx2;
          return (
            <button
              key={step.id}
              type="button"
              className={`ros-step${isCurrent ? " live" : isDone ? " done" : ""}`}
              onClick={() => act("goto_screen", { screenId: step.id })}
            >
              <span className="idx">{String(i + 1).padStart(2, "0")}</span>
              <span>
                <span className="lbl">{step.short}</span>
                <br />
                <span className="sub">{step.sub}</span>
              </span>
              {isCurrent && <span className="nowtag">● On TV</span>}
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <EditContext.Provider value={editValue}>
        <div
          className="host-root pb-[calc(110px+env(safe-area-inset-bottom))]"
          data-setup={setupOpen ? "open" : "closed"}
          data-tv={tvPreviewOpen ? "open" : "closed"}
        >

          {/* ---- Top bar ---- */}
          <div className="host-bar host-bar--console">
            <div className="brandlock">
              <AnchorLogo height={40} priority />
              <div className="host-title">
                Music Bingo
                <small>{session?.name ?? effectiveBrand.name} · Host Controller</small>
              </div>
            </div>
            {/* Two groups, so an open iPhone Duo can keep each one clear of the
                fold; everywhere else they are display: contents. */}
            <div className="right">
              <div className="host-bar-status">
              {/* What the TV shows now (phone and tablet only, where the preview is folded away) */}
              <span className="ontv-chip" data-testid="on-tv-chip">
                On TV: {SHOW_SCREENS.find((s) => s.id === currentScreenId)?.short ?? currentScreenId}
              </span>
              {/* Spotify status pill */}
              <span className={`statuspill${spotifyDisconnected || !runtime.spotifyControlAvailable ? " warn" : ""}`}>
                <span className="led" />
                {spotifyDisconnected
                  ? "Spotify Offline"
                  : !runtime.spotifyControlAvailable
                  ? "Manual Mode"
                  : "Spotify Connected"}
              </span>
              </div>
              <div className="host-bar-actions">
              {/* Speaker pin: the Spotify app the music must play on */}
              <button
                type="button"
                className={buttonClass({ variant: "outline", size: "sm" })}
                onClick={() => setSpeakerModalOpen(true)}
                disabled={!isController}
                title={
                  !isController
                    ? "Take control before choosing the speaker."
                    : runtime.playbackDevice
                      ? "Change the speaker this game plays on."
                      : "Pick the Spotify app the music plays on."
                }
              >
                {runtime.playbackDevice ? `Speaker: ${runtime.playbackDevice.name}` : "Choose speaker"}
              </button>
              {/* Award points */}
              <button
                type="button"
                className={buttonClass({ variant: "outline", size: "sm" })}
                onClick={() => setAwardModalOpen(true)}
                disabled={!isController && !remoteMode}
                title={!isController && !remoteMode ? "Take control before awarding points." : undefined}
              >
                Award Points
              </button>
              {/* Open private display */}
              <button
                type="button"
                className={buttonClass({ variant: "outline", size: "sm" })}
                onClick={openPrivateDisplay}
              >
                Open Display
              </button>
              {/* Back to sessions */}
              <Link href="/host" className={buttonClass({ variant: "outline", size: "sm" })}>
                Back to Sessions
              </Link>
              </div>
            </div>
          </div>

          {/* ---- System-state banners (the kit Banner) ---- */}
          <div className="host-notes mx-auto flex max-w-[1560px] flex-col gap-3 px-4 pt-4 sm:px-6">
            {isController && !isPhone && (
              <Banner tone="info">This laptop is running the show. Keep this window visible.</Banner>
            )}
            {remoteMode && (
              <Banner
                tone={isHolderStale(control.state.holderSilentFor) ? "warning" : "info"}
                title={isHolderStale(control.state.holderSilentFor) ? "The laptop is not answering." : undefined}
                action={
                  <button
                    type="button"
                    className={buttonClass({ variant: "outline", size: "sm" })}
                    disabled={!control.takeoverReady}
                    onClick={() => {
                      // Run the show here instead: remote off for this tab, then the usual takeover.
                      void takeOver().then((ok) => {
                        if (!ok) {
                          setError("Could not take over. The laptop is still running this game.");
                          return;
                        }
                        try {
                          window.sessionStorage.setItem(optOutKey, "1");
                        } catch {
                          // Storage blocked: the opt-out lasts until this page reloads.
                        }
                        setRemoteOptOut(true);
                        setNoticeVariant("success");
                        setNotice("This device now has control of the game.");
                      });
                    }}
                  >
                    {control.takeoverReady
                      ? "Run the show on this phone instead"
                      : `Run the show here in ${control.takeoverIn ?? TAKEOVER_AFTER_S}s`}
                  </button>
                }
              >
                {isHolderStale(control.state.holderSilentFor)
                  ? "This phone is the remote, and the laptop has not been heard from for a while. It takes over by itself after 30 seconds."
                  : "This phone is the remote. The laptop runs the show."}
              </Banner>
            )}
            {control.state.status === "lost" && !remoteMode && (
              <Banner
                tone="warning"
                title="Another device has control"
                action={
                  <button
                    type="button"
                    className={buttonClass({ variant: "primary", size: "sm" })}
                    disabled={!control.takeoverReady}
                    onClick={() => {
                      void takeOver().then((ok) => {
                        if (!ok) {
                          setError("Could not take over. The other device is still running this game.");
                          return;
                        }
                        setNoticeVariant("success");
                        setNotice("This device now has control of the game.");
                      });
                    }}
                  >
                    {control.takeoverReady ? "Take over" : `Take over in ${control.takeoverIn ?? TAKEOVER_AFTER_S}s`}
                  </button>
                }
              >
                {control.takeoverReady
                  ? "The device running this game has been quiet for 30 seconds. Take over to run it from here."
                  : "This screen is read only and follows the device running the game. Take over is offered once that device has been quiet for 30 seconds."}
              </Banner>
            )}
            {runtime.mode === "running" && !wakeLock.isLocked && wakeLock.error ? (
              <Banner tone="warning">
                This screen may go to sleep, which pauses the game. On iPhone set Auto-Lock to Never and turn off Low Power Mode.
              </Banner>
            ) : null}
            {control.state.error ? (
              <Banner tone="warning" title="Cannot check who has control">
                {control.state.error} The console keeps trying.
              </Banner>
            ) : null}
            {spotifyDisconnected && (
              <Banner
                tone="danger"
                title="Spotify disconnected"
                action={
                  <button type="button" className={buttonClass({ variant: "outline", size: "sm" })} onClick={() => void reconnectSpotify()}>
                    Reconnect Spotify
                  </button>
                }
              >
                {runtime.warningMessage || "Playback control is unavailable because your Spotify session expired. Reconnect to resume."}
              </Banner>
            )}
            {!spotifyDisconnected && !runtime.spotifyControlAvailable && (
              <>
                <Banner
                  tone="warning"
                  title="Manual host control mode"
                  action={
                    <button type="button" className={buttonClass({ variant: "outline", size: "sm" })} onClick={() => void pollStatus()}>
                      Resync
                    </button>
                  }
                >
                  No active Spotify device detected. Control playback in the Spotify app while this screen drives the on-screen reveals.
                </Banner>
                <Banner tone="success">Reveal timing is still running, so the TV will advance on schedule.</Banner>
              </>
            )}
            {syncState.status === "retrying" ? (
              <Banner tone="warning" title="Not saved yet: retrying">
                {syncState.message}
              </Banner>
            ) : null}
            {syncState.status === "refused" ? (
              <Banner
                tone="danger"
                title={syncState.title}
                action={<DismissButton onClick={() => setSyncState({ status: "saved" })} />}
              >
                {syncState.message}
              </Banner>
            ) : null}
            {notice ? (
              <Banner
                tone={noticeVariant === "warning" ? "warning" : "info"}
                action={<DismissButton onClick={() => setNotice("")} />}
              >
                {notice}
              </Banner>
            ) : null}
            {wrongSpeaker && runtime.playbackDevice ? (
              <Banner
                tone="warning"
                action={
                  isController ? (
                    <button
                      type="button"
                      className={buttonClass({ variant: "primary", size: "sm" })}
                      disabled={_commandBusy}
                      onClick={() => void sendCommand("resume")}
                    >
                      {`Play on ${runtime.playbackDevice.name}`}
                    </button>
                  ) : undefined
                }
              >
                {`Music is playing on ${wrongSpeaker}, not ${runtime.playbackDevice.name}.`}
              </Banner>
            ) : null}
            {playbackWarning ? (
              <Banner tone="warning" action={<DismissButton onClick={() => setPlaybackWarning("")} />}>
                {playbackWarning}
              </Banner>
            ) : null}
            {error ? (
              <Banner tone="danger" action={<DismissButton onClick={() => setError("")} />}>
                {error}
              </Banner>
            ) : null}
          </div>

          {/* ---- Main 2-col layout ----
              Read only without control (spec M-9): every control in the
              columns is disabled until this device takes over. */}
          <div className="host-main host-main--console" data-play={isOnPlayScreen ? "yes" : "no"} data-list={listTracks.length > 0 ? "yes" : "no"}>
          <fieldset disabled={!isController && !remoteMode} className="contents">

            {/* LEFT — TV preview + run of show */}
            <div className="host-col">

              {/* TV preview panel */}
              <div className="panel tv-wrap hm-tv">
                <h2>
                  On The TV Now{" "}
                  <span className="meta">
                    {SHOW_SCREENS.find((s) => s.id === currentScreenId)?.short ?? currentScreenId}
                  </span>
                </h2>
                <div className="tv-frame" ref={tvFrameRef}>
                  <div className="tv-live">
                    <span className="led" />
                    Live
                  </div>
                  <div
                    className="tv-canvas"
                    style={{ transform: `scale(${previewScale})` }}
                  >
                    {/* Render the current screen from the registry */}
                    <div className={editing ? "editing" : ""} style={{ position: "absolute", inset: 0 }}>
                      {SCREEN_REGISTRY[currentScreenId]({
                        brand: effectiveBrand,
                        runtime,
                        eventDateInput: session?.eventDateInput ?? null,
                        songTotal: gameSongTotal(session, runtime.activeGameNumber),
                      })}
                      <ScoreToastOverlay toast={runtime.scoreToast} />
                      <TvCornerLogo brand={effectiveBrand} />
                    </div>
                  </div>
                </div>

              </div>

              {/* Run Of Show panel: here on the laptop and in a single column;
                  beside or under the playlist in the split view (see sideBySide). */}
              {!sideBySide && rosPanel}
            </div>

            {/* RIGHT — control panels */}
            <div className="host-col">

              {/* Now Playing panel */}
              <div className="hm-now">
              <NowPlayingPanel
                track={panelTrack}
                playing={panelPlaying}
                progressMs={songProgressMs(runtime.currentTrack?.progressMs ?? 0, runtime.songStartMs)}
                timing={timingForPanel}
                isIntro={runtime.isIntroSong}
                isChallenge={isChallenge}
                freePlay={runtime.freePlay}
                autoAdvanceOff={autoAdvanceOff}
                extendedMs={runtime.extensionMs}
                onTransport={(action) => void act("transport", { action })}
                welcomeIntroActive={isWelcomeScreen}
                welcomeIntroDisabled={welcomeSongPlayDisabled}
                onWelcomeIntro={() => void act("welcome_intro")}
                onPreShow={() => void act("pre_show")}
                preShowDisabled={spotifyDisconnected || !sessionBreakPlaylist(session)}
                preShowDisabledReason={
                  spotifyDisconnected
                    ? "Reconnect Spotify first."
                    : "Add a break playlist to this game in Event Setup to use pre-show music."
                }
                onFree={() => void act("toggle_free")}
                onExtend={() => void act("extend")}
                onSkip={() => void act("skip_30")}
                onRestart={() => void act("restart")}
              />
              </div>

              {/* Game Flow panel */}
              <div className="hm-flow">
              <GameFlowPanel
                mode={runtime.mode}
                activeGame={runtime.activeGameNumber}
                onIntro={(n) => void act("intro", { game: n })}
                warmups={{
                  1: SHOW_SCREENS.some((s) => s.id === "dance"),
                  2: SHOW_SCREENS.some((s) => s.id === "sing"),
                }}
                onStart={(n) => void act("start_game", { game: n })}
                onBreak={() => void act("break")}
                onResume={() => void act("resume_break")}
                resumeGameNumber={breakResumeGameNumber()}
                onResumeGame={() => void act("resume_game")}
                onClaim={() => void act("claim")}
                onBackToGame={() => void act("back_to_game")}
                claimAvailable={claimAvailable}
                claimCount={runtime.playedTracks?.length ?? 0}
                claimActive={runtime.screenId === "claim"}
                // Refused without control (or the remote), so the hold never shows done.
                onEnd={() => act("end_session")}
                onReset={() => act("reset_lobby")}
              />
              </div>

              {/* Setup group: folded away on phone and tablet until opened */}
              <div className="hm-setup">
              {/* Setup stays read only for the phone remote: only the show buttons are sent to the laptop. */}
              <fieldset disabled={!isController} className="contents">
              {/* Content panel */}
              <ContentPanel
                get={editValue.get}
                set={editValue.set}
                collapsed={contentCollapsed}
                onToggle={() => setContentCollapsed((c) => !c)}
              />

              {/* Welcome Song panel — sets the idle-screen song line + manual play */}
              <WelcomeSongPanel
                title={welcomeSongTitle}
                artist={welcomeSongArtist}
                busy={welcomeSongBusy}
                playDisabled={welcomeSongPlayDisabled}
                error={welcomeSongError}
                onSetSong={(url) => void setWelcomeSongFromLink(url)}
                onPlay={() => void playWelcomeSong()}
                onPause={() => void pauseWelcomeSong()}
              />

              {/* Timing panel — converts ms ↔ seconds */}
              <TimingPanel
                key={[
                  normalRevealConfig.nextMs,
                  normalRevealConfig.albumMs,
                  normalRevealConfig.titleMs,
                  normalRevealConfig.artistMs,
                ].join(":")}
                timing={{
                  song: Math.round(normalRevealConfig.nextMs / 1000),
                  album: Math.round(normalRevealConfig.albumMs / 1000),
                  title: Math.round(normalRevealConfig.titleMs / 1000),
                  artist: Math.round(normalRevealConfig.artistMs / 1000),
                }}
                setTiming={(t) => {
                  // Convert seconds back to ms and run through the existing save path.
                  const inputs = {
                    songPlaySeconds: String(t.song),
                    albumSeconds: String(t.album),
                    titleSeconds: String(t.title),
                    artistSeconds: String(t.artist),
                  };
                  setSongPlaySecondsInput(inputs.songPlaySeconds);
                  setAlbumRevealSecondsInput(inputs.albumSeconds);
                  setTitleRevealSecondsInput(inputs.titleSeconds);
                  setArtistRevealSecondsInput(inputs.artistSeconds);
                  void saveSongTiming(inputs);
                }}
              />
              </fieldset>
              </div>

              {/* Playlist panel: the songs played and to come. Always in its own
                  half of the split layout; off the play screens the laptop
                  layout hides it with CSS (data-play="no"). */}
              {sideBySide ? (
                // Split view: the playlist, then the run of show straight under
                // it, stacked on their own so the left column never spaces them.
                <div className="hm-side">
                  {listTracks.length > 0 && (
                <div className="hm-list">
                <PlaylistPanel
                  playlist={listTracks}
                  currentIdx={listCurrentIdx}
                  activeGame={runtime.activeGameNumber}
                  theme={gameThemeLabel}
                />
                </div>
                  )}
                  {rosPanel}
                </div>
              ) : (
                listTracks.length > 0 && (
                <div className="hm-list">
                <PlaylistPanel
                  playlist={listTracks}
                  currentIdx={listCurrentIdx}
                  activeGame={runtime.activeGameNumber}
                  theme={gameThemeLabel}
                />
                </div>
                )
              )}
            </div>
          </fieldset>

          {/* Setup and TV preview toggles (1080px and below only). Outside the
              read-only fieldset: they change the view, never the game. */}
          <div className="hm-toggles">
            <button
              type="button"
              className={buttonClass({ variant: "outline", size: "lg", className: "w-full" })}
              aria-expanded={setupOpen}
              onClick={() => setSetupOpen((o) => !o)}
            >
              {setupOpen ? "Hide setup" : "Show setup"}
            </button>
            <button
              type="button"
              className={`hm-tv-toggle ${buttonClass({ variant: "outline", size: "lg", className: "w-full" })}`}
              aria-pressed={tvPreviewOpen}
              onClick={() => setTvPreviewOpen((o) => !o)}
            >
              {tvPreviewOpen ? "Hide TV preview" : "Show TV preview"}
            </button>
          </div>
          </div>

          {/* ---- TVs: pair the pub screen, or hand out a TV link (spec M-9) ----
              Outside the read-only fieldset: pairing and links never change the game. */}
          <section className="hm-tvs mx-auto grid max-w-[1560px] gap-[22px] px-4 pb-6 sm:px-6 lg:grid-cols-2" aria-label="TVs">
            <div className="panel">
              <PairTvForm action={pairTv} bare />
            </div>
            <div className="panel flex flex-col gap-3">
              <h2>
                TV Links <span className="meta">24 hours</span>
              </h2>
              <p className="text-base text-fg-muted">
                For a screen that cannot be paired. A link opens this game only, works for 24 hours, and stops at once if you cancel links.
              </p>
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  className={buttonClass({ variant: "outline", size: "sm" })}
                  onClick={() => void copyTvLink()}
                  disabled={linksBusy !== null}
                >
                  {linksBusy === "copy" ? "Copying..." : "Copy a TV link"}
                </button>
                <button
                  type="button"
                  className={buttonClass({ variant: "outline", size: "sm" })}
                  onClick={() => void cancelLinks()}
                  disabled={linksBusy !== null}
                >
                  {linksBusy === "cancel" ? "Cancelling..." : "Cancel links"}
                </button>
              </div>
              {linksNotice ? <p className="text-base text-fg" role="status">{linksNotice}</p> : null}
            </div>
          </section>

          {/* ---- The dock: move the show on, always in the same place (spec S4.1) ---- */}
          <Dock widthClassName="max-w-[1560px]" className="host-dock">
            <div className="host-dock-row flex flex-wrap gap-[10px]">
              <button
                type="button"
                className={buttonClass({ variant: "outline", size: "lg", className: "flex-1" })}
                onClick={() => void act("step_screen", { delta: -1 })}
                disabled={(!isController && !remoteMode) || SHOW_SCREENS.findIndex((s) => s.id === currentScreenId) === 0}
              >
                {currentScreenId === "winners" && winnersVisibleCount > 0
                  ? "‹ Hide Last Reveal"
                  : "‹ Previous Screen"}
              </button>
              <button
                type="button"
                className={buttonClass({ variant: editing ? "primary" : "outline", size: "sm" })}
                style={{ minHeight: 46, padding: "0 18px" }}
                onClick={() => {
                  // Editing happens inside the TV preview: make sure it is
                  // showing, and bring it into view on a phone, where it sits
                  // below the controls.
                  if (!editing) {
                    setTvPreviewOpen(true);
                    window.requestAnimationFrame(() => {
                      document.querySelector(".hm-tv")?.scrollIntoView({ behavior: "smooth", block: "start" });
                    });
                  }
                  setEditing((e) => !e);
                }}
                disabled={!isController}
                title="Toggle click-to-edit mode for TV content"
              >
                ✎ Edit
              </button>
              <button
                type="button"
                className={buttonClass({ variant: "primary", size: "lg", className: "flex-1" })}
                onClick={() => void act("step_screen", { delta: 1 })}
                disabled={(!isController && !remoteMode) || isAtLastScreen || nextScreenBlocked}
                title={nextScreenBlocked ? nextScreenBlockedTitle : undefined}
              >
                {nextScreenBlocked
                  ? currentScreenId === "winner-entry"
                    ? "Add Winners To Reveal"
                    : "Add Winners To Continue"
                  : nextWinnerRank !== null
                    ? `Reveal #${nextWinnerRank} Place`
                  : "Next Screen ›"}
              </button>
            </div>
          </Dock>
          <SpeakerModal
            open={speakerModalOpen && isController}
            pinned={runtime.playbackDevice ?? null}
            onClose={() => setSpeakerModalOpen(false)}
            onPick={(device) => commitRuntime((prev) => ({ ...prev, playbackDevice: device }))}
          />
          <AwardPointsModal
            open={awardModalOpen}
            teams={runtime.teamScores}
            presets={AWARD_PRESETS}
            defaultBonusPoints={activeGame ? getChallengeBonusPoints(activeGame) : undefined}
            onClose={() => setAwardModalOpen(false)}
            onAddTeam={(name) => void act("add_team", { name })}
            onRemoveTeam={(teamId) => void act("remove_team", { teamId })}
            onAward={(team, points, label) => act("award", { teamId: team.id, points, label })}
          />
        </div>
    </EditContext.Provider>
  );
}

/** Clears a host banner. */
function DismissButton({ onClick }: { onClick: () => void }): React.JSX.Element {
  return (
    <button
      type="button"
      aria-label="Dismiss"
      className={buttonClass({ variant: "ghost", size: "sm", className: "w-11 px-0" })}
      onClick={onClick}
    >
      ✕
    </button>
  );
}
