import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/routeGuard", () => ({
  requireStaff: vi.fn(async () => ({ ok: true, via: "staff", userId: "u1", role: "host" })),
}));
vi.mock("@/lib/spotifyWeb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/spotifyWeb")>()),
  getSpotifyWebConfig: vi.fn(() => ({})),
  exchangeSpotifyCodeForTokens: vi.fn(async () => ({ refreshToken: "r" })),
}));

import { GET } from "./route";

function call(cookie: string, query = "code=c&state=s"): NextRequest {
  return new NextRequest(`https://musicbingo.test/api/spotify/callback?${query}`, { headers: { cookie } });
}

describe("GET /api/spotify/callback return path", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps the old page when there is no return cookie", async () => {
    const res = await GET(call("spotify_oauth_state=s"));
    const html = await res.text();
    expect(html).toContain("window.opener.postMessage");
    expect(html).not.toContain("location.replace");
    expect(html).not.toContain("Back to Music Bingo");
    expect(html).toContain("Close this tab and go back to Music Bingo.");
  });

  it("redirects in page mode (return cookie present) and shows an escaped link", async () => {
    const res = await GET(call("spotify_oauth_state=s; spotify_oauth_return=%2Fhost%2Fabc%3Fa%3D1%26b%3D%22x"));
    const html = await res.text();
    expect(html).toContain("window.opener.postMessage");
    expect(html).toContain("window.location.replace");
    expect(html).toContain("spotify=connected");
    expect(html).toContain('href="/host/abc?a=1&amp;b=&quot;x"');
    expect(html).toContain("Back to Music Bingo");
  });

  it("clears the return cookie", async () => {
    const res = await GET(call("spotify_oauth_state=s; spotify_oauth_return=%2Fhost%2Fabc"));
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/spotify_oauth_return=;[^,]*Max-Age=0/i);
  });

  it("ignores an unsafe return cookie and redirects with error on failure", async () => {
    const bad = await GET(call("spotify_oauth_state=s; spotify_oauth_return=%2F%2Fevil.com"));
    const badHtml = await bad.text();
    expect(badHtml).not.toContain("evil.com");
    const failed = await GET(call("spotify_oauth_return=%2Fhost%2Fabc", "error=access_denied"));
    const html = await failed.text();
    expect(html).toContain("spotify=error");
    expect(failed.headers.get("set-cookie") ?? "").toMatch(/spotify_oauth_return=;/);
  });
});
