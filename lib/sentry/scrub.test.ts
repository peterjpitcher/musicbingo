import type { ErrorEvent } from '@sentry/nextjs';
import { describe, expect, it } from 'vitest';
import { holdsLiveAddress, scrubBreadcrumb, scrubEvent, scrubText } from './scrub';

const LONG = 'Zk3fixtureTokenThatIsFortyThreeCharacters-_';
// What the app and Spotify issue, built from parts so no source file holds something that looks like a real
// secret: a game's id (a uuid), the signed host and TV link tokens, the id a game got where the browser had no
// randomUUID, a 40-hex Spotify device id, a 32-hex Spotify client secret, a playlist id and a Spotify user.
const SESSION = ['0b9f6f0e', '1111', '4222', '8333', '444455556666'].join('-');
const LINK = ['v2', 'host', SESSION, '3', '1900000000', 'Qm9ub25jZUZpeHR1cmU', 'c2lnbmF0dXJlRml4dHVyZUhlcmU'].join('.');
const TV_LINK = ['v2', 'display', SESSION, '3', '1900000000', 'Qm9ub25jZUZpeHR1cmU', 'c2lnbmF0dXJlRml4dHVyZUhlcmU'].join('.');
const OLD_ID = ['session', '1766160000000', '1a2b3c4d'].join('-');
const DEVICE = ['9f8e7d6c5b4a39281706', 'f5e4d3c2b1a098765432'].join('');
const SECRET = ['a3f9c2e7d1b84056', '9e2c7a1f3b5d8e40'].join('');
const PLAYLIST = ['37i9dQZF1DX', 'cBWIGoYBM5M'].join('');
const OWNER = ['fixture', 'spotifyowner'].join('_');
const ACCESS = ['BQD', 'fixtureAccessToken'.repeat(8)].join('');
const REFRESH = ['AQC', 'fixtureRefreshToken'.repeat(8)].join('');
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjMifQ', 'c2ln'].join('.');
const event = (fields: Partial<ErrorEvent>): ErrorEvent => ({ type: undefined, ...fields });

