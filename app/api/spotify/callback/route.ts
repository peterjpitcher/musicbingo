import { NextRequest, NextResponse } from "next/server";

import { requireStaff } from "@/lib/auth/routeGuard";

import { SPOTIFY_RETURN_COOKIE, safeReturnPath } from "@/lib/spotifyReturnPath";
import {
  exchangeSpotifyCodeForTokens,
  getSpotifyWebConfig,
  makeSpotifyPopupHtml,
} from "@/lib/spotifyWeb";

export const runtime = "nodejs";

const COOKIE_STATE = "spotify_oauth_state";
const COOKIE_RETURN = SPOTIFY_RETURN_COOKIE;
const COOKIE_REFRESH = "spotify_refresh_token";

export async function GET(request: NextRequest) {
  // Signed-in host or admin only (M-8); the Spotify logic below is unchanged.
  const gate = await requireStaff(request);
  if (!gate.ok) return gate.response;
  const url = new URL(request.url);
  const origin = url.origin;
  const secure = process.env.NODE_ENV === "production";
  // Page to go back to when this window has no opener (full-page sign-in).
  const returnTo = safeReturnPath(request.cookies.get(COOKIE_RETURN)?.value);

  // Every answer clears the one-use return cookie.
  const page = (params: Parameters<typeof makeSpotifyPopupHtml>[0]): NextResponse => {
    const out = new NextResponse(makeSpotifyPopupHtml({ ...params, returnTo }), {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
    out.cookies.set({ name: COOKIE_RETURN, value: "", httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: 0 });
    return out;
  };

  const error = url.searchParams.get("error");
  const errorDescription = url.searchParams.get("error_description");
  if (error) {
    const msg = `Spotify auth error: ${error}${errorDescription ? ` (${errorDescription})` : ""}`;
    return page({ ok: false, error: msg, closeWindow: false });
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) {
    return page({ ok: false, error: "Spotify auth failed: missing code/state.", closeWindow: false });
  }

  const expectedState = request.cookies.get(COOKIE_STATE)?.value;
  if (!expectedState) {
    return page({
        ok: false,
        error: "Spotify auth failed: missing CSRF token. Please try again.",
        closeWindow: false,
      });
  }
  if (expectedState !== state) {
    return page({
        ok: false,
        error: "Spotify auth failed: state mismatch. Please try again.",
        closeWindow: false,
      });
  }

  try {
    const cfg = getSpotifyWebConfig(origin);
    const token = await exchangeSpotifyCodeForTokens(cfg, code);

    const res = page({ ok: true, closeWindow: true });

    res.cookies.set({
      name: COOKIE_STATE,
      value: "",
      httpOnly: true,
      sameSite: "lax",
      secure,
      path: "/",
      maxAge: 0,
    });

    if (token.refreshToken) {
      res.cookies.set({
        name: COOKIE_REFRESH,
        value: token.refreshToken,
        httpOnly: true,
        sameSite: "lax",
        secure,
        path: "/",
        maxAge: 60 * 60 * 24 * 30,
      });
    }

    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Spotify auth failed.";
    return page({ ok: false, error: msg, closeWindow: false });
  }
}
