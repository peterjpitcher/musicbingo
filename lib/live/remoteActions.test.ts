import { describe, expect, test } from "vitest";

import { isRemoteAction, REMOTE_ACTIONS, validateRemoteIntent } from "@/lib/live/remoteActions";

describe("the phone remote's allow-list", () => {
  test("names exactly the show actions, and nothing that edits setup", () => {
    expect([...REMOTE_ACTIONS].sort()).toEqual(
      [
        "step_screen", "goto_screen", "transport", "welcome_intro", "pre_show", "toggle_free", "extend", "skip_30",
        "restart", "intro", "start_game", "break", "resume_break", "resume_game", "claim", "back_to_game",
        "end_session", "reset_lobby", "award", "add_team", "remove_team", "handover",
      ].sort()
    );
    for (const banned of ["set_content", "save_timing", "set_speaker", "edit", "set_welcome_song", "__proto__", "constructor", "toString"]) {
      expect(isRemoteAction(banned)).toBe(false);
    }
  });

  test("an unknown action or a non-object argument is refused", () => {
    expect(validateRemoteIntent("rm_rf", {})).toBeNull();
    expect(validateRemoteIntent(42, {})).toBeNull();
    expect(validateRemoteIntent("extend", "x")).toBeNull();
    expect(validateRemoteIntent("extend", [1])).toBeNull();
  });

  test("actions with no arguments drop every key sent", () => {
    expect(validateRemoteIntent("extend", { evil: "x", big: 1 })).toEqual({ action: "extend", args: {} });
    expect(validateRemoteIntent("claim", undefined)).toEqual({ action: "claim", args: {} });
    expect(validateRemoteIntent("claim", null)).toEqual({ action: "claim", args: {} });
  });

  test("step_screen takes only 1 or -1", () => {
    expect(validateRemoteIntent("step_screen", { delta: 1, x: 1 })).toEqual({ action: "step_screen", args: { delta: 1 } });
    expect(validateRemoteIntent("step_screen", { delta: -1 })?.args).toEqual({ delta: -1 });
    expect(validateRemoteIntent("step_screen", { delta: 2 })).toBeNull();
    expect(validateRemoteIntent("step_screen", { delta: "1" })).toBeNull();
    expect(validateRemoteIntent("step_screen", {})).toBeNull();
  });

  test("goto_screen only takes a screen in the run of show", () => {
    expect(validateRemoteIntent("goto_screen", { screenId: "game1" })?.args).toEqual({ screenId: "game1" });
    expect(validateRemoteIntent("goto_screen", { screenId: "nope" })).toBeNull();
    expect(validateRemoteIntent("goto_screen", { screenId: "constructor" })).toBeNull();
  });

  test("transport takes the four transport words", () => {
    for (const action of ["pause", "resume", "next", "previous"]) {
      expect(validateRemoteIntent("transport", { action })?.args).toEqual({ action });
    }
    expect(validateRemoteIntent("transport", { action: "seek" })).toBeNull();
  });

  test("game numbers are 1 or 2", () => {
    expect(validateRemoteIntent("start_game", { game: 2 })?.args).toEqual({ game: 2 });
    expect(validateRemoteIntent("intro", { game: 1 })?.args).toEqual({ game: 1 });
    expect(validateRemoteIntent("start_game", { game: 3 })).toBeNull();
    expect(validateRemoteIntent("start_game", { game: "1" })).toBeNull();
  });

  test("award checks the team id, label and points", () => {
    expect(validateRemoteIntent("award", { teamId: "team-1", points: 10, label: "Bonus", extra: true })).toEqual({
      action: "award",
      args: { teamId: "team-1", points: 10, label: "Bonus" },
    });
    expect(validateRemoteIntent("award", { teamId: "team-1", points: 0, label: "x" })).toBeNull();
    expect(validateRemoteIntent("award", { teamId: "team-1", points: -5, label: "x" })).toBeNull();
    expect(validateRemoteIntent("award", { teamId: "team-1", points: Number.NaN, label: "x" })).toBeNull();
    expect(validateRemoteIntent("award", { teamId: "team-1", points: Infinity, label: "x" })).toBeNull();
    expect(validateRemoteIntent("award", { teamId: "team-1", points: 1_000_000, label: "x" })).toBeNull();
    expect(validateRemoteIntent("award", { teamId: "", points: 5, label: "x" })).toBeNull();
    expect(validateRemoteIntent("award", { teamId: "t".repeat(500), points: 5, label: "x" })).toBeNull();
    expect(validateRemoteIntent("award", { teamId: "t", points: 5, label: "l".repeat(500) })).toBeNull();
    expect(validateRemoteIntent("award", { teamId: "t", points: 5 })).toBeNull();
  });

  test("add_team and remove_team cap their strings", () => {
    expect(validateRemoteIntent("add_team", { name: "  The Quizzards " })?.args).toEqual({ name: "The Quizzards" });
    expect(validateRemoteIntent("add_team", { name: "   " })).toBeNull();
    expect(validateRemoteIntent("add_team", { name: "n".repeat(81) })).toBeNull();
    expect(validateRemoteIntent("add_team", { name: { a: 1 } })).toBeNull();
    expect(validateRemoteIntent("remove_team", { teamId: "team-9" })?.args).toEqual({ teamId: "team-9" });
    expect(validateRemoteIntent("remove_team", {})).toBeNull();
  });

  test("handover only comes from a laptop", () => {
    expect(validateRemoteIntent("handover", { kind: "laptop" })).toEqual({ action: "handover", args: { kind: "laptop" } });
    expect(validateRemoteIntent("handover", { kind: "phone" })).toBeNull();
    expect(validateRemoteIntent("handover", {})).toBeNull();
  });
});
