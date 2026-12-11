import crypto from "node:crypto";

import { spotifyRedirectUri } from "@/lib/siteUrl";
import { safeReturnPath, withSpotifyOutcome } from "@/lib/spotifyReturnPath";

export const SPOTIFY_OAUTH_SCOPES = [
  "playlist-modify-private",
  "user-read-private",
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing",
] as const;

export type SpotifyWebConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

function envString(name: string): string | null {
  const raw = process.env[name];
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

export function getSpotifyWebConfig(origin: string): SpotifyWebConfig {
  const clientId = envString("SPOTIFY_CLIENT_ID");
  const clientSecret = envString("SPOTIFY_CLIENT_SECRET");
  if (!clientId || !clientSecret) {
    throw new Error(
      "Spotify is not configured on the server.\n\n"
        + "Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env.local, then restart `npm run dev`.\n"
        + "You can create these in a Spotify Developer app:\n"
        + "  https://developer.spotify.com/dashboard"
    );
  }

  // SPOTIFY_WEB_REDIRECT_URI per environment (spec M-10; required and checked
  // on production builds by lib/buildEnv.mjs), else this request's callback.
  const redirectUri = spotifyRedirectUri(origin);

  return { clientId, clientSecret, redirectUri };
}

export function makeSpotifyOAuthState(): string {
  return crypto.randomBytes(16).toString("hex");
}

export function buildSpotifyAuthorizeUrl(cfg: SpotifyWebConfig, state: string): string {
  const params = new URLSearchParams();
  params.set("client_id", cfg.clientId);
  params.set("response_type", "code");
  params.set("redirect_uri", cfg.redirectUri);
  params.set("scope", SPOTIFY_OAUTH_SCOPES.join(" "));
  params.set("state", state);
  params.set("show_dialog", "true");
  return `https://accounts.spotify.com/authorize?${params.toString()}`;
}

type TokenResponse = {
  access_token?: unknown;
  token_type?: unknown;
  scope?: unknown;
  expires_in?: unknown;
  refresh_token?: unknown;
  error?: unknown;
  error_description?: unknown;
};

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function spotifyTokenRequest(cfg: SpotifyWebConfig, params: URLSearchParams): Promise<TokenResponse> {
  const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64");
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${basic}`,
    },
    body: params.toString(),
    cache: "no-store",
  });

  const json = (await res.json().catch(() => null)) as TokenResponse | null;
  if (!res.ok) {
    const err = asString(json?.error) ?? `HTTP ${res.status}`;
    const desc = asString(json?.error_description);
    throw new Error(`Spotify token exchange failed: ${err}${desc ? ` (${desc})` : ""}`);
  }

  return json ?? {};
}

export async function exchangeSpotifyCodeForTokens(cfg: SpotifyWebConfig, code: string): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
}> {
  const params = new URLSearchParams();
  params.set("grant_type", "authorization_code");
  params.set("code", code);
  params.set("redirect_uri", cfg.redirectUri);

  const json = await spotifyTokenRequest(cfg, params);

  const accessToken = asString(json.access_token);
  if (!accessToken) throw new Error("Spotify token exchange failed: missing access token");
  const expiresIn = asNumber(json.expires_in) ?? 3600;
  const refreshToken = asString(json.refresh_token);

  return { accessToken, refreshToken, expiresIn };
}

export async function refreshSpotifyAccessToken(cfg: SpotifyWebConfig, refreshToken: string): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
}> {
  const params = new URLSearchParams();
  params.set("grant_type", "refresh_token");
  params.set("refresh_token", refreshToken);

  const json = await spotifyTokenRequest(cfg, params);

  const accessToken = asString(json.access_token);
  if (!accessToken) throw new Error("Spotify refresh failed: missing access token");
  const expiresIn = asNumber(json.expires_in) ?? 3600;
  const newRefreshToken = asString(json.refresh_token);

  return { accessToken, refreshToken: newRefreshToken, expiresIn };
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function spotifyApiRequest(params: {
  accessToken: string;
  url: string;
  init?: RequestInit;
  retry?: { maxAttempts?: number };
}): Promise<Response> {
  const maxAttempts = params.retry?.maxAttempts ?? 5;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(params.url, {
      ...params.init,
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        ...(params.init?.headers ?? {}),
      },
      cache: "no-store",
    });

    if (res.status !== 429) return res;

    const retryAfterSeconds = Number.parseInt(res.headers.get("retry-after") ?? "1", 10);
    const waitMs = Math.max(500, Number.isFinite(retryAfterSeconds) ? retryAfterSeconds * 1000 : 1000);
    if (attempt === maxAttempts) return res;
    await sleepMs(waitMs);
  }

  throw new Error("Spotify API request failed after retries");
}

// ---------------------------------------------------------------------------
// Access-token cache helpers
// ---------------------------------------------------------------------------

/** Cookie name for the short-lived cached access token (server-side httpOnly). */
export const SPOTIFY_COOKIE_ACCESS = "spotify_access_cache";

export type GetOrRefreshTokenResult = {
  accessToken: string;
  /** Non-null only when a fresh refresh was performed and the caller must persist the new value. */
  newRefreshToken: string | null;
  /** Non-null only when a fresh access token was obtained; set as SPOTIFY_COOKIE_ACCESS on the response. */
  newCacheValue: string | null;
  newCacheMaxAge: number | null; // seconds
};

/**
 * Returns a valid Spotify access token.
 * Uses the cached value (from the SPOTIFY_COOKIE_ACCESS cookie) when it is
 * still fresh (more than 60 s of validity remaining).  Only calls the Spotify
 * token endpoint when the cache is absent or about to expire.
 *
 * Callers MUST write `newCacheValue` to the SPOTIFY_COOKIE_ACCESS cookie
 * (httpOnly, maxAge = newCacheMaxAge) on their response when it is non-null.
 */
export async function getOrRefreshAccessToken(params: {
  refreshToken: string;
  cachedRaw: string | null;
  origin: string;
}): Promise<GetOrRefreshTokenResult> {
  if (params.cachedRaw) {
    try {
      const cached = JSON.parse(params.cachedRaw) as { at?: unknown; exp?: unknown };
      const at = typeof cached.at === "string" && cached.at ? cached.at : null;
      const exp =
        typeof cached.exp === "number" && Number.isFinite(cached.exp) ? cached.exp : null;
      if (at && exp !== null && exp > Date.now() + 60_000) {
        return { accessToken: at, newRefreshToken: null, newCacheValue: null, newCacheMaxAge: null };
      }
    } catch {
      // Invalid cache — fall through to a fresh refresh.
    }
  }

  const cfg = getSpotifyWebConfig(params.origin);
  const refreshed = await refreshSpotifyAccessToken(cfg, params.refreshToken);
  const expiresAtMs = Date.now() + (refreshed.expiresIn - 60) * 1000;
  const newCacheValue = JSON.stringify({ at: refreshed.accessToken, exp: expiresAtMs });

  return {
    accessToken: refreshed.accessToken,
    newRefreshToken: refreshed.refreshToken,
    newCacheValue,
    newCacheMaxAge: Math.max(60, refreshed.expiresIn - 60),
  };
}

// ---------------------------------------------------------------------------
// OAuth popup HTML helper (shared between authorize and callback routes)
// ---------------------------------------------------------------------------

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Renders the small HTML page shown inside the Spotify OAuth popup window.
 * Posts a `spotify-auth` message back to the opener and optionally self-closes.
 */
export function makeSpotifyPopupHtml(params: {
  ok: boolean;
  error?: string;
  closeWindow?: boolean;
  /** Page to return to in full-page mode only (never set for a popup). Re-validated here. */
  returnTo?: string | null;
}): string {
  const message = { type: "spotify-auth", ok: params.ok, error: params.error ?? null };
  const safeJson = JSON.stringify(message).replace(/</g, "\\u003c");
  const rawText =
    params.error ??
    (params.ok ? "Spotify is connected. Close this tab and go back to Music Bingo." : "Spotify auth failed.");
  const safeText = escapeHtml(rawText);
  const closeScript = params.closeWindow ? "\n        try { window.close(); } catch (e) {}" : "";
  const returnTo = safeReturnPath(params.returnTo);
  const safeReturnAttr = returnTo ? escapeHtml(returnTo) : null;
  // Full-page mode only (the same tab navigated here): send it back. A popup
  // never gets a returnTo, so it never redirects itself.
  const redirectScript = returnTo
    ? `
        try {
          window.location.replace(${JSON.stringify(withSpotifyOutcome(returnTo, params.ok ? "connected" : "error")).replace(/</g, "\\u003c")});
        } catch (e) {}`
    : "";
  const backLink = safeReturnAttr
    ? `\n    <p><a href="${safeReturnAttr}">Back to Music Bingo</a></p>`
    : "";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Spotify</title>
  </head>
  <body style="font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; padding: 24px;">
    <pre style="white-space: pre-wrap; word-break: break-word;">${safeText}</pre>
    <script>
      (function () {
        try {
          if (window.opener && window.location && window.location.origin) {
            window.opener.postMessage(${safeJson}, window.location.origin);
          }
        } catch (e) {}${redirectScript}${closeScript}
      })();
    </script>${backLink}
  </body>
</html>`;
}

// ---------------------------------------------------------------------------
// Spotify URL / URI parsing
// ---------------------------------------------------------------------------

export function parseSpotifyTrackUrl(
  input: string,
): { trackId: string } | { error: string } {
  const trimmed = input.trim();

  if (!trimmed) {
    return { error: "Please paste a valid Spotify track URL" };
  }

  const uriMatch = trimmed.match(/^spotify:track:([A-Za-z0-9]+)$/);
  if (uriMatch) {
    return { trackId: uriMatch[1] };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { error: "Please paste a valid Spotify track URL" };
  }

  if (url.hostname === "spotify.link") {
    return { error: "Please paste the full track URL from Spotify" };
  }

  if (url.hostname !== "open.spotify.com") {
    return { error: "Please paste a valid Spotify track URL" };
  }

  const pathSegments = url.pathname.split("/").filter(Boolean);

  if (pathSegments.length < 2) {
    return { error: "Please paste a valid Spotify track URL" };
  }

  const resourceType = pathSegments[0];

  if (resourceType === "playlist") {
    return { error: "Please paste a track URL, not a playlist" };
  }

  if (resourceType === "album") {
    return { error: "Please paste a track URL, not an album" };
  }

  if (resourceType !== "track") {
    return { error: "Please paste a valid Spotify track URL" };
  }

  const trackId = pathSegments[1];
  if (!trackId || !/^[A-Za-z0-9]+$/.test(trackId)) {
    return { error: "Please paste a valid Spotify track URL" };
  }

  return { trackId };
}

// ---------------------------------------------------------------------------
// Playlist track fetching (paginated)
// ---------------------------------------------------------------------------

export async function getPlaylistTracks(
  accessToken: string,
  playlistId: string,
): Promise<
  Array<{
    uri: string;
    trackId: string;
    title: string;
    artist: string;
    position: number;
  }>
> {
  const fields = encodeURIComponent(
    "items(track(id,uri,name,artists(name))),next",
  );
  let url: string | null =
    `https://api.spotify.com/v1/playlists/${playlistId}/tracks?fields=${fields}&limit=100`;

  const tracks: Array<{
    uri: string;
    trackId: string;
    title: string;
    artist: string;
    position: number;
  }> = [];

  while (url) {
    const res = await spotifyApiRequest({ accessToken, url });

    if (!res.ok) {
      throw new Error(
        `Failed to fetch playlist tracks: HTTP ${res.status}`,
      );
    }

    const json = (await res.json()) as {
      items?: Array<{
        track: {
          id: string;
          uri: string;
          name: string;
          artists: Array<{ name: string }>;
        } | null;
      }>;
      next?: string | null;
    };

    for (const item of json.items ?? []) {
      if (!item.track) continue;
      tracks.push({
        uri: item.track.uri,
        trackId: item.track.id,
        title: item.track.name,
        artist: item.track.artists[0]?.name ?? "Unknown Artist",
        position: tracks.length,
      });
    }

    url = json.next ?? null;
  }

  return tracks;
}

// ---------------------------------------------------------------------------
// Single track metadata lookup
// ---------------------------------------------------------------------------

export async function getTrackMetadata(
  accessToken: string,
  trackId: string,
): Promise<{
  trackId: string;
  title: string;
  artist: string;
  albumArt: string | null;
}> {
  const url = `https://api.spotify.com/v1/tracks/${trackId}`;
  const res = await spotifyApiRequest({ accessToken, url });

  if (!res.ok) {
    throw new Error(`Failed to fetch track metadata: HTTP ${res.status}`);
  }

  const json = (await res.json()) as {
    id: string;
    name: string;
    artists: Array<{ name: string }>;
    album?: {
      images?: Array<{ url: string }>;
    };
  };

  return {
    trackId: json.id,
    title: json.name,
    artist: json.artists[0]?.name ?? "Unknown Artist",
    albumArt: json.album?.images?.[0]?.url ?? null,
  };
}
