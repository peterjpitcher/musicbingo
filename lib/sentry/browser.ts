// The browser's half of error reporting, small enough for every screen. Sentry itself is fetched after
// the first error and not before, so a page with nothing wrong never loads it. Nothing here throws,
// and nothing on a screen waits for it. Does nothing at all in a build without a DSN.
//
// Music Bingo runs on phones with poor signal in a busy pub, so a dropped connection is the normal
// state of things, not a fault: it is never reported, and the report of it could not be sent anyway.
import { getSentrySettings } from './settings';

type Waiting = { error: unknown; handled: boolean };

const MOST_WAITING = 5;
/** Most reports one page load may make, however many errors a poll or reconnect loop throws. */
const MOST_PER_PAGE = 20;
const waiting: Waiting[] = [];
let reported = 0;

// The words browsers, fetch and the realtime socket use when the connection, not the app, failed.
const NO_CONNECTION = new RegExp(
  [
    'Load failed',
    'Failed to fetch',
    'NetworkError',
    'Network request failed',
    'network connection was lost',
    'Internet connection appears to be offline',
    'fetch failed',
    'The operation was aborted',
    'signal is aborted',
    'WebSocket is closed',
    'WebSocket connection to .* failed',
    '(?:realtime|websocket|channel)\\b.*\\b(?:closed|disconnect\\w*|timed? ?out|CHANNEL_ERROR|TIMED_OUT)',
    '\\b(?:CHANNEL_ERROR|TIMED_OUT)\\b',
  ].join('|'),
  'i',
);

// lib/live/signInGuard.ts throws this when a staff route answers 401 or 403 and has already sent the browser
// to sign in or to the waiting screen. It is matched by name and wording, not imported, so that this small
// module does not pull the kit into every page.
const SIGN_IN_ENDED = /^Your sign-in has ended\b/;

function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const { message } = error as { message?: unknown };
    if (typeof message === 'string') return message;
  }
  return '';
}

function isOffline(): boolean {
  try {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  } catch {
    return false;
  }
}

/** True for a fault the person can see and the server already knows, or a dropped connection. */
export function isExpected(error: unknown): boolean {
  if (isOffline()) return true;
  // A dropped connection, whatever it is wrapped in: a string, a Supabase error object, or a cause.
  if (NO_CONNECTION.test(messageOf(error))) return true;
  if (error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
    if (error.name === 'SignInRequiredError' || SIGN_IN_ENDED.test(error.message)) return true;
    const cause = (error as { cause?: unknown }).cause;
    if (cause && cause !== error && NO_CONNECTION.test(messageOf(cause))) return true;
    // A fault on the server, which the server has reported with its real words.
    return 'digest' in error && Boolean(error.digest);
  }
  return false;
}

async function sendWaiting(): Promise<void> {
  try {
    const client = await import('./browser-client');
    for (const { error, handled } of waiting.splice(0)) client.send(error, handled);
  } catch {
    // Not fetched, or it threw: what is waiting goes with the next error.
  }
}

/** `handled` is false for an error nothing caught. */
export function reportBrowserError(error: unknown, handled = true): void {
  try {
    if (!getSentrySettings().enabled || isExpected(error)) return;
    if (reported >= MOST_PER_PAGE) return;
    reported += 1;
    if (waiting.length >= MOST_WAITING) waiting.shift();
    waiting.push({ error, handled });
    void sendWaiting();
  } catch {
    // Reporting is never the page's fault.
  }
}

/** Listens for errors nothing caught. Called once, from instrumentation-client.ts. */
export function startBrowserReporting(): void {
  if (!getSentrySettings().enabled) return;
  addEventListener('error', (event) => {
    // A picture or script that did not load has no error, and neither has another site's script.
    if (event.error) reportBrowserError(event.error, false);
  });
  addEventListener('unhandledrejection', (event) => reportBrowserError(event.reason, false));
}

/** For tests only: forgets what is waiting and the count for this page. */
export function resetBrowserReportingForTests(): void {
  waiting.length = 0;
  reported = 0;
}
