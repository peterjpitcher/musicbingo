---
paths:
  - "proxy.ts"
  - "lib/auth/**"
  - "lib/supabase/**"
  - "lib/tv-pairing.ts"
  - "lib/live/access*.ts"
  - "lib/live/displayAccess*.ts"
  - "lib/live/signInGuard*.ts"
  - "lib/live/tonight*.ts"
  - "app/api/**"
  - "app/auth/**"
  - "app/admin/**"
  - "app/account/**"
  - "app/login/**"
  - "app/pending/**"
  - "app/forgot-password/**"
  - "app/invite/**"
  - "scripts/bootstrap-first-admin.mjs"
  - "supabase/**"
---

# Access model and staff sign-in

- **Staff sign-in is Supabase Auth through `@anchor-nights/kit/auth`** (the workspace auth standard, spec M-8): invite-only accounts, roles `admin`, `host` and `pending`. Game data is still read and written only by API route handlers with the service-role client (`lib/supabase/service.ts`); RLS is on, `anon` reaches nothing, and `authenticated` reaches only `profiles` and `auth_audit` (read only, behind the restrictive `active_staff_gate` policy, which also sits on every game table, where `authenticated` has no grant at all). Server actions exist only for the kit's sign-in and staff screens (`app/auth/actions.ts`, `app/admin/actions.ts`). See Access model.

- **Staff sign in** at `/login` (email and password, Turnstile, invite-only). Roles live in `public.profiles.role` and are read through `current_staff_role()`, which also applies the active-identity gate: a deactivated, banned or deleted account has no role at once, even with a valid token. Admins manage staff at `/admin` (copied invite links, 7 days, one use); everyone can change their password at `/account`. Supabase JWTs last 15 minutes.
- **Pages:** `proxy.ts` sends a signed-out visitor on `/host`, `/prep`, `/brands`, `/account` or `/admin` to `/login?next=...` and an account with no role to `/pending`; `/admin` is admins only. Pages also call `requireRole`. If Supabase is down the answer is 503, never "signed out".
- **API routes** each gate themselves through `lib/auth/routeGuard.ts`: a signed-in host or admin, and same-origin for any state change; JSON 401, 403 or 503. The TV's snapshot route (`lib/live/displayAccess.ts`) also accepts a TV link of the game's current generation, or a paired TV for tonight's game only. `/api/tv/pairing` is the kit's open, rate-limited pairing endpoint. `/api/screen/events` is open and read only: the website's own upcoming events for the TV loops, no game data, token or key. `lib/auth/routeRegistry.ts` lists every route with its protection and side effects, and `routeRegistry.test.ts` fails on an unlisted route or one that lets anonymous callers through. Add every new route there.
- **The pub TV (`/tv`, spec M-9)** is outside the proxy. Unpaired it shows a 6-digit code; a host types it into **Pair a TV** on the console and the screen keeps a device cookie. A paired TV shows tonight's game (`lib/live/tonight.ts`: the game for today's date in London, and last night's live game until 04:00), or an idle notice. Any database outage shows "Reconnecting", never a game or a code. A signed-in host's laptop on `/tv?session=<id>` (the console's **Open Display**) shows that game without being paired. Admins remove TVs on `/admin`. Peter approved on 7 November 2026 that pairing stores IP addresses: 1 day on codes, 30 days on failed attempts; the daily cron prunes them (`prunePairing`).
- **Host and TV links** (`lib/live/access.ts`, v2) are HMAC tokens signed with `LIVE_LINK_SECRET` only. They expire after 24 hours (the cookie with them) and carry the game's `link_generation`; **Cancel links** on the console adds one, so every older link stops at its next request. Version 1 links are refused. Without the secret no link is made or accepted, and the build fails. The TV link alone opens the display; the host link only opens `/host/[id]`, which still needs sign-in.
- **The first admin:** `node --env-file=.env.local scripts/bootstrap-first-admin.mjs --email <address>` prints a one-time invite link (service role, never a password) and refuses once an active admin exists.
- Daily at 04:17 UTC Vercel Cron calls `/api/cron/auth-maintenance` (`CRON_SECRET`) to prune old audit rows, grants and invites, fail stuck invites, and prune pairing codes, failed attempts and revoked TVs.
- **Deviations and accepted risks** (owner: Peter): the CSP is Report-Only and allows `'unsafe-inline'` scripts and styles (Next's bootstrap has no nonce yet) with no report endpoint, until it can be enforced; high sign-in alerts reach only `app_errors`, not a person; every API call reads the user and role twice (proxy and route), which costs a few milliseconds; hosts can edit venues as well as admins.
- The Supabase dashboard settings the kit needs (sign-ups off, CAPTCHA Turnstile, JWT 900 seconds, the `public.kit_before_user_created` hook, `/auth/confirm` redirect, SMTP and templates) are in the kit README, section 7.
