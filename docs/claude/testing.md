# Testing notes

- E2E mocks Spotify and the app's own APIs, and signs in through the real `/login`, server action and proxy against a stand-in for Supabase Auth inside `scripts/e2e-flows.mjs` (Turnstile is stubbed; the keys are Cloudflare's test pair). It needs no credentials, only Chromium (`npx playwright install chromium`).
- `supabase/tests/replay.sh` (CI's database job) replays every migration on Postgres 17, runs `auth-checks.sh` as each role, and proves those checks fail on a database without the sign-in migrations. CI then runs the anon guard against the replayed database.
- `music_bingo/` and `tests/*.py` are the original offline Python generator (5x5 cards), unused by the web app but still run by `verify`.
