// Guards on the parts of the app that error reporting must leave alone: the build config, the headers and
// redirects. Nothing here reaches the network.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSentryLabels } from './labels.mjs';

const root = path.resolve(__dirname, '../..');

// next.config.mjs checks the build environment as it loads, so it is imported with the variables a build needs.
async function loadConfig() {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://placeholder.supabase.co');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'placeholder-anon-key');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'placeholder-service-role-key');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://musicbingo.example.invalid');
  vi.stubEnv('NEXT_PUBLIC_TURNSTILE_SITE_KEY', 'placeholder-turnstile-site-key');
  vi.stubEnv('TURNSTILE_SECRET_KEY', 'placeholder-turnstile-secret');
  vi.stubEnv('AUDIT_HMAC_KEY', 'v1:placeholderplaceholderplaceholderplaceholder');
  vi.stubEnv('LIVE_LINK_SECRET', 'placeholder-link-secret-not-real');
  return (await import('../../next.config.mjs')) as {
    default: {
      env: Record<string, string>;
      redirects?: unknown;
      rewrites?: unknown;
      headers: () => Promise<{ source: string; headers: { key: string; value: string }[] }[]>;
    };
  };
}

// Vercel runs the build with VERCEL_ENV=production, which asks for more of the environment; these tests are
// about the config's shape, so each starts from a build that is not production.
beforeEach(() => vi.stubEnv('VERCEL_ENV', ''));
afterEach(() => vi.unstubAllEnvs());

describe('next.config.mjs', () => {
  it('should name the deploy exactly as readSentryLabels does, on and off Vercel', async () => {
    for (const given of [{}, { VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_SHA: 'abc123' }]) {
      vi.stubEnv('VERCEL_ENV', given.VERCEL_ENV ?? '');
      vi.stubEnv('VERCEL_GIT_COMMIT_SHA', given.VERCEL_GIT_COMMIT_SHA ?? '');
      const { default: config } = await loadConfig();
      expect(config.env).toMatchObject(readSentryLabels({ ...given }));
      // The build id the app already had is still there.
      expect(config.env).toHaveProperty('NEXT_PUBLIC_BUILD_ID');
    }
  });

  it('should add no Sentry build plugin, source maps, tunnel route, tracing or replay', () => {
    const source = readFileSync(path.join(root, 'next.config.mjs'), 'utf8');
    for (const word of ['withSentryConfig', 'tunnelRoute', 'sourcemaps', 'widenClientFileUpload', 'productionBrowserSourceMaps']) {
      expect(source, word).not.toContain(word);
    }
  });

  it('should not redirect or rewrite anything, and should still send the security headers everywhere', async () => {
    const { default: config } = await loadConfig();
    expect(config.redirects).toBeUndefined();
    expect(config.rewrites).toBeUndefined();
    const rules = await config.headers();
    const all = rules.find((rule) => rule.source === '/:path*');
    const csp = all?.headers.find((header) => /content-security-policy/i.test(header.key));
    expect(csp?.key).toBe('Content-Security-Policy-Report-Only');
    // Reports go to our own origin, so no host is added for Sentry.
    expect(csp?.value).not.toMatch(/sentry/i);
  });

  it('should not make a malformed DSN fail the build', async () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'not a dsn');
    await expect(loadConfig()).resolves.toBeDefined();
  });
});

describe('the committed files', () => {
  it('should hold no DSN, token or project id (this repository is public)', () => {
    for (const file of ['.env.example', 'next.config.mjs', 'lib/sentry/settings.ts', 'lib/sentry/labels.mjs']) {
      const text = readFileSync(path.join(root, file), 'utf8');
      expect(text, file).not.toMatch(/https:\/\/[0-9a-f]{16,}@/i);
      expect(text, file).not.toMatch(/ingest\.[a-z.]*sentry\.io/i);
    }
    expect(readFileSync(path.join(root, '.env.example'), 'utf8')).toMatch(/^NEXT_PUBLIC_SENTRY_DSN=""$/m);
  });
});
