import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DSN = 'https://abc123@sentry.example.invalid/1';
const settings = vi.hoisted(() => ({ enabled: true, dsn: undefined as string | undefined }));
vi.mock('@/lib/sentry/settings', () => ({ getSentrySettings: () => settings }));

import { GET, POST } from './route';

const outside = vi.fn<typeof fetch>();
let caller = 0;

function report(body: string, headers: Record<string, string> = {}): Promise<Response> {
  caller += 1;
  return POST(
    new Request('https://musicbingo.example.invalid/api/monitoring', {
      method: 'POST',
      body,
      headers: {
        cookie: 'sb-session=made-up',
        referer: 'https://musicbingo.example.invalid/host/x',
        'x-vercel-forwarded-for': `198.51.100.${caller}`,
        ...headers,
      },
    })
  );
}
const envelope = (dsn: string) =>
  `${JSON.stringify({ dsn })}\n{"type":"event"}\n{"message":"made up"}`;

beforeEach(() => {
  settings.enabled = true;
  settings.dsn = DSN;
  outside.mockResolvedValue(new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', outside);
});
afterEach(() => {
  outside.mockReset();
  vi.unstubAllGlobals();
});

describe('POST /api/monitoring', () => {
  it('should pass a report to our own Sentry project, with no cookie or address of the caller', async () => {
    expect((await report(envelope(DSN))).status).toBe(200);

    const [address, sent] = outside.mock.calls[0] ?? [];
    expect(String(address)).toContain('https://sentry.example.invalid/api/1/envelope/');
    const headers = JSON.stringify([...new Headers(sent?.headers)]);
    for (const part of ['sb-session', '198.51.100', '/host/x'])
      expect(headers).not.toContain(part);
    expect(await new Response(sent?.body as BodyInit).text()).toBe(envelope(DSN));
  });

  it('should refuse a report that still has a session or link token in it, and send nothing', async () => {
    const SESSION = ['0b7d1c52', '8e3a', '4f6b', '9c1d', '5a2e7f8b3c40'].join('-');
    const TOKEN = ['a3f9c2e7d1b84056', '9e2c7a1f3b5d8e40'].join('');
    const LINK = ['v2', 'host', 'session', '1', '1900000000', 'nonce', 'signature'].join('.');
    const FALLBACK = ['session', '1766160000000', '1a2b3c4d'].join('-');
    for (const leak of [
      `https://musicbingo.example.invalid/display/${SESSION}`,
      `https://musicbingo.example.invalid/api/display/x/authorize?token=${LINK}`,
      `${FALLBACK}`,
      LINK,
    ]) {
      const leaked = `${JSON.stringify({ dsn: DSN })}\n{"type":"event"}\n${JSON.stringify({ request: { url: leak } })}`;
      expect((await report(leaked)).status, leak).toBe(422);
    }
    // The same report once scrubbed, with Sentry's own undashed ids in the header, goes through.
    const clean = `${JSON.stringify({ dsn: DSN, event_id: TOKEN })}\n{"type":"event"}\n${JSON.stringify({
      request: { url: 'https://musicbingo.example.invalid/display/[id]' },
    })}`;
    expect((await report(clean)).status).toBe(200);
    expect(outside).toHaveBeenCalledTimes(1);
  });

  it('should answer every request with no caching and no indexing', async () => {
    const answers = [
      await report(envelope(DSN)),
      await report(''),
      await report(envelope('https://abc123@other.example.invalid/2')),
    ];
    for (const answer of answers) {
      expect(answer.headers.get('cache-control')).toBe('no-store');
      expect(answer.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    }
    settings.enabled = false;
    expect((await report(envelope(DSN))).headers.get('cache-control')).toBe('no-store');
  });

  it('should refuse a plain visit, with no caching and no indexing', () => {
    const answer = GET();
    expect(answer.status).toBe(405);
    expect(answer.headers.get('allow')).toBe('POST');
    expect(answer.headers.get('cache-control')).toBe('no-store');
    expect(answer.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });

  it('should refuse a report for another project, and one that is no report', async () => {
    expect((await report(envelope('https://abc123@other.example.invalid/2'))).status).toBe(403);
    expect((await report('not a report')).status).toBe(400);
    expect((await report('')).status).toBe(400);
    expect(outside).not.toHaveBeenCalled();
  });

  it('should answer 204 and send nothing while error reporting is off', async () => {
    settings.enabled = false;
    expect((await report(envelope(DSN))).status).toBe(204);
    expect(outside).not.toHaveBeenCalled();
  });

  it('should refuse a report that is too large, whatever length it claims', async () => {
    expect((await report(`${envelope(DSN)}${'x'.repeat(200_000)}`)).status).toBe(413);
    expect((await report(envelope(DSN), { 'content-length': '900000' })).status).toBe(413);
    expect(outside).not.toHaveBeenCalled();
  });

  it('should refuse the 121st report in a minute from one address', async () => {
    const one = { 'x-vercel-forwarded-for': '203.0.113.9' };
    for (let each = 0; each < 120; each += 1)
      expect((await report(envelope(DSN), one)).status).toBe(200);
    const refused = await report(envelope(DSN), one);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('60');
  });

  it('should answer plainly when Sentry cannot be reached', async () => {
    outside.mockRejectedValue(new Error('no route to host'));
    expect((await report(envelope(DSN))).status).toBe(502);
  });
});
