import { RUN_OF_SHOW, type ScreenId } from "@/lib/live/runOfShow";
import { MAX_TEAM_SCORE } from "@/lib/live/types";

/**
 * The phone remote (Peter, 11 December 2026): the show buttons a phone may
 * press on the console that holds control. Each is queued in the database as
 * an action name and small JSON arguments, and the console in control runs the
 * same handler its own button would. Nothing else can be queued, and every
 * argument is checked here on the way in and again on the way out, so a
 * hand-made request cannot run anything the console's buttons cannot.
 *
 * Pure, so the routes, the console and the tests share one definition.
 */

export type RemoteArgs = Record<string, string | number | boolean>;

const MAX_TEXT = 80;
const MAX_ID = 120;

const SCREEN_IDS = new Set<string>(RUN_OF_SHOW.map((step) => step.id));
const TRANSPORT = new Set(["pause", "resume", "next", "previous"]);

type Validator = (input: Record<string, unknown>) => RemoteArgs | null;

const none: Validator = () => ({});

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= max ? trimmed : null;
}

function game(value: unknown): 1 | 2 | null {
  return value === 1 || value === 2 ? value : null;
}

const VALIDATORS = {
  step_screen: (input) => (input.delta === 1 || input.delta === -1 ? { delta: input.delta } : null),
  goto_screen: (input) => {
    const screenId = text(input.screenId, 40);
    return screenId && SCREEN_IDS.has(screenId) ? { screenId } : null;
  },
  transport: (input) => {
    const action = text(input.action, 16);
    return action && TRANSPORT.has(action) ? { action } : null;
  },
  welcome_intro: none,
  pre_show: none,
  toggle_free: none,
  extend: none,
  skip_30: none,
  restart: none,
  intro: (input) => {
    const n = game(input.game);
    return n ? { game: n } : null;
  },
  start_game: (input) => {
    const n = game(input.game);
    return n ? { game: n } : null;
  },
  break: none,
  resume_break: none,
  resume_game: none,
  claim: none,
  back_to_game: none,
  end_session: none,
  reset_lobby: none,
  award: (input) => {
    const teamId = text(input.teamId, MAX_ID);
    const label = text(input.label, MAX_TEXT);
    const points = input.points;
    if (!teamId || !label) return null;
    if (typeof points !== "number" || !Number.isFinite(points) || points < 1 || points > MAX_TEAM_SCORE) return null;
    return { teamId, points: Math.round(points), label };
  },
  add_team: (input) => {
    const name = text(input.name, MAX_TEXT);
    return name ? { name } : null;
  },
  remove_team: (input) => {
    const teamId = text(input.teamId, MAX_ID);
    return teamId ? { teamId } : null;
  },
  // A visible laptop asking the phone that runs the show to hand it back.
  handover: (input) => (input.kind === "laptop" ? { kind: "laptop" } : null),
} satisfies Record<string, Validator>;

export type RemoteAction = keyof typeof VALIDATORS;

export const REMOTE_ACTIONS = Object.keys(VALIDATORS) as RemoteAction[];

export function isRemoteAction(name: unknown): name is RemoteAction {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(VALIDATORS, name);
}

/**
 * The cleaned arguments for an action (unknown keys dropped, strings capped,
 * numbers bounded), or null when the action is not allowed or an argument is
 * wrong. Never throws.
 */
export function validateRemoteIntent(action: unknown, args: unknown): { action: RemoteAction; args: RemoteArgs } | null {
  if (!isRemoteAction(action)) return null;
  if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) return null;
  const clean = VALIDATORS[action]((args ?? {}) as Record<string, unknown>);
  return clean ? { action, args: clean } : null;
}

/** The screen ids a remote may jump to (the run of show). */
export function isRemoteScreenId(value: string): value is ScreenId {
  return SCREEN_IDS.has(value);
}
