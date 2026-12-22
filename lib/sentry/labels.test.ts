import { describe, expect, it } from 'vitest';
import { readSentryLabels } from './labels.mjs';

describe('readSentryLabels', () => {
  it('should name the deploy, and fall back to local with no release', () => {
    expect(readSentryLabels({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_SHA: 'abc' })).toEqual({
      NEXT_PUBLIC_SENTRY_ENVIRONMENT: 'preview',
      NEXT_PUBLIC_SENTRY_RELEASE: 'abc',
    });
    expect(readSentryLabels({})).toEqual({
      NEXT_PUBLIC_SENTRY_ENVIRONMENT: 'local',
      NEXT_PUBLIC_SENTRY_RELEASE: '',
    });
  });
});
