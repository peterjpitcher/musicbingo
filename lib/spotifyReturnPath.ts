/** Longest return path the Spotify sign-in will remember. */
export const SPOTIFY_RETURN_MAX_LENGTH = 512;

/** Name of the short-lived cookie that carries the page to come back to. */
export const SPOTIFY_RETURN_COOKIE = "spotify_oauth_return";

/**
 * Accepts only a same-origin relative path ("/host/abc?x=1") and returns it
 * unchanged, or null. Used so the full-page Spotify sign-in can send the host
 * back to the page they started on without ever becoming an open redirect.
 */
export function safeReturnPath(input: unknown): string | null {
  if (typeof input !== "string") return null;
  if (input.length === 0 || input.length > SPOTIFY_RETURN_MAX_LENGTH) return null;
  // Control characters (including tab, newline, DEL) and backslashes: browsers
  // treat them as slashes or strip them, which can turn "/\evil.com" into
  // "//evil.com".
  if (/[\u0000-\u001f\u007f\\]/.test(input)) return null;
  if (input[0] !== "/" || input[1] === "/") return null;
  // A decoded copy must also stay on this origin ("/%2F%2Fevil.com", "/%5Cevil.com").
  let decoded: string;
  try {
    decoded = decodeURIComponent(input);
  } catch {
    return null;
  }
  if (/[\u0000-\u001f\u007f\\]/.test(decoded)) return null;
  if (decoded[0] !== "/" || decoded[1] === "/") return null;
  // Resolve against a dummy origin as the final proof it stays relative.
  try {
    const base = "https://return-path.invalid";
    if (new URL(input, base).origin !== base) return null;
  } catch {
    return null;
  }
  return input;
}

/** Adds spotify=<outcome> to a return path, keeping its query and hash. */
export function withSpotifyOutcome(path: string, outcome: "connected" | "error"): string {
  const hashAt = path.indexOf("#");
  const base = hashAt === -1 ? path : path.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : path.slice(hashAt);
  return `${base}${base.includes("?") ? "&" : "?"}spotify=${outcome}${hash}`;
}

/**
 * The authorize address for the full-page fallback (popup blocked, so this
 * same tab navigates away and comes back). The popup flow never uses it: a popup
 * must not redirect itself, because it holds a copy of the console's
 * sessionStorage and would become a second console. Returns the path and query the page is on, minus any spotify=
 * parameter left by an earlier attempt.
 */
export function spotifyAuthorizeUrl(location: { pathname: string; search: string }): string {
  const params = new URLSearchParams(location.search);
  params.delete("spotify");
  const query = params.toString();
  const here = `${location.pathname}${query ? `?${query}` : ""}`;
  return `/api/spotify/authorize?mode=page&return=${encodeURIComponent(here)}`;
}

/** Reads and removes a spotify=connected|error parameter from the address bar. */
export function takeSpotifyOutcome(): "connected" | "error" | null {
  const url = new URL(window.location.href);
  const value = url.searchParams.get("spotify");
  if (value !== "connected" && value !== "error") return null;
  url.searchParams.delete("spotify");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return value;
}
