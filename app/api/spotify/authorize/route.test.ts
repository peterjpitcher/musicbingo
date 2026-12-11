import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/routeGuard", () => ({
  requireStaff: vi.fn(async () => ({ ok: true, via: "staff", userId: "u1", role: "host" })),
}));
vi.mock("@/lib/siteUrl", () => ({ spotifyAddressMismatch: vi.fn(() => null) }));
vi.mock("@/lib/spotifyWeb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/spotifyWeb")>()),
  getSpotifyWebConfig: vi.fn(() => ({})),
  makeSpotifyOAuthState: vi.fn(() => "state123"),
  buildSpotifyAuthorizeUrl: vi.fn(() => "https://accounts.spotify.com/authorize?x=1"),
}));

import { GET } from "./route";

function call(search: string): NextRequest {
  return new NextRequest(`https://musicbingo.test/api/spotify/authorize${search}`);
}

describe("GET /api/spotify/authorize return cookie", () => {
  it("sets the return cookie for a valid path in page mode", async () => {
    const res = await GET(call("?mode=page&return=" + encodeURIComponent("/host/abc?x=1")));
    const c = res.cookies.get("spotify_oauth_return");
    expect(c?.value).toBe("/host/abc?x=1");
    expect(c?.httpOnly).toBe(true);
    expect(c?.sameSite).toBe("lax");
    expect(c?.maxAge).toBe(600);
    expect(res.cookies.get("spotify_oauth_state")?.value).toBe("state123");
  });

  it("sets no return cookie in popup mode, even with a valid return, and clears a stale one", async () => {
    const res = await GET(call("?return=" + encodeURIComponent("/host/abc")));
    expect(res.cookies.get("spotify_oauth_return")?.value).toBe("");
    expect(res.headers.get("set-cookie") ?? "").toMatch(/spotify_oauth_return=;[^,]*Max-Age=0/i);
  });

  it.each([
    "",
    "?mode=page",
    "?mode=page&return=",
    "?mode=page&return=//evil.com",
    "?mode=page&return=" + encodeURIComponent("https://evil.com"),
  ])(
    "sets no return cookie for %j",
    async (q) => {
      const res = await GET(call(q));
      expect(res.cookies.get("spotify_oauth_return")?.value ?? "").toBe("");
      expect(res.status).toBe(307);
    },
  );
});
