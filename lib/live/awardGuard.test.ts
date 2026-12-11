import { describe, expect, it } from "vitest";

import { isRepeatAward, noteAward, REPEAT_AWARD_WINDOW_MS } from "./awardGuard";

describe("award repeat guard", () => {
  const t0 = 1_800_000_000_000;

  it("lets the first award through", () => {
    expect(isRepeatAward({}, "team-a", "Full House", t0)).toBe(false);
  });

  it("flags the same award to the same team within two minutes", () => {
    const history = noteAward({}, "team-a", "Full House", t0);
    expect(isRepeatAward(history, "team-a", "Full House", t0 + 46_000)).toBe(true);
  });

  it("does not flag another team or another award", () => {
    const history = noteAward({}, "team-a", "Full House", t0);
    expect(isRepeatAward(history, "team-b", "Full House", t0 + 1_000)).toBe(false);
    expect(isRepeatAward(history, "team-a", "1 Line", t0 + 1_000)).toBe(false);
  });

  it("lets it through again after two minutes, and forgets old entries", () => {
    const history = noteAward({}, "team-a", "Full House", t0);
    const later = t0 + REPEAT_AWARD_WINDOW_MS;
    expect(isRepeatAward(history, "team-a", "Full House", later)).toBe(false);
    expect(Object.keys(noteAward(history, "team-b", "1 Line", later))).toHaveLength(1);
  });
});
