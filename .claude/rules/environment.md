---
paths:
  - "lib/buildEnv.mjs"
  - "next.config.mjs"
  - ".env.example"
  - "lib/sentry/settings.ts"
  - "lib/siteUrl.ts"
  - "vercel.json"
---

# Production addresses and environment variables

Production: `https://musicbingo.orangejelly.co.uk` and `https://music-bingo.vercel.app` (Vercel project `oj-music-bingo`; both checked live 6 November 2026). `musicbingo-iota.vercel.app` is retired and returns 404. The new address is `https://musicbingo.the-anchor.pub` (spec M-10): it goes live once Peter adds the DNS record and the Vercel domain, then sets `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_APP_URL` and `SPOTIFY_WEB_REDIRECT_URI` to it. No hostname is written in the code; links come from those settings.

Next reads `.env.local` only at startup, so restart `npm run dev` after changing them. `lib/buildEnv.mjs` checks them when `next.config.mjs` loads and fails the build naming every missing or malformed one. The sign-in variables and `LIVE_LINK_SECRET` are needed on **every** build, local, preview and CI included (CI and E2E use placeholders); the rest only on production builds (`VERCEL_ENV=production`).

| Variable | Needed | Purpose |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Every build | Staff sign-in. Same project as `SUPABASE_URL` (the build checks) |
| `SUPABASE_SERVICE_ROLE_KEY` | Every build | Game data and the kit's invites, audit and throttle |
| `NEXT_PUBLIC_APP_URL` | Every build | This app's origin, for reset and invite links, per environment: `https://musicbingo.orangejelly.co.uk` until `musicbingo.the-anchor.pub` is live |
| `NEXT_PUBLIC_SITE_URL` | Production | The public address host and TV links are built on (kit `getSiteOrigin`), a bare https origin; must equal `NEXT_PUBLIC_APP_URL` (the build checks). Previews use their branch address, local runs the request's |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Every build | Turnstile; Supabase verifies the token. Locally, Cloudflare's test pair |
| `AUDIT_HMAC_KEY` | Every build | `v1:` then at least 32 random characters; pseudonymises emails in `auth_audit` |
| `SUPABASE_URL` | Production | Service-role client. Project ref `ihyazjaklyhacxixhwww` |
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | Production | Playlists and live control |
| `SPOTIFY_WEB_REDIRECT_URI` | Production | `{NEXT_PUBLIC_APP_URL}/api/spotify/callback`, per environment, registered in the Spotify dashboard. Optional locally and on previews |
| `NEXT_PUBLIC_QUIZ_NIGHT_URL`, `NEXT_PUBLIC_CASH_BINGO_URL`, `NEXT_PUBLIC_TASTING_NIGHT_URL` | Optional | The sister nights' addresses for the front page's "Other nights" row (https origins). A night shows only with an address and an upcoming event in the feed |
| `LIVE_LINK_SECRET` | Every build | Signs host and TV links, at least 16 characters, nothing else falls back. Links made before M-9 stop working whatever its value |
| `CRON_SECRET` | Production | Vercel Cron's bearer for `/api/cron/auth-maintenance`, at least 32 characters |
| `ERROR_SINK_URL`, `ERROR_SINK_TOKEN` | Optional | Set both to store reports in `app_errors`: the URL is this app's `/api/errors` (https), the token at least 32 characters |
| `NEXT_PUBLIC_SENTRY_DSN` | Optional | Sentry error reports, production only and built in, so set it in Vercel (Production) and redeploy. Empty or malformed means off, and never fails a build. `NEXT_PUBLIC_SENTRY_ENVIRONMENT` and `NEXT_PUBLIC_SENTRY_RELEASE` are set by `next.config.mjs` from `VERCEL_ENV` and `VERCEL_GIT_COMMIT_SHA` |
| `ANCHOR_API_KEY` | Production | Music Bingo's management API key (`read:events`) for the TV's events and the printed pack; must look like `anch_...`. Previews and local runs go without |
| `ANCHOR_API_BASE_URL` | Optional | Defaults to `https://management.orangejelly.co.uk/api`; https |
| `MANAGEMENT_API_TOKEN`, `MANAGEMENT_API_BASE_URL` | Deprecated | The old names, still read for one release (the build and the server log a rename note); remove the fallback in the release after M-7 |
| `REVIEW_SHORT_URL` | Optional | The Thank You screen's review link; an https the-anchor.pub link (the build checks). Unset uses `https://l.the-anchor.pub/jls0mu` |
| `MANAGEMENT_PUBLIC_EVENTS_BASE_URL` | Optional | The printed pack's events site; defaults to `https://www.the-anchor.pub` |

`APP_ADMIN_SECRET` is retired (M-8): nothing reads it. Remove it from Vercel once `LIVE_LINK_SECRET` is set.