describe('scrubText', () => {
  it.each([
    ['/api/preview?secret=hunter22&slug=a', '/api/preview'],
    ['https://x.example.invalid/api/preview?secret=AQD123#_=_', 'https://x.example.invalid/api/preview'],
    ['bad request code=AQDxyz state=1 error_code=190', 'bad request code=[redacted] state=[redacted] error_code=190'],
    ['postgres://app:made-up@db.example.invalid:6543/postgres', 'postgres://[redacted]@db.example.invalid:6543/postgres'],
    ['Authorization: Bearer abc.def-ghi', 'Authorization: Bearer [redacted]'],
    [`session ${JWT} expired`, 'session [redacted] expired'],
    ['supabase sbp_0123456789abcdef0123 and sb_secret_abcdefghij12', 'supabase [redacted] and [redacted]'],
    ['ring 07700 900123 or a.host@example.test', 'ring [phone] or [email]'],
    [`token ${LONG}`, 'token [redacted]'],
  ])('should clean %s', (text, clean) => {
    expect(scrubText(text)).toBe(clean);
  });

  it('should keep the words a fault is found by, and plain paths', () => {
    const text = 'duplicate key value violates unique constraint "sessions_pkey" at /admin and /prep';
    expect(scrubText(text)).toBe(text);
    expect(scrubText('/tv and /host and error code 23505')).toBe('/tv and /host and error code 23505');
  });

  it('should hide a game id, wherever it sits in a sentence', () => {
    expect(scrubText(`bad value ${SESSION} given`)).toBe('bad value [id] given');
    expect(scrubText(`bad value ${OLD_ID} given`)).toBe('bad value [id] given');
  });

  it('should hide the signed host and TV link tokens, whole', () => {
    for (const token of [LINK, TV_LINK]) {
      const cleaned = scrubText(`link ${token} was cancelled`);
      expect(cleaned).toBe('link [redacted] was cancelled');
    }
  });

  it('should hide the per-game access cookie names', () => {
    expect(scrubText('cookie music_bingo_access_display_Ab12Cd34Ef56Gh78Ij90Kl12 not set')).toBe('cookie [redacted] not set');
  });

  it('should hide the browser storage keys built on a game id, and keep the prefix', () => {
    const cleaned = scrubText(
      `Failed to execute 'setItem' on 'Storage': Setting the value of 'music-bingo-live-runtime:${SESSION}' exceeded the quota.`
    );
    expect(cleaned).toContain('music-bingo-live-runtime:[redacted]');
    expect(cleaned).not.toContain(SESSION);
    expect(scrubText(`music-bingo-runtime-sync-queue:${OLD_ID}`)).toBe('music-bingo-runtime-sync-queue:[redacted]');
    expect(scrubText('music-bingo-remote-off:abc')).toBe('music-bingo-remote-off:[redacted]');
    // No id, nothing to hide.
    expect(scrubText('music-bingo-live-sessions-v1 is full')).toBe('music-bingo-live-sessions-v1 is full');
  });

  it('should hide the host console\'s device id and its storage key (lib/live/hostDevice.ts)', () => {
    // A uuid kept in sessionStorage under music-bingo-host-device:<game id>, sent as the x-host-device header.
    const cleaned = scrubText(`Failed to execute 'setItem' on 'Storage': 'music-bingo-host-device:${SESSION}' ${SESSION}`);
    expect(cleaned).not.toContain(SESSION);
    expect(cleaned).toContain('music-bingo-host-device:[redacted]');
    expect(scrubText(`x-host-device: ${SESSION}`)).toBe('x-host-device: [id]');
  });

  it('should hide the TV pairing code and a join code, and keep the rest of the sentence', () => {
    expect(scrubText('pairing code 123456 refused')).toBe('pairing code [redacted] refused');
    expect(scrubText('TV pairing code: ABC-234 expired')).toBe('TV pairing code: [redacted] expired');
    expect(scrubText('join code=K7M2QX not found')).toBe('join code=[redacted] not found');
  });

  it('should hide every Spotify secret and identifier, wherever it sits', () => {
    const text = [
      `Spotify token exchange failed for access ${ACCESS} and refresh ${REFRESH}`,
      `client secret ${SECRET}`,
      `device ${DEVICE} not found`,
      `device_id=${DEVICE}`,
      `playlist_id=${PLAYLIST}`,
      `GET https://api.spotify.com/v1/users/${OWNER}/playlists failed`,
      `GET https://api.spotify.com/v1/playlists/${PLAYLIST}/tracks failed`,
      `see https://open.spotify.com/user/${OWNER} and https://open.spotify.com/playlist/${PLAYLIST}?si=abc`,
      `spotify:user:${OWNER} owns spotify:playlist:${PLAYLIST}`,
      `/api/spotify/playlist/${PLAYLIST}/tracks`,
      `/api/spotify/playlist-tracks/${PLAYLIST}`,
      `/api/spotify/callback?code=${LONG}&state=${SECRET}`,
    ].join('\n');
    const cleaned = scrubText(text);
    for (const secret of [ACCESS, REFRESH, SECRET, DEVICE, PLAYLIST, OWNER, LONG, 'si=abc']) {
      expect(cleaned, secret).not.toContain(secret);
    }
    // The route and the words that say what went wrong are kept.
    expect(cleaned).toContain('/api/spotify/playlist/[redacted]/tracks');
    expect(cleaned).toContain('/api/spotify/callback');
    expect(cleaned).toContain('/v1/users/[redacted]/playlists failed');
    expect(cleaned).toContain('not found');
  });

  it('should take the values Postgres quotes back from a refused row', () => {
    const cleaned = scrubText(
      'duplicate key: Key (name)=(Fixture Venue) already exists. Failing row contains (1, Fixture Venue, a logo). invalid input syntax for type uuid: "Fixture Venue"'
    );
    expect(cleaned).not.toContain('Fixture');
    expect(cleaned).toContain('invalid input syntax for type uuid');
  });

  it('should take the snippet a JSON error quotes, and keep the rest of the message', () => {
    const cleaned = scrubText(`Unexpected token 'W', "We are Fixture Quizzers" is not valid JSON`);
    expect(cleaned).not.toContain('Fixture');
    expect(cleaned).toContain('is not valid JSON');
  });
});

