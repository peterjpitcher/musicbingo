import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { requireStaff } from "@/lib/auth/routeGuard";
import { listDevices } from "@/lib/spotifyLive";

import { GET } from "./route";

vi.mock("@/lib/auth/routeGuard", () => ({
  requireStaff: vi.fn(async () => ({ ok: true, via: "staff", userId: "u1", role: "host" })),
}));
vi.mock("@/lib/spotifyWeb", () => ({
  SPOTIFY_COOKIE_ACCESS: "spotify_access_cache",
  getOrRefreshAccessToken: vi.fn(async () => ({
    accessToken: "token",
    newRefreshToken: null,
    newCacheValue: null,
    newCacheMaxAge: null,
  })),
}));
vi.mock("@/lib/spotifyLive", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/spotifyLive")>()),
  listDevices: vi.fn(),
}));

function get(withCookie: boolean): NextRequest {
  return new NextRequest("https://musicbingo.test/api/spotify/live/devices", {
    headers: withCookie ? { cookie: "spotify_refresh_token=refresh" } : {},
  });
}

describe("GET /api/spotify/live/devices", () => {
  beforeEach(() => {
    vi.mocked(listDevices).mockReset();
    vi.mocked(requireStaff).mockClear();
  });

  it("is 401 without a Spotify connection", async () => {
    const res = await GET(get(false));
    expect(res.status).toBe(401);
    expect(listDevices).not.toHaveBeenCalled();
  });

  it("lists the open devices, leaving out any without an id", async () => {
    vi.mocked(listDevices).mockResolvedValue([
      { id: "laptop", name: "Cupboard laptop", type: "Computer", isActive: false, isRestricted: false },
      { id: null, name: "Mystery", type: "Unknown", isActive: false, isRestricted: false },
    ]);
    const res = await GET(get(true));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      devices: [{ id: "laptop", name: "Cupboard laptop", type: "Computer", isActive: false, isRestricted: false }],
    });
  });

  it("stops at the staff gate", async () => {
    const denied = new Response("no", { status: 401 });
    vi.mocked(requireStaff).mockResolvedValueOnce({ ok: false, response: denied } as never);
    const res = await GET(get(true));
    expect(res).toBe(denied);
    expect(listDevices).not.toHaveBeenCalled();
  });
});
