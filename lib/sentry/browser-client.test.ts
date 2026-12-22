// The real browser SDK, run in node with the few globals it reads stood in for. Its one outgoing request is
// caught: it goes to our own /api/monitoring, scrubbed, and never carries the address of a page with a link
// token in it. fetch is replaced, so nothing here reaches a network.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// In a test, Node resolves @sentry/nextjs to its server build, which has no browser integrations.
// @sentry/browser is the package the browser build of @sentry/nextjs is made on, so it stands in for it.
vi.mock('@sentry/nextjs', async () => await import('@sentry/browser'));

vi.mock('./settings', () => ({
  getSentrySettings: () => ({
    enabled: true,
    dsn: 'https://abc123@127.0.0.1:9/1',
    environment: 'test',
    release: 'made-up-commit',
  }),
}));

const SESSION = ['0b9f6f0e', '1111', '4222', '8333', '444455556666'].join('-');
const LINK = ['v2', 'display', SESSION, '3', '1900000000', 'Qm9ub25jZUZpeHR1cmU', 'c2lnbmF0dXJlRml4dHVyZUhlcmU'].join('.');
const DEVICE = ['9f8e7d6c5b4a39281706', 'f5e4d3c2b1a098765432'].join('');
const PAGE = `https://musicbingo.example.invalid/display/${SESSION}?token=${LINK}&device_id=${DEVICE}`;

// What the SDK hands to its transport, and what it asks fetch for.
const made: string[] = [];
const requests: { url: string; body: string }[] = [];
const fetchStub = vi.fn(async (url: unknown, init?: { body?: unknown }) => {
  requests.push({ url: String(url), body: String(init?.body ?? '') });
  return new Response(null, { status: 204 });
});

beforeAll(async () => {
  vi.stubGlobal('fetch', fetchStub);
  vi.stubGlobal('location', { href: PAGE, pathname: `/display/${SESSION}`, search: '', hash: '', origin: 'https://musicbingo.example.invalid' });
  vi.stubGlobal('document', { referrer: `https://musicbingo.example.invalid/host/${SESSION}`, cookie: 'spotify_refresh_token=cookievalue1' });
  vi.stubGlobal('navigator', { userAgent: 'Made-up 1.0', onLine: true });
  const Sentry = await import('@sentry/browser');
  await import('./browser-client');
  Sentry.getClient()?.on('beforeEnvelope', (envelope) => void made.push(JSON.stringify(envelope)));
});
beforeEach(() => {
  made.length = 0;
  requests.length = 0;
});
afterAll(() => vi.unstubAllGlobals());

describe('the browser SDK', () => {
  it('should be set up with no integration that watches clicks, timers or requests, and no tracing or replay', async () => {
    const Sentry = await import('@sentry/browser');
    const client = Sentry.getClient();
    for (const name of ['Breadcrumbs', 'BrowserApiErrors', 'GlobalHandlers', 'BrowserTracing', 'Replay']) {
      expect(client?.getIntegrationByName(name), name).toBeUndefined();
    }
    expect(client?.getOptions().tunnel).toBe('/api/monitoring');
    expect(client?.getOptions().tracesSampleRate).toBeUndefined();
    expect(client?.getOptions().dataCollection).toMatchObject({ cookies: false, userInfo: false });
  });

  it('should make a report for our own route, with no game, link, device, name or cookie', async () => {
    const { send } = await import('./browser-client');
    const Sentry = await import('@sentry/browser');
    send(new Error(`failed at ${PAGE} for a.host@example.test, device ${DEVICE}`), true);
    await Sentry.flush(500);

    await vi.waitFor(() => expect(made.length).toBeGreaterThan(0));
    const body = made.join('\n');
    expect(body).toContain('failed at');
    for (const secret of [SESSION, LINK, DEVICE, 'a.host@example.test', 'cookievalue1', 'device_id=']) {
      expect(body, secret).not.toContain(secret);
    }
    // The one outgoing request goes to this app, and carries nothing that was scrubbed from the report.
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(requests.every((request) => request.url === '/api/monitoring')).toBe(true);
    for (const secret of [SESSION, LINK, DEVICE, 'cookievalue1']) {
      expect(requests.map((request) => request.body).join('\n'), secret).not.toContain(secret);
    }
  });

  it('should send no client report on its own', async () => {
    const Sentry = await import('@sentry/browser');
    expect(Sentry.getClient()?.getOptions().sendClientReports).toBe(false);
  });

  it('should neither throw nor leave an unhandled rejection when Sentry cannot be reached', async () => {
    const { send } = await import('./browser-client');
    const Sentry = await import('@sentry/browser');
    const rejected = vi.fn();
    process.on('unhandledRejection', rejected);
    fetchStub.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(() => send(new Error('sentry is down'), true)).not.toThrow();
    await expect(Sentry.flush(500)).resolves.toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rejected).not.toHaveBeenCalled();
    process.off('unhandledRejection', rejected);
  });
});
