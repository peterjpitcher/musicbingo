// The real Sentry package, with what it would send caught on the way out.
import http from 'node:http';
import https from 'node:https';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fetched = vi.hoisted(() => [] as string[]);
vi.mock('./settings', () => ({
  getSentrySettings: () => ({
    enabled: true,
    dsn: 'https://abc123@127.0.0.1:9/1',
    environment: 'test',
    release: 'made-up-commit',
  }),
}));

import * as Sentry from '@sentry/nextjs';
import type { ErrorEvent } from '@sentry/nextjs';
import { captureRequestError, isExpected, startServerReporting } from './server';

const LONG = 'Zk3fixtureTokenThatIsFortyThreeCharacters-_';
// A game's id, the signed host link token, a Spotify device id and a playlist id, as the app and Spotify
// issue them. Sentry sends a few lines of source beside each stack frame, which would include this file,
// so the fixtures are built here and the lines that use them name only the constants.
const SESSION = ['0b7d1c52', '8e3a', '4f6b', '9c1d', '5a2e7f8b3c40'].join('-');
const LINK = ['v2', 'host', SESSION, '3', '1900000000', 'Qm9ub25jZUZpeHR1cmU', 'c2lnbmF0dXJlRml4dHVyZUhlcmU'].join('.');
const DEVICE = ['9f8e7d6c5b4a39281706', 'f5e4d3c2b1a098765432'].join('');
const PLAYLIST = ['37i9dQZF1DX', 'cBWIGoYBM5M'].join('');
const OWNER = ['fixture', 'spotifyowner'].join('_');
const EMAIL = ['a.host', 'example.test'].join('@');
const PATH = ['/host', SESSION].join('/');
const TV = ['/display', SESSION].join('/');
const NAME = ['Zed', 'Fixturename'].join('');
const ROW = ['Key (name)', `(${NAME})`].join('=');

// Sentry's server transport sends with node's https.request. Both are replaced by something that refuses,
// so that no test can reach any network, not even the unused address in the fake DSN.
const blocked = vi.hoisted(() => [] as unknown[]);
function refuse(...args: unknown[]): never {
  blocked.push(args[0]);
  throw new Error('no network in tests');
}

