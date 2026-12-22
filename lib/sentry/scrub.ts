// What may leave Music Bingo for Sentry. Every event passes scrubEvent first, in the browser and on the
// server. Pure, so each rule is tested on its own (scrub.test.ts).
//
// What is secret here: the signed host and TV links (/api/sessions/<id>/authorize?role=host&token=v2...,
// /api/display/<id>/authorize?token=v2...), the token itself (v2.<role>.<session>.<generation>.<expiry>.
// <nonce>.<signature>), the per-game access cookie names, the session id in /host/<id>, /display/<id>,
// /api/sessions/<id>/..., /api/display/<id>/snapshot, /tv?session=<id> and in the browser storage keys
// (music-bingo-*:<id>), the older session-<time>-<hex> id, the TV pairing code, the invite and reset
// tokens, JWTs and Supabase keys, and contact details. Spotify is secret too: the code and state on
// /api/spotify/callback, access and refresh tokens, the client id and secret, a device id, a playlist id
// and the owner of a playlist (/v1/users/<id>, spotify:user:<id>, open.spotify.com/user/<id>). Player
// and team names and phone numbers are kept out by key name and by shape. Free text cannot be proved
// clean, so this is a net under the kit's redacting logger, not leave to log such things. The query
// string and fragment of any address are removed whole, and every uuid is hidden: in this app a uuid is
// a session or a venue, which anyone could use to read a live game.
import type { Breadcrumb, ErrorEvent } from '@sentry/nextjs';

const REDACTED = '[redacted]';