describe('the addresses of the live pages', () => {
  // Every address in the app that carries a game, a link token, a Spotify code or an identifier.
  const ADDRESSES = [
    `/api/sessions/${SESSION}/authorize?role=host&token=${LINK}`,
    `/api/display/${SESSION}/authorize?token=${TV_LINK}`,
    `/api/display/${SESSION}/snapshot`,
    `/api/sessions/${SESSION}/runtime`,
    `/api/sessions/${SESSION}/intents/claim`,
    `/host/${SESSION}`,
    `/display/${SESSION}`,
    `/tv?session=${SESSION}&rehearsal=1`,
    `/prep?session=${SESSION}`,
    `/api/spotify/callback?code=${LONG}&state=${SECRET}`,
    `/api/spotify/live/command?device_id=${DEVICE}`,
    `/api/spotify/playlist/${PLAYLIST}/resolve-missing`,
    `/auth/confirm?token_hash=${LONG}&type=invite`,
    `/invite#t=${SECRET}`,
  ];

  it.each(ADDRESSES)('should take the game, token and codes out of %s', (path) => {
    for (const text of [
      path,
      `https://musicbingo.example.invalid${path}`,
      `GET ${path} failed with 500`,
      `Error: render failed at "${path}"`,
      `wss://x.example.invalid/realtime/v1/websocket?apikey=${JWT}&vsn=1.0.0 closed`,
    ]) {
      const cleaned = scrubText(text);
      for (const secret of [SESSION, LINK, TV_LINK, SECRET, DEVICE, PLAYLIST, LONG, JWT, 'type=invite', 'rehearsal'])
        expect(cleaned, text).not.toContain(secret);
    }
  });

  it('should keep the route, so the fault can be found', () => {
    expect(scrubText(`/api/sessions/${SESSION}/authorize?role=host&token=${LINK}`)).toBe('/api/sessions/[id]/authorize');
    expect(scrubText(`/display/${SESSION}`)).toBe('/display/[id]');
    expect(scrubText(`/tv?session=${SESSION}`)).toBe('/tv');
    expect(scrubText('/host/[sessionId]/state')).toBe('/host/[sessionId]/state');
  });

  it('should be recognised by holdsLiveAddress when it is still in a report, and not otherwise', () => {
    for (const leak of [`/display/${SESSION}`, `x token=${LINK}`, TV_LINK, OLD_ID, 'music_bingo_access_host_abc']) {
      expect(holdsLiveAddress(leak), leak).toBe(true);
    }
    for (const clean of ['/display/[id]', 'event_id ' + SECRET, '/tv', 'not found']) {
      expect(holdsLiveAddress(clean), clean).toBe(false);
    }
    // Repeated calls give the same answer (no regex state is kept).
    expect([holdsLiveAddress(SESSION), holdsLiveAddress(SESSION)]).toEqual([true, true]);
  });
});

describe('scrubBreadcrumb', () => {
  it('should drop a tap, a console line and one with no category', () => {
    expect(scrubBreadcrumb({ category: 'ui.click', message: 'button' })).toBeNull();
    expect(scrubBreadcrumb({ category: 'console', message: 'anything' })).toBeNull();
    expect(scrubBreadcrumb({ message: 'no category' })).toBeNull();
  });

  it('should keep where a request went, with no query, no body and no token', () => {
    const kept = scrubBreadcrumb({
      category: 'fetch',
      message: 'free text',
      data: {
        method: 'GET',
        status_code: 503,
        url: `/api/spotify/live/command?device_id=${DEVICE}&token=${LINK}`,
        request_body: 'secret',
      },
    });
    expect(kept?.data).toEqual({ method: 'GET', status_code: 503, url: '/api/spotify/live/command' });
    expect(kept).not.toHaveProperty('message');
  });

  it('should scrub a navigation to a game', () => {
    const kept = scrubBreadcrumb({ category: 'navigation', data: { from: `/host/${SESSION}`, to: `/display/${SESSION}` } });
    expect(kept?.data).toEqual({ from: '/host/[id]', to: '/display/[id]' });
  });
});