beforeAll(() => {
  vi.spyOn(https, 'request').mockImplementation(refuse as never);
  vi.spyOn(http, 'request').mockImplementation(refuse as never);
  // Next prints what it logs: keep the test output clean.
  for (const method of ['error', 'warn', 'log'] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
  startServerReporting();
  Sentry.getClient()?.on(
    'beforeEnvelope',
    (envelope) => void fetched.push(JSON.stringify(envelope))
  );
});
beforeEach(() => {
  fetched.length = 0;
});
afterAll(async () => {
  await Sentry.close(100);
  vi.restoreAllMocks();
});

async function sent(): Promise<string> {
  await vi.waitFor(() => expect(fetched.length).toBeGreaterThan(0));
  return fetched.join('\n');
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
const context = {
  routerKind: 'App Router',
  routePath: '/host/[sessionId]',
  routeType: 'render',
} as const;

describe('startServerReporting', () => {
  it('should not watch requests, queries or timings, and should watch console errors', () => {
    const client = Sentry.getClient();
    for (const name of ['Http', 'NodeFetch', 'Console', 'Postgres', 'PostgresJs']) {
      expect(client?.getIntegrationByName(name), name).toBeUndefined();
    }
    expect(client?.getIntegrationByName('LinkedErrors')).toBeDefined();
    expect(client?.getIntegrationByName('CaptureConsole')).toBeDefined();
    expect(client?.getIntegrationByName('LocalVariables')).toBeUndefined();
    expect(client?.getOptions().dataCollection).toMatchObject({
      cookies: false,
      httpBodies: [],
      stackFrameVariables: false,
      userInfo: false,
    });
    expect(client?.getOptions().tracesSampleRate).toBeUndefined();
  });

  it('should send a direct console.error, scrubbed, whatever is passed with it', async () => {
    console.error(`[action:api:sessions:get] failed for ${EMAIL} at ${PATH}?token=${LINK}`, {
      token: LONG,
      detail: `x ${LONG}`,
      details: ROW,
      team_name: NAME,
      device_id: DEVICE,
    });

    const event = await sent();
    expect(event).toContain('failed for');
    for (const secret of [LONG, EMAIL, SESSION, LINK, DEVICE, NAME]) {
      expect(event).not.toContain(secret);
    }
  });

  it('should send a Spotify failure with no token, device, playlist or owner in it', async () => {
    console.error(
      `[spotify-live] command crashed ${JSON.stringify({
        action: 'play',
        message: `Spotify said no for device ${DEVICE} on /v1/playlists/${PLAYLIST}/tracks, owner spotify:user:${OWNER}, refresh ${LONG}`,
      })}`
    );

    const event = await sent();
    expect(event).toContain('command crashed');
    for (const secret of [DEVICE, PLAYLIST, OWNER, LONG]) expect(event).not.toContain(secret);
  });

  it('should send an Error given to console.error with its words, and no session or name in it', async () => {
    console.error('[music-bingo] pack not stored', new Error(`insert failed for ${TV} ${ROW}`));

    const event = await sent();
    expect(event).toContain('insert failed');
    for (const secret of [SESSION, NAME]) expect(event).not.toContain(secret);
  });

  it('should send a thrown page error with no session, token or name in any address, header or context', async () => {
    captureRequestError(
      new Error(`page fault at ${PATH}`),
      {
        path: `${PATH}?token=${LINK}&name=${NAME}&device_id=${DEVICE}`,
        method: 'GET',
        headers: {
          cookie: LONG,
          'next-url': PATH,
          referer: `https://x.example.invalid${TV}?token=${LINK}`,
        },
      },
      context
    );

    const event = await sent();
    expect(event).toContain('page fault');
    expect(event).toContain('/host/');
    for (const secret of [SESSION, LINK, DEVICE, NAME, LONG]) expect(event).not.toContain(secret);
  });

  it('should send one report when the same error is thrown and also printed by Next', async () => {
    const error = new Error('thrown and printed once');
    captureRequestError(error, { path: '/host', method: 'GET', headers: {} }, context);
    console.error(error);
    console.error('Next printed it:', error);
    await settle();

    expect(fetched.filter((envelope) => envelope.includes('thrown and printed once')).length).toBe(1);
  });

  it('should send one report when Next prints an error before the same error is captured', async () => {
    const error = new Error('printed then thrown');
    console.error(error);
    captureRequestError(error, { path: '/prep', method: 'POST', headers: {} }, context);
    await settle();

    expect(fetched.filter((envelope) => envelope.includes('printed then thrown')).length).toBe(1);
  });

  it('should send one report when the same words are logged twice in a row, as a failing store does', async () => {
    console.error('[music-bingo] store failed', new Error('logged twice'));
    console.error('[music-bingo] store failed', new Error('logged twice'));
    await settle();

    expect(fetched.filter((envelope) => envelope.includes('logged twice')).length).toBe(1);
  });

  it('should not send a deliberate refusal: a sign-in with no CAPTCHA', async () => {
    console.error('[action:auth:HIGH:captcha_bypass_detected]', { message: 'refusal one' });
    console.error('[action:auth:high:captcha_bypass_detected]', { message: 'refusal two' });
    await settle();

    expect(fetched.filter((envelope) => /refusal (one|two)/.test(envelope))).toEqual([]);
  });

  it('should send one report, not two, when /api/generate fails: the kit line and its own plain line', async () => {
    const failure = new Error('pdf layout failed');
    console.error('[action:api:generate:post]', { message: failure.message });
    console.error('[music-bingo] /api/generate failed:', failure.stack ?? failure.message);
    await settle();

    expect(fetched.filter((envelope) => envelope.includes('pdf layout failed')).length).toBe(1);
    expect(fetched.join('\n')).toContain('api:generate:post');
  });

  it('should still send a real fault from the same kit logger', async () => {
    console.error('[action:api:display-snapshot:get]', { message: 'a real fault' });
    expect(await sent()).toContain('a real fault');
  });

  it('should not send a redirect or not-found that reached onRequestError', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' });
    const missing = Object.assign(new Error('NEXT_HTTP_ERROR_FALLBACK;404'), { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' });
    captureRequestError(redirect, { path: '/host', method: 'GET', headers: {} }, context);
    captureRequestError(missing, { path: '/nope', method: 'GET', headers: {} }, context);
    await settle();
    expect(fetched).toEqual([]);
  });

  it('should send two different faults from one scope as two reports, each named by its own words and scrubbed', async () => {
    console.error('[api:sessions:get]', { message: `first fault for ${EMAIL}`, code: 'PGRST301' });
    console.error('[api:sessions:get]', { message: `second fault at ${PATH}`, code: '57014' });
    await vi.waitFor(() => expect(fetched.filter((envelope) => /first fault|second fault/.test(envelope)).length).toBe(2));

    const all = fetched.join('\n');
    expect(all).toContain('[api:sessions:get] first fault for [email] (PGRST301)');
    expect(all).toContain('[api:sessions:get] second fault at /host/[id] (57014)');
    expect(all).not.toContain('[object Object]');
    for (const secret of [EMAIL, SESSION]) expect(all).not.toContain(secret);
  });

  it('should neither throw nor stop the app when Sentry cannot be reached', async () => {
    blocked.length = 0;
    expect(() => console.error('[action:api:sessions:get]', { message: 'sentry is down one' })).not.toThrow();
    expect(() => captureRequestError(new Error('sentry is down two'), { path: '/host', method: 'GET', headers: {} }, context)).not.toThrow();
    await settle();
    // The transport did try, and the refusal stayed inside Sentry.
    expect(blocked.length).toBeGreaterThan(0);
  });
});

// Built by hand for the two places the words can arrive, then once through the real console capture.
const LOADER_NOTICE =
  '(node:8) ExperimentalWarning: vm.USE_MAIN_CONTEXT_DEFAULT_LOADER is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)';
const OTHER_NOTICE = '(node:8) ExperimentalWarning: a made-up feature is experimental';

function nodeEvent(text: { message?: string; value?: string }, mechanism = 'auto.core.capture_console'): ErrorEvent {
  return {
    type: undefined,
    platform: 'node',
    message: text.message,
    exception: { values: [{ value: text.value, mechanism: { type: mechanism } }] },
  };
}

describe("Node's start-up loader notice", () => {
  it('should drop the notice from console capture when it is in the message', () => {
    expect(isExpected(nodeEvent({ message: LOADER_NOTICE }))).toBe(true);
  });

  it('should drop the notice from console capture when it is in the exception value', () => {
    expect(isExpected(nodeEvent({ value: LOADER_NOTICE }))).toBe(true);
  });

  it('should keep another ExperimentalWarning', () => {
    expect(isExpected(nodeEvent({ message: OTHER_NOTICE, value: OTHER_NOTICE }))).toBe(false);
  });

  it('should keep the same text when it did not come from console capture', () => {
    expect(isExpected(nodeEvent({ message: LOADER_NOTICE, value: LOADER_NOTICE }, 'generic'))).toBe(false);
  });

  it('should not send the notice when it is printed to the console, and should still send another warning', async () => {
    console.error(LOADER_NOTICE);
    console.error(OTHER_NOTICE);
    const event = await sent();
    await settle();

    expect(event).toContain('a made-up feature');
    expect(fetched).toHaveLength(1);
  });
});
