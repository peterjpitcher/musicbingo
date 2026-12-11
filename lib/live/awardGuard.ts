/**
 * The repeat guard for Award Points (Peter, 11 December 2026): on the night
 * two teams each got Full House twice, 46 seconds apart, because the phone
 * gave no sign the first press had landed. The same award to the same team
 * within two minutes now asks before it is given again.
 *
 * Pure, so the modal and the tests share it.
 */

export const REPEAT_AWARD_WINDOW_MS = 120_000;

export type AwardHistory = Record<string, number>;

function key(teamId: string, label: string): string {
  return `${teamId}\u0000${label}`;
}

/** Whether this award was already given to this team in the last two minutes. */
export function isRepeatAward(history: AwardHistory, teamId: string, label: string, now: number): boolean {
  const last = history[key(teamId, label)];
  return typeof last === "number" && now - last >= 0 && now - last < REPEAT_AWARD_WINDOW_MS;
}

/** The history with this award noted, and anything older than the window dropped. */
export function noteAward(history: AwardHistory, teamId: string, label: string, now: number): AwardHistory {
  const next: AwardHistory = {};
  for (const [k, at] of Object.entries(history)) {
    if (now - at < REPEAT_AWARD_WINDOW_MS) next[k] = at;
  }
  next[key(teamId, label)] = now;
  return next;
}
