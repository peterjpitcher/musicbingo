# CLAUDE.md: Music Bingo

Workspace standards live in `/Users/peterpitcher/Cursor/CLAUDE.md`. Read that first; nothing in it is repeated here. `AGENTS.md` is a relative symlink to this file, so Claude Code, Codex and Cursor read the same rules.

## What this is

A single-operator internal tool for running Music Bingo nights at The Anchor (the only venue since 6 November 2026; Barons Pubs is archived, not deleted). The prep wizard turns two song lists into an event pack (card PDFs, run sheet, DOCX host clipboard) and two private Spotify playlists; the host controller at `/host/[sessionId]` then drives the pub TV through a fixed run of show. The TV is `/tv`, paired once with a 6-digit code, which finds tonight's game by itself (spec M-9); `/display/[sessionId]` with a signed TV link is the fallback for a screen that cannot be paired. Players use printed cards; there is no per-player screen.

## Stack

- **Next.js 16.5.1** (not 15), React 19.2, TypeScript 5.5. `proxy.ts` (Next 16's middleware) is the kit's sign-in adapter. Node 24 (`.nvmrc`, matching the Vercel project's Node.js 24.x).
- Tests: **Vitest**, **Playwright** flows (`scripts/e2e-flows.mjs`) and **pytest** for the legacy Python module; not Jest. ESLint 9 flat config, `no-explicit-any` off.

## Commands

```bash
npm run dev | build | start   # via scripts/next-with-localstorage.mjs
npm run lint                  # eslint . --max-warnings=0
npm run typecheck
npm test                      # vitest run with TZ=Europe/London (the business zone)
npm run test:utc              # the same suite with TZ=UTC (the serverless runtime); keep both green
npm run test:unit             # vitest run in the machine's own zone
npm run test:py               # python3 -m pytest -q (Python 3.11+)
npm run test:e2e              # Playwright; boots its own server on 127.0.0.1:3100 and a stand-in Supabase Auth on :54399
npm run check:anon-access     # what the public key can reach; needs SUPABASE_DB_URL, skips without it
npm run verify                # lint, typecheck, test, test:utc, test:py, test:e2e, build
```

- The wrapper passes `--localstorage-file=.next/node-localstorage.json` via `NODE_OPTIONS` so Node's Web Storage API works server-side. Use the npm scripts, not `npx next`.

## Architecture

```
proxy.ts                 Kit sign-in adapter: session refresh and the staff page gate
app/page.tsx             The kit front page (open): host, TV and admin tiles, and "Other nights" (lib/otherNights.ts)
app/prep                 Prep wizard
app/host, app/host/[id]  Dashboard and live controller
app/tv                   The pub TV (never signed in): pairing code, tonight's game, or the laptop's Open Display
app/display/[id]         Fallback TV display for an unpairable screen (TV link token)
components/display/      LiveDisplay: the TV display both pages render
app/brands               Venue management
app/admin                Staff: invites, roles, deactivation (admins only)
app/account              Own account and change password
app/login, pending, forgot-password, invite, auth/*   Kit sign-in screens
app/guest/[id]           Retired stub
app/api/*                sessions, display, spotify, brands, generate, errors, monitoring (error reports to Sentry), cron/auth-maintenance
lib/auth/                Kit wiring (server.ts), route gate, route registry, cron check
lib/supabase/            service.ts (service role), admin.ts, server.ts (sign-in client)
lib/live/                Runtime types, reveal, run of show, repo, sync, control lock, link tokens, tonight's game, TV access, sign-in guard
lib/tv-pairing.ts        The kit's TV pairing, wired to this app
lib/sentry/, instrumentation*.ts, app/global-error.tsx   Error reporting (no-op without NEXT_PUBLIC_SENTRY_DSN); see .claude/rules/integrations.md
scripts/bootstrap-first-admin.mjs   Prints the first admin's invite link
supabase/migrations/     Nothing runs them at deploy; production applies them only through the prod-migrate skill (Supabase connector) in an approved change, never db push
```

## Never do

- **Scores stay secret until the Winners screen** (Peter, 13 November 2026): the points pop-up on the TV shows only the points just won, never a team's total (`ScoreToastOverlay`; the toast still carries `total` for old runtimes).
- **Wooden spoon:** with three or more teams it goes to the second-lowest team, and to the lowest only with two. Deliberate anti-sandbagging rule, owner-confirmed 18 July 2026; never "fix" it.
- An empty games list now means a sign-in or role problem before lost data: `lib/live/signInGuard.ts` sends a 401 to `/login` and a 403 to `/pending`; let that error propagate rather than falling back to cached data.
- `next.config.mjs` sets `agentRules: false` so `next dev` stops writing its agent block into this file, and `experimental.agentUpgrade: false` so Next 16.5's `next dev` and `next build` stop writing an upgrade-reminders block; keep both.
- `.claude/worktrees/<name>` does not inherit the gitignored `.env.local`. Symlink it in and restart dev, or the build stops on the sign-in variables and `/host` cannot load sessions.
- `ARCHITECTURE.md`, `PRD.md`, `IMPLEMENTATION_PLAN.md` and `docs/architecture/` are stale; trust the code and this file.

## Read when

- `.claude/rules/access.md`: loads on auth, API route, proxy and Supabase paths; read before touching sign-in, roles, route guards, host or TV links, pairing, cron or the first admin.
- `.claude/rules/live-sync.md`: loads on `lib/live`, session and host paths; read before touching tables, runtime saves, the control lock or TV polling.
- `.claude/rules/game-rules.md`: loads on parser, generator, prep, screens and live paths; read before changing song input, start times, cards, run of show, timing, TV screen content or Spotify live control.
- `.claude/rules/tv-ui.md`: loads on TV, display, screens and CSS paths; read before changing kit pieces, the Stage, TV text sizes or the theme.
- `.claude/rules/integrations.md`: loads on Spotify, events feed, review link, printed pack, brands and error sink paths; read before touching any of them.
- `.claude/rules/environment.md`: loads on `lib/buildEnv.mjs`, `next.config.mjs` and `.env.example`; read before adding or changing an environment variable, or when you need the production addresses.
- `docs/claude/testing.md`: read before running or changing E2E, the database replay or the Python module.
- `docs/claude/gotchas.md`: read before debugging a live-show bug, the reveal phases, prep drafts or PDF text.
