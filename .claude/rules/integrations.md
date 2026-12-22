---
paths:
  - "lib/spotify*.ts"
  - "app/api/spotify/**"
  - "lib/eventsFeed.ts"
  - "lib/eventFeed/**"
  - "lib/pdf*.ts"
  - "lib/printStyle.ts"
  - "lib/promo/**"
  - "components/promo/**"
  - "lib/reviewLink.ts"
  - "lib/reportError.ts"
  - "lib/sentry/**"
  - "instrumentation*.ts"
  - "app/api/monitoring/**"
  - "app/global-error.tsx"
  - "lib/errorSink.ts"
  - "lib/anchorApiEnv.ts"
  - "app/api/errors/**"
  - "app/api/screen/**"
  - "app/api/brands/**"
  - "app/brands/**"
  - "components/brand/**"
  - "lib/brands/**"
---

# Integrations

- **Spotify:** tokens live in httpOnly cookies, not the database. `SPOTIFY_WEB_REDIRECT_URI` is set per environment (required on production builds; the build checks it is https, is this app's `/api/spotify/callback` and is on `NEXT_PUBLIC_APP_URL`'s address); unset, local runs and previews use `{origin}/api/spotify/callback` (`lib/siteUrl.ts`). Connect Spotify started on another of the app's addresses says which address to open instead, since the sign-in cannot finish there. Register both the `127.0.0.1:3000` and `localhost:3000` callbacks in the Spotify app or local auth fails with a redirect mismatch, and each production address's callback before its env points at it. After a scope change, Disconnect then Connect again.
- **Spotify 403 "Restriction violated"** means the command does not fit the player's state (pause when paused, skip with nothing loaded), not a Premium or permission problem; it maps to `RESTRICTED` and the command route explains it from the player state. Failures log `[spotify-live]` lines to Vercel. Spotify-owned playlists (ids starting `37i9dQZF1`) return 404 to this app and may refuse to play, so break playlists must be ones the operator owns.
- **Events on the TV (spec M-7, S7):** `lib/eventsFeed.ts` is the kit's `createEventsFeed` for category `music-bingo` (never a display name), server only; `/api/screen/events` serves its projection (public, no key, cached 60 seconds) and `components/promo/PromoProvider.tsx` holds it for the TV and the console preview. The welcome and break screens lead the kit's idle loop (next Music Bingo, upcoming events, what's on); a paired TV with no game tonight loops on its own (`TvIdleLoop`); the Thank You screen is the kit's `ThankYouSlide` then the next two events (`lib/promo/promoMode.ts`). A feed that is down or has no key shows only "See what's on", never a typed or placeholder date. The host can hide the review or next-night card for tonight (Live Content panel), never type one. The welcome screen's corner says when the game starts only from real data (`lib/live/welcomeWhen.ts`): the session's date and that night's start time in the feed ("Tonight · 8pm"), the date alone without a feed night, nothing without either. Songs, themes and dates are never filled from design samples; `sanitizeContent` drops a stored copy of an old sample (`RETIRED_SAMPLE_VALUES`).
- **Review link:** `REVIEW_SHORT_URL` (Music Bingo's own short link on `l.the-anchor.pub` to `/feedback`), else `https://l.the-anchor.pub/jls0mu` (`lib/reviewLink.ts`). Never a Google URL and never a rating request: the kit refuses any link that is not an https the-anchor.pub one.
- **Printed pack feed** (`lib/eventFeed/`): `anchor_management` or `baronshub`, chosen on `brands`. The Anchor key comes only from `ANCHOR_API_KEY` (or the old `MANAGEMENT_API_TOKEN` for one release, `lib/anchorApiEnv.ts`), never from `brands.event_feed_api_key`, and is sent only to the env base URL; BaronsHub has no key now. Feeds return an empty list on any error; the event pack must still generate when brand or feed resolution fails, and a failed QR render is skipped silently.
- **Printed pack look** (Peter, 11 December 2026): black ink only, never colour, to keep printing cheap. The Card style picker in Event Setup (`lib/printStyle.ts`: Automatic, Classic, Christmas, Party; Automatic is Christmas for a December date) only changes the line-art decorations (`lib/pdfDecor.ts`). Card cells never trim a song or artist: `fitCellText` shrinks and balances instead. The sheet header draws one logo only, so the venue and date sit flush right. What's On shows up to seven events; the run sheet lists every event the feed sends (at most 12).
- Brand logos live in `brand-assets` and default logo paths are confined to `public/`. Screens no longer take per-venue colours or fonts: every screen uses The Anchor look, and the venue page edits only the name, logos, messages, QR links and event feed.
- **Archived venues:** `brands.archived_at` hides a venue from every selector and the venue page, and `PUT /api/sessions/[id]/brand` refuses one. Games that still point at an archived venue render in the default venue's look on screen (`resolveScreenBrandConfig`); printed packs keep `resolveBrandConfig`.
- **Error sink:** `lib/reportError.ts` (the kit reporter) logs redacted failures from the API routes and, when `ERROR_SINK_URL` and `ERROR_SINK_TOKEN` are set, posts them to `/api/errors`, which stores them in `public.app_errors` (service role only, RLS on, anon and authenticated revoked).
- **Sentry (19 Dec 2026):** `lib/sentry/`, `instrumentation.ts`, `instrumentation-client.ts`, `app/global-error.tsx` and `/api/monitoring`. A complete no-op unless `NEXT_PUBLIC_SENTRY_DSN` is a well-formed https DSN and `NODE_ENV` is production; a malformed one means off, never a failed build. Errors only: no tracing, replay, source maps, `withSentryConfig` or tunnel route. The browser SDK loads lazily after a first error and posts to our own `/api/monitoring` (a public route, `error-report-relay` in `lib/auth/routeRegistry.ts`; `proxy.ts` lists only staff pages, so nothing changed there; it forwards only to the DSN's own project). Every event passes `scrubEvent` (game ids, signed host and TV link tokens, access cookie names, browser storage keys, pairing codes, Spotify codes, tokens, client secret, device ids, playlist ids and owners, names, phone numbers) and a throttle (the same fault once in five minutes). The browser never reports a dropped connection, an abort or a realtime disconnect, and sends at most 20 reports a page, so a poll or reconnect loop on poor signal costs nothing. Server `console.error` lines (including the kit's `reportError`) reach Sentry through `captureConsoleIntegration`; deliberate refusals are listed in `isExpected` in `lib/sentry/server.ts`. `app_errors` and `/api/errors` are unchanged. The browser tests run in node with stand-in globals (no jsdom here).
