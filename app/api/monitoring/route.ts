// /api/monitoring: passes a browser's error report on to Sentry, so that the browser talks only to this
// app and the content security policy stays as it is. No sign-in: a page that failed to load has errors
// too. proxy.ts lists only the staff pages, so every /api path is open to the proxy and nothing there changed.
// It reads and changes nothing of ours, sends only to our own Sentry project, and is held to a size
// and a rate. It has no database or network dependency of its own.
import { handleTunnelRequest } from '@sentry/nextjs';
import { clientKeyFrom } from '@/lib/errorSink';
import { createAddressLimiter } from '@/lib/sentry/address-limiter';
import { holdsLiveAddress } from '@/lib/sentry/scrub';
import { getSentrySettings } from '@/lib/sentry/settings';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Far more than one report, which is a few kilobytes. */
const MOST_BYTES = 200_000;
// A whole pub shares one wifi address, so the ceiling is higher than for a site with scattered visitors.
const reports = createAddressLimiter({ limit: 120, windowMs: 60_000 });

const answer = (status: number, headers: Record<string, string> = {}): Response =>
  new Response(null, {
    status,
    // Never cached, and never for a search engine (the whole host is noindex).
    headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', ...headers },
  });

/** Only POST is served; the refusal carries the same no-cache and no-index headers as every other answer. */
export function GET(): Response {
  return answer(405, { Allow: 'POST' });
}

export async function POST(request: Request): Promise<Response> {
  const { enabled, dsn } = getSentrySettings();
  if (!enabled || !dsn) return answer(204);
  if (!reports.allow(clientKeyFrom(request.headers.get('x-vercel-forwarded-for') ?? request.headers.get('x-forwarded-for'), request.headers.get('x-real-ip')))) return answer(429, { 'Retry-After': '60' });
  if (Number(request.headers.get('content-length') ?? 0) > MOST_BYTES) return answer(413);
  try {
    const body = await request.arrayBuffer();
    if (body.byteLength === 0) return answer(400);
    if (body.byteLength > MOST_BYTES) return answer(413);
    // The browser's own scrubber has already taken every session, device and token out. If one is still
    // there, something upstream failed: it goes no further, and is not logged, because the log would hold
    // it too.
    if (holdsLiveAddress(new TextDecoder().decode(body))) return answer(422);
    // A request of our own: no cookie, internet address or page address goes with it.
    const sent = await handleTunnelRequest(
      new Request(request.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-sentry-envelope',
          'Content-Length': String(body.byteLength),
        },
        body,
      }),
      { allowedDsns: [dsn] }
    );
    return answer(sent.status);
  } catch {
    return answer(502);
  }
}