describe('scrubEvent', () => {
  const PATH = `/host/${SESSION}`;

  it('should leave no game, link, Spotify detail, name, contact detail or cookie anywhere in an event', () => {
    const scrubbed = scrubEvent(
      event({
        message: `Link failed ${JWT} at ${PATH}`,
        logentry: { message: `Link ${LONG} at ${PATH}`, params: [LONG, PATH] },
        transaction: `GET ${PATH}`,
        request: {
          method: 'GET',
          url: `https://musicbingo.example.invalid/api/sessions/${SESSION}/authorize?role=host&token=${LINK}`,
          cookies: { spotify_refresh_token: REFRESH, [`music_bingo_access_host_abc`]: LINK },
          data: { password: 'hunter2', teamName: 'Fixture Quizzers', deviceId: DEVICE },
          query_string: `token=${LINK}`,
          headers: {
            cookie: LONG,
            authorization: `Bearer ${ACCESS}`,
            referer: `https://musicbingo.example.invalid/display/${SESSION}`,
            'x-host-device': SESSION,
            'x-forwarded-for': '198.51.100.7',
            'user-agent': 'Made-up 1.0',
          },
        },
        exception: {
          values: [
            {
              type: 'Error',
              value: `Read failed for a.host@example.test at ${PATH} with ${JWT}`,
              stacktrace: {
                frames: [
                  {
                    filename: `https://musicbingo.example.invalid${PATH}`,
                    abs_path: `https://musicbingo.example.invalid/api/display/${SESSION}/snapshot?x=${LINK}`,
                    lineno: 3,
                    vars: { code: 'abc' },
                  },
                ],
              },
            },
          ],
        },
        breadcrumbs: [
          { category: 'ui.click', message: 'Save' },
          { category: 'navigation', data: { from: `/display/${SESSION}`, to: PATH } },
          { category: 'fetch', data: { url: `https://musicbingo.example.invalid/api/spotify/playlist/${PLAYLIST}/tracks?device_id=${DEVICE}` } },
        ],
        contexts: {
          nextjs: { request_path: `${PATH}?token=${LINK}`, router_path: '/host/[sessionId]' },
          trace: { trace_id: 'f00dfeedcafe0123f00dfeedcafe0123', span_id: 'a1b2c3d4e5f60718', description: `GET ${PATH}` },
        },
        extra: {
          accessToken: ACCESS,
          refresh_token: REFRESH,
          client_secret: SECRET,
          apiKey: 'k',
          signature: 'sig',
          playerName: 'Fixture Player',
          team_name: 'Fixture Quizzers',
          deviceId: DEVICE,
          device_id: DEVICE,
          playlistOwner: OWNER,
          owner: OWNER,
          display_name: 'Fixture Owner',
          phone: '07700 900123',
          sessionId: SESSION,
          arguments: [
            `failed for a.host@example.test at ${PATH}`,
            { password: 'hunter2', note: `bearer Bearer ${LONG}`, details: 'Key (name)=(Fixture Venue)' },
          ],
          nested: { list: [{ refresh_token: 'abc' }, { path: PATH }] },
        },
        tags: { correlationId: SESSION, route: PATH },
        user: { id: SESSION, email: 'a.host@example.test', ip_address: '198.51.100.7', username: 'Fixture' },
      })
    );

    const sent = JSON.stringify(scrubbed);
    for (const secret of [
      SESSION, LINK, ACCESS, REFRESH, SECRET, DEVICE, PLAYLIST, OWNER, LONG, JWT,
      'hunter2', '198.51.100.7', 'Fixture', 'example.test', '07700', 'abc',
    ]) {
      expect(sent, secret).not.toContain(secret);
    }
    expect(scrubbed.request).toEqual({
      method: 'GET',
      url: 'https://musicbingo.example.invalid/api/sessions/[id]/authorize',
      headers: { 'User-Agent': 'Made-up 1.0' },
    });
    expect(scrubbed.transaction).toBe('GET /host/[id]');
    // request_path is scrubbed in the Next.js context, and the route template is kept.
    expect(scrubbed.contexts?.nextjs).toEqual({ request_path: '/host/[id]', router_path: '/host/[sessionId]' });
    expect(scrubbed.exception?.values?.[0]?.stacktrace?.frames?.[0]).toMatchObject({
      filename: 'https://musicbingo.example.invalid/host/[id]',
      abs_path: 'https://musicbingo.example.invalid/api/display/[id]/snapshot',
      lineno: 3,
    });
    expect(scrubbed.breadcrumbs?.map((each) => each.data)).toEqual([
      { from: '/display/[id]', to: '/host/[id]' },
      { url: 'https://musicbingo.example.invalid/api/spotify/playlist/[redacted]/tracks' },
    ]);
  });

  it('should keep Sentry trace ids, which look like tokens and which a trace context needs', () => {
    const trace = { trace_id: SECRET, span_id: SECRET.slice(0, 16), description: `GET ${SESSION}` };
    const scrubbed = scrubEvent(event({ contexts: { trace } }));
    expect(scrubbed.contexts?.trace).toEqual({ trace_id: SECRET, span_id: SECRET.slice(0, 16), description: 'GET [id]' });
    // Only plain hex is kept: anything else in the id fields is scrubbed like the rest.
    const odd = scrubEvent(event({ contexts: { trace: { trace_id: `${SESSION}?t=${LONG}`, span_id: 'a1b2c3d4e5f60718' } } }));
    expect(JSON.stringify(odd)).not.toContain(SESSION);
  });

  it('should keep what runs, and drop a user with no id', () => {
    const scrubbed = scrubEvent(
      event({ contexts: { runtime: { name: 'node', version: 'v24' } }, user: { ip_address: '198.51.100.7' } })
    );
    expect(scrubbed.contexts).toEqual({ runtime: { name: 'node', version: 'v24' } });
    expect(scrubbed.user).toBeUndefined();
  });

  it('should not change the event it was given', () => {
    const given = event({ message: `x ${LONG} ${PATH}`, extra: { password: 'abc' } });
    scrubEvent(given);
    expect(given).toEqual(event({ message: `x ${LONG} ${PATH}`, extra: { password: 'abc' } }));
  });
});
