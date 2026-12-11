import type { HostControlStatus } from "@/lib/live/hostControl";

/**
 * Who runs the show when two consoles are open (Peter, 11 December 2026): a
 * laptop in a cupboard is the engine (a hidden or throttled phone must not
 * be), and the operator's phone is its remote. The roles are automatic:
 *
 *   - a phone (coarse pointer) that finds another console in control is a remote;
 *   - a phone that finds nobody in control, or the holder silent for 30
 *     seconds, runs the show itself, as the console always has;
 *   - a visible laptop that finds a phone in control asks it to hand the show
 *     back (the `handover` request); a laptop never takes control by itself
 *     from another laptop.
 *
 * Pure, so the rules are tested without a browser; the console applies them.
 */

/** The remote warns that the laptop is not answering after this many seconds of silence. */
export const REMOTE_STALE_AFTER_S = 15;

/** A laptop asks for the show back at most this often while another console holds it. */
export const HANDOVER_EVERY_MS = 10_000;

/** After handing the show back, a phone leaves the laptop this long to take it before it would take it back. */
export const HANDOVER_GRACE_MS = 20_000;

/** Whether this console is acting as the phone remote. */
export function isRemoteRole(input: { isPhone: boolean; optedOut: boolean; status: HostControlStatus }): boolean {
  return input.isPhone && !input.optedOut && input.status === "lost";
}

/** The laptop is slow to answer (more than 15 seconds since the server last heard it). */
export function isHolderStale(silentFor: number | null): boolean {
  return silentFor !== null && silentFor > REMOTE_STALE_AFTER_S;
}

/** A remote takes the show over by itself once the hook says a takeover is allowed (30 seconds of silence). */
export function shouldAutoTakeOver(input: {
  remote: boolean;
  takeoverReady: boolean;
  now: number;
  suppressedUntil: number;
}): boolean {
  return input.remote && input.takeoverReady && input.now >= input.suppressedUntil;
}

/** A laptop asks the phone in control to hand the show back, only while it is on screen. */
export function shouldRequestHandover(input: {
  isPhone: boolean;
  status: HostControlStatus;
  visible: boolean;
  now: number;
  lastRequestedAt: number | null;
}): boolean {
  if (input.isPhone || input.status !== "lost" || !input.visible) return false;
  return input.lastRequestedAt === null || input.now - input.lastRequestedAt >= HANDOVER_EVERY_MS;
}

/** The console in control gives way to a handover request only if it is a phone. */
export function shouldHandOver(isPhone: boolean): boolean {
  return isPhone;
}