// A uuid is a game (session) or a venue.
const UUID = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
// 32 hex characters (a Spotify client id or secret) and 40 (a Spotify device id).
const HEX_TOKEN = /(?<![\w-])(?:[0-9a-f]{40}|[0-9a-f]{32})(?![\w-])/gi;
// The signed host or TV link token: v2.<role>.<session>.<generation>.<expiry>.<nonce>.<signature>.
const LINK_TOKEN = /(?<![\w-])v\d+\.(?:host|display)\.[\w.-]+/g;
// The per-game cookie a link sets: music_bingo_access_<role>_<hash of the session>.
const ACCESS_COOKIE = /(?<![\w-])music_bingo_access_[\w-]+/g;
// The id a game got where the browser had no randomUUID, and the browser storage keys built on a game's id.
const FALLBACK_SESSION_ID = /(?<![\w-])session-\d{10,}-[0-9a-f]{4,}/gi;
const STORAGE_KEY = /(?<![\w-])(music-bingo-[a-z0-9-]+):[^\s"'<>)]+/g;
// A Spotify playlist or user in an address, a URI or a link, and the id of a device.
const SPOTIFY_PATH =
  /(\/api\/spotify\/playlist(?:-tracks)?\/|\/v1\/(?:users|playlists)\/|open\.spotify\.com\/(?:user|playlist)\/|spotify:(?:user|playlist):)[^\s/?#"'<>)]+/gi;
// The 6-digit code a TV shows to pair, and the join or pairing code words round one.
const PAIRING_CODE = /\b((?:tv[ _-]?)?(?:pair(?:ing)?|join)[ _-]?code\b[^\w\n]{0,4})[A-Za-z0-9-]{4,12}/gi;
// Postgres quotes the row it refused: Key (email)=(a@b.test), Failing row contains (...), and
// invalid input syntax for type uuid: "the value". Names and enquiry words are in there.
const DB_KEY_VALUE = /\bKey \([^)]*\)=\([^)]*\)/g;
const DB_FAILING_ROW = /\bFailing row contains \(.*\)/g;
// JSON.parse quotes the start of the text it could not read: Unexpected token 'a', "text..." is not valid JSON.
const JSON_SNIPPET = /(\bUnexpected token [^,\n]*, )"[^"]*"( is not valid JSON)/g;
const DB_BAD_INPUT = /(\binvalid input (?:syntax|value) for [^:"\n]*: )"[^"]*"/g;

// The query string and fragment of any address: nothing in one is needed to find a fault.
const ADDRESS_QUERY = /((?:https?:\/\/[^\s"'<>?#]+|\/[\w\-/.[\]:]+))[?#][^\s"'<>)]*/gi;
// postgres://user:password@host, and the same in any other address.
const ADDRESS_LOGIN = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
// code=..., state=... and the like left in text with no address round them. Only these exact names, so
// that error_code=190 is kept.
const SECRET_PAIR =
  /(?<![A-Za-z0-9_])((?:oauth_|auth_|access_|refresh_|id_|client_|app_|host_|display_)?(?:code|state|token|token_hash|secret|signature|password)|sig|api_?key|apikey|x-amz-signature|device_?id|playlist_?id)=[^&\s"'<>]+/gi;
const BEARER = /\bBearer\s+[\w.~+/=-]+/gi;
const JWT = /\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g;
// Meta and Facebook user, page and app tokens (EAA...), Instagram tokens (IG...).
const META_TOKEN = /(?<![\w-])(?:EAA|IG)[A-Za-z0-9_-]{16,}/g;
const STRIPE_KEY = /(?<![\w-])(?:[sprc]k|whsec)_(?:live_|test_)?[A-Za-z0-9]{8,}/g;
const STRIPE_CLIENT_SECRET = /(?<![\w-])(?:pi|seti|cs)_[A-Za-z0-9_]+?_secret_[A-Za-z0-9_]+/g;
const OPENAI_KEY = /(?<![\w-])sk-[A-Za-z0-9_-]{16,}/g;
const SUPABASE_KEY =
  /(?<![\w-])(?:sbp_[A-Za-z0-9]{16,}|sb_(?:secret|publishable)_[A-Za-z0-9_-]{10,})/g;
const RESEND_KEY = /(?<![\w-])re_[A-Za-z0-9_]{16,}/g;
const EMAIL = /[\w.%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const UK_PHONE = /(?<![\w.+-])(?:(?:\+|00)44[\s-]?\(?0?\)?|0)(?:[\s-]?\d){9,10}(?![\w-])/g;
const WORLD_PHONE = /(?<![\w.+-])\+\d(?:[\s-]?\d){7,14}(?![\w-])/g;
const CARD_NUMBER = /(?<![\w.-])\d(?:[ -]?\d){12,18}(?![\w-])/g;
// Any other token, signature or hash.
const LONG_SECRET = /(?<![\w-])[A-Za-z0-9_-]{40,}(?![\w-])/g;

const SECRET_KEY =
  /(^|[_\-.])(name|email|phone|mobile|password|passwd|secret|token|authorization|cookies?|api[_-]?key|signature|hash|card|address|postcode|body|jwt|bearer|credentials?|pin|team|player|owner|display[_-]?name|playlist[_-]?(id|owner)|user[_-]?id|join|pairing)([_\-.]|$)|(name|email|phone|token|secret|password|key|hash|cookie|signature|jwt)$|device[_-]?(id|pin)|session[_-]?id|(oauth|auth)[_-]?(code|state)$/i;
const MOST_DEPTH = 6;

/** Free text with every address query, token, key, number and contact detail taken out. */
export function scrubText(text: string): string {
  return text
    .replace(DB_FAILING_ROW, 'Failing row contains ([redacted])')
    .replace(JSON_SNIPPET, `$1"${REDACTED}"$2`)
    .replace(DB_KEY_VALUE, 'Key ([redacted])')
    .replace(DB_BAD_INPUT, `$1"${REDACTED}"`)
    .replace(LINK_TOKEN, REDACTED)
    .replace(ACCESS_COOKIE, REDACTED)
    .replace(STORAGE_KEY, `$1:${REDACTED}`)
    .replace(FALLBACK_SESSION_ID, '[id]')
    .replace(SPOTIFY_PATH, `$1${REDACTED}`)
    .replace(PAIRING_CODE, `$1${REDACTED}`)
    .replace(ADDRESS_LOGIN, `$1${REDACTED}@`)
    .replace(ADDRESS_QUERY, '$1')
    .replace(SECRET_PAIR, `$1=${REDACTED}`)
    .replace(BEARER, `Bearer ${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(META_TOKEN, REDACTED)
    .replace(STRIPE_CLIENT_SECRET, REDACTED)
    .replace(STRIPE_KEY, REDACTED)
    .replace(OPENAI_KEY, REDACTED)
    .replace(SUPABASE_KEY, REDACTED)
    .replace(RESEND_KEY, REDACTED)
    .replace(EMAIL, '[email]')
    .replace(UK_PHONE, '[phone]')
    .replace(WORLD_PHONE, '[phone]')
    .replace(CARD_NUMBER, '[number]')
    .replace(UUID, '[id]')
    .replace(HEX_TOKEN, REDACTED)
    .replace(LONG_SECRET, REDACTED);
}

// Sentry's own context fields whose names end in "name" and say what is running, not who.
const PLAIN_NAMES = new Set(['name', 'kernel_name', 'server_name']);

function scrubValue(value: unknown, depth: number, key = ''): unknown {
  if (value === null || value === undefined) return value;
  if (SECRET_KEY.test(key) && !PLAIN_NAMES.has(key)) return REDACTED;
  if (typeof value === 'string') return scrubText(value);
  if (typeof value !== 'object') return value;
  if (depth >= MOST_DEPTH) return '[too deep]';
  if (Array.isArray(value)) return value.map((each) => scrubValue(each, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([name, each]) => [
      name,
      scrubValue(each, depth + 1, name),
    ])
  );
}

/** Anything a caller may hand to Sentry as extra data: nothing in it is trusted. */
export function scrubRecord<T extends object>(record: T): T {
  return scrubValue(record, 0) as T;
}

const KEPT_BREADCRUMBS = new Set(['navigation', 'fetch', 'xhr', 'http']);
const KEPT_BREADCRUMB_DATA = ['method', 'status_code', 'url', 'from', 'to'];

/** Only where the browser or server went, never what was pressed or typed. Console lines go too. */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  if (!KEPT_BREADCRUMBS.has(breadcrumb.category ?? '')) return null;
  const { category, type, level, timestamp, data } = breadcrumb;
  const kept = Object.entries(data ?? {}).filter(([name]) => KEPT_BREADCRUMB_DATA.includes(name));
  return { category, type, level, timestamp, data: scrubRecord(Object.fromEntries(kept)) };
}

const TRACE_ID = /^[0-9a-f]{16,32}$/;

/**
 * Contexts are scrubbed like any extra data, except the trace ids: they are random hex that Sentry made,
 * the 32-character one looks like a token to the rules above, and a trace context with its ids hidden is
 * not valid. Kept only when they are plain lowercase hex, so nothing else can ride in them.
 */
function scrubContexts(contexts: NonNullable<ErrorEvent['contexts']>): NonNullable<ErrorEvent['contexts']> {
  const scrubbed = scrubRecord(contexts);
  const trace = contexts.trace as Record<string, unknown> | undefined;
  if (!trace || typeof scrubbed.trace !== 'object' || scrubbed.trace === null) return scrubbed;
  const kept: Record<string, unknown> = { ...scrubbed.trace };
  for (const id of ['trace_id', 'span_id', 'parent_span_id']) {
    const value = trace[id];
    if (typeof value === 'string' && TRACE_ID.test(value)) kept[id] = value;
  }
  return { ...scrubbed, trace: kept as typeof scrubbed.trace };
}

/**
 * True when text still holds something scrubText would have taken out of an address: a uuid, a signed
 * host or TV link token, an access cookie name or the older session id. The monitoring route refuses a
 * report that does (the browser's scrubber failed, so it goes no further). Sentry's own ids are hex with
 * no dashes and are not caught.
 */
export function holdsLiveAddress(text: string): boolean {
  return (
    new RegExp(UUID.source, 'i').test(text) ||
    new RegExp(LINK_TOKEN.source).test(text) ||
    new RegExp(ACCESS_COOKIE.source).test(text) ||
    new RegExp(FALLBACK_SESSION_ID.source, 'i').test(text)
  );
}

/** The event as it may be sent. The event given is not changed. */
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  const next: ErrorEvent = { ...event };

  if (next.request) {
    // The address and the kind of browser. Never a cookie, a body, a query or any other header.
    const agent = Object.entries(next.request.headers ?? {}).find(
      ([name]) => name.toLowerCase() === 'user-agent'
    );
    next.request = {
      ...(next.request.method ? { method: next.request.method } : {}),
      ...(next.request.url ? { url: scrubText(next.request.url) } : {}),
      ...(agent ? { headers: { 'User-Agent': agent[1] } } : {}),
    };
  }
  if (next.message) next.message = scrubText(next.message);
  if (next.logentry) next.logentry = { message: scrubText(next.logentry.message ?? '') };
  if (next.transaction) next.transaction = scrubText(next.transaction);
  if (next.exception?.values) {
    next.exception = {
      values: next.exception.values.map((value) => ({
        ...value,
        ...(value.value ? { value: scrubText(value.value) } : {}),
        ...(value.stacktrace?.frames
          ? {
              stacktrace: {
                ...value.stacktrace,
                frames: value.stacktrace.frames.map((frame) => ({
                  ...frame,
                  vars: undefined,
                  ...(frame.filename ? { filename: scrubText(frame.filename) } : {}),
                  ...(frame.abs_path ? { abs_path: scrubText(frame.abs_path) } : {}),
                })),
              },
            }
          : {}),
      })),
    };
  }
  if (next.breadcrumbs) {
    next.breadcrumbs = next.breadcrumbs.map(scrubBreadcrumb).filter((each) => each !== null);
  }
  if (next.extra) next.extra = scrubRecord(next.extra);
  if (next.contexts) next.contexts = scrubContexts(next.contexts);
  if (next.tags) next.tags = scrubRecord(next.tags);
  // No user at all: nobody signs in to be named, and an id here could only be a session or a device.
  next.user = undefined;
  return next;
}
