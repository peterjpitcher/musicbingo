import { describe, expect, test } from "vitest";

import {
  HANDOVER_EVERY_MS,
  isHolderStale,
  isRemoteRole,
  shouldAutoTakeOver,
  shouldHandOver,
  shouldRequestHandover,
} from "@/lib/live/remoteRole";

describe("remote role", () => {
  test("only a phone that finds another console in control is a remote", () => {
    expect(isRemoteRole({ isPhone: true, optedOut: false, status: "lost" })).toBe(true);
    expect(isRemoteRole({ isPhone: false, optedOut: false, status: "lost" })).toBe(false);
    expect(isRemoteRole({ isPhone: true, optedOut: true, status: "lost" })).toBe(false);
    expect(isRemoteRole({ isPhone: true, optedOut: false, status: "held" })).toBe(false);
    expect(isRemoteRole({ isPhone: true, optedOut: false, status: "checking" })).toBe(false);
  });

  test("the laptop counts as slow after 15 seconds of silence, never before it has been heard", () => {
    expect(isHolderStale(null)).toBe(false);
    expect(isHolderStale(15)).toBe(false);
    expect(isHolderStale(16)).toBe(true);
  });

  test("a remote takes over by itself only when allowed and not just after a handover", () => {
    const base = { remote: true, takeoverReady: true, now: 100, suppressedUntil: 0 };
    expect(shouldAutoTakeOver(base)).toBe(true);
    expect(shouldAutoTakeOver({ ...base, takeoverReady: false })).toBe(false);
    expect(shouldAutoTakeOver({ ...base, remote: false })).toBe(false);
    expect(shouldAutoTakeOver({ ...base, suppressedUntil: 200 })).toBe(false);
  });

  test("a laptop asks for the show back only when visible, not in control, and at most every 10 seconds", () => {
    const base = { isPhone: false, status: "lost" as const, visible: true, now: 50_000, lastRequestedAt: null };
    expect(shouldRequestHandover(base)).toBe(true);
    expect(shouldRequestHandover({ ...base, visible: false })).toBe(false);
    expect(shouldRequestHandover({ ...base, isPhone: true })).toBe(false);
    expect(shouldRequestHandover({ ...base, status: "held" })).toBe(false);
    expect(shouldRequestHandover({ ...base, lastRequestedAt: base.now - HANDOVER_EVERY_MS + 1 })).toBe(false);
    expect(shouldRequestHandover({ ...base, lastRequestedAt: base.now - HANDOVER_EVERY_MS })).toBe(true);
  });

  test("only a phone gives the show back", () => {
    expect(shouldHandOver(true)).toBe(true);
    expect(shouldHandOver(false)).toBe(false);
  });
});
