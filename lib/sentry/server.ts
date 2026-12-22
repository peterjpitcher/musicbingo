// Sentry on the server. Loaded only by instrumentation.ts, and only when a DSN is set. Server only.
import * as Sentry from '@sentry/nextjs';
import type { ErrorEvent } from '@sentry/nextjs';
import { after } from 'next/server';
import { sentryOptions } from './options';

const FLUSH_MS = 2_000;

// Sentry's other parts watch every request, query and fetch to time them. A live game wants none of that
// wrapped round a poll or a Spotify command. CaptureConsole is added below, not kept from the defaults.
const KEPT_INTEGRATIONS = new Set([
  'InboundFilters',
  'EventFilters',
  'FunctionToString',
  'LinkedErrors',
  'Dedupe',
  'ContextLines',
  'Context',
  'OnUncaughtException',
  'OnUnhandledRejection',
]);

// The app saying no on purpose. It is still in the server log (and in app_errors where the sink is set);
// only Sentry is spared the noise.
//   - a sign-in with no CAPTCHA token (auth:HIGH:captcha_bypass_detected, raised by lib/auth/server.ts):
//     a bot or a refused attempt.
//   - the plain line app/api/generate/route.ts writes after it has called reportError for the same fault:
//     the reportError line (with its own scope) is the one sent, so the fault is not reported twice.
// Nothing else is listed: the control lock, the Spotify refusals (no active device, Premium needed) and
// a signed-out poll answer with a status and never reach console.error.
const EXPECTED_ACTIONS = new Set(['auth:high:captcha_bypass_detected']);
const DUPLICATE_LINES = new Set(['[music-bingo] /api/generate failed:']);
// reportError and the kit write console.error('[action:<scope>]', { message }), which Sentry joins
// into one message and keeps the pieces of in extra.arguments.
const ACTION_LEAD = /^\[action:([^\]]+)\]/;

// Node writes this one notice to stderr on a cold start, and it arrives as an error. Nothing is wrong and
// nothing here can act on it. Only this exact notice, and only off the console: any other ExperimentalWarning,
// and the same words thrown as an error, are still sent.
const NODE_LOADER_NOTICE =
  /^\(node:\d+\) ExperimentalWarning: vm\.USE_MAIN_CONTEXT_DEFAULT_LOADER is an experimental feature and might change at any time(?:\n|$)/;

function isNodeLoaderNotice(event: ErrorEvent): boolean {
  const first = event.exception?.values?.[0];
  if (event.platform !== 'node' || first?.mechanism?.type !== 'auto.core.capture_console') return false;
  return [event.message, first.value].some((text) => NODE_LOADER_NOTICE.test(text ?? ''));
}

export function isExpected(event: ErrorEvent): boolean {
  if (isNodeLoaderNotice(event)) return true;
  const args = event.extra?.arguments;
  const lead = Array.isArray(args) && typeof args[0] === 'string' ? args[0] : (event.logentry?.message ?? event.message ?? '');
  const scope = ACTION_LEAD.exec(lead)?.[1]?.toLowerCase();
  if (scope !== undefined && EXPECTED_ACTIONS.has(scope)) return true;
  return DUPLICATE_LINES.has(lead.trim());
}

// console.error('[scope]', { message, code }), the shape reportError and the kit write, reaches Sentry as the
// text "[scope] [object Object]", so two different faults from one scope would be one report. They are named
// by their own words here, before scrubbing, which then removes anything private from the name.
const SCOPE_ONLY = /^\[[^\]\s]+\]$/;

export function nameConsoleFault(event: ErrorEvent): ErrorEvent {
  const args = event.extra?.arguments;
  if (!Array.isArray(args) || typeof args[0] !== 'string' || !SCOPE_ONLY.test(args[0].trim())) return event;
  const detail = args[1] as { message?: unknown; code?: unknown } | null | undefined;
  if (!detail || typeof detail !== 'object' || typeof detail.message !== 'string' || detail.message === '') return event;
  const code = typeof detail.code === 'string' && detail.code !== '' ? ` (${detail.code})` : '';
  const name = `${args[0].trim()} ${detail.message}${code}`;
  const next: ErrorEvent = { ...event, message: name };
  if (next.logentry) next.logentry = { ...next.logentry, message: name };
  const values = next.exception?.values;
  if (values && values.length > 0) {
    next.exception = { ...next.exception, values: values.map((each, index) => (index === values.length - 1 ? { ...each, value: name } : each)) };
  }
  return next;
}

/** Next's own control flow (a redirect, a not-found) reaches onRequestError in some versions: never a fault. */
const CONTROL_FLOW = /^(?:NEXT_REDIRECT|NEXT_NOT_FOUND|NEXT_HTTP_ERROR_FALLBACK)/;

function isControlFlow(error: unknown): boolean {
  const digest = (error as { digest?: unknown } | null)?.digest;
  return typeof digest === 'string' && CONTROL_FLOW.test(digest);
}

/** A server may be frozen once it has answered, so what is waiting goes first. The answer does not wait. */
function sendAfterAnswering(): void {
  try {
    after(async () => {
      await Sentry.flush(FLUSH_MS);
    });
  } catch {
    // Not inside a request: Sentry sends in its own time.
  }
}

export function startServerReporting(): void {
  const options = sentryOptions();
  Sentry.init({
    ...options,
    beforeSend(event) {
      if (isExpected(event)) return null;
      const kept = options.beforeSend(nameConsoleFault(event));
      // Here, so that a direct console.error and a thrown error are both sent in time.
      if (kept) sendAfterAnswering();
      return kept;
    },
    enableOpenTelemetrySetup: false,
    integrations: (defaults) => [
      ...defaults.filter(({ name }) => KEPT_INTEGRATIONS.has(name)),
      // The app's console.error lines, and the kit's reportError, which writes one, reach Sentry here. The
      // same Error object is never sent twice (Sentry marks one it has captured), so a thrown error that
      // Next also prints to the console is reported once.
      Sentry.captureConsoleIntegration({ levels: ['error'] }),
    ],
  });
}

export const captureRequestError: typeof Sentry.captureRequestError = (error, request, context) => {
  if (isControlFlow(error)) return;
  Sentry.captureRequestError(error, request, context);
};
