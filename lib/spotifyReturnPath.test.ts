import { describe, expect, it } from "vitest";

import { safeReturnPath, spotifyAuthorizeUrl, withSpotifyOutcome } from "./spotifyReturnPath";

describe("safeReturnPath", () => {
  it.each(["/host/abc", "/host/abc?x=1&y=2", "/prep#top", "/", "/a%20b"])("accepts %s", (p) => {
    expect(safeReturnPath(p)).toBe(p);
  });

  it.each([
    "",
    "//evil.com",
    "///evil.com",
    "/\\evil.com",
    "\\evil.com",
    "\\\\evil.com",
    "https://evil.com",
    "http://evil.com/x",
    "javascript:alert(1)",
    "evil.com",
    "host/abc",
    "/%2F%2Fevil.com",
    "/%2f/evil.com",
    "/%5Cevil.com",
    "/%0d%0aLocation:x",
    "/\tevil",
    "/\n/evil.com",
    "/\u0000x",
    "/%E0%A4%A",
    " /host",
    "/".padEnd(513, "a"),
  ])("rejects %j", (p) => {
    expect(safeReturnPath(p)).toBeNull();
  });

  it("rejects non-strings", () => {
    for (const v of [null, undefined, 5, {}, ["/x"]]) expect(safeReturnPath(v)).toBeNull();
  });

  it("accepts the length cap exactly", () => {
    const p = "/".padEnd(512, "a");
    expect(safeReturnPath(p)).toBe(p);
  });
});

describe("withSpotifyOutcome", () => {
  it("uses ? or & and keeps the hash", () => {
    expect(withSpotifyOutcome("/host/a", "connected")).toBe("/host/a?spotify=connected");
    expect(withSpotifyOutcome("/host/a?x=1", "error")).toBe("/host/a?x=1&spotify=error");
    expect(withSpotifyOutcome("/prep#s", "connected")).toBe("/prep?spotify=connected#s");
  });
});

describe("spotifyAuthorizeUrl", () => {
  it("drops an old spotify= parameter and encodes the path", () => {
    const url = spotifyAuthorizeUrl({ pathname: "/host/a", search: "?spotify=error&x=1" });
    expect(url).toBe("/api/spotify/authorize?mode=page&return=" + encodeURIComponent("/host/a?x=1"));
    expect(spotifyAuthorizeUrl({ pathname: "/prep", search: "" })).toBe(
      "/api/spotify/authorize?mode=page&return=%2Fprep",
    );
  });
});
