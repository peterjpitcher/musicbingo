// The labels error reports are filed under, built into the bundle by next.config.mjs so that the
// browser's reports name the same deploy as the server's. Plain JavaScript with no imports, because
// next.config.mjs loads it before anything is compiled (as it does lib/buildEnv.mjs).

/** @param {Record<string, string | undefined>} [source] */
export function readSentryLabels(source = process.env) {
  return {
    NEXT_PUBLIC_SENTRY_ENVIRONMENT: source.VERCEL_ENV || "local",
    NEXT_PUBLIC_SENTRY_RELEASE: source.VERCEL_GIT_COMMIT_SHA || "",
  };
}
