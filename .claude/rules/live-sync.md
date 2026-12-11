---
paths:
  - "lib/live/**"
  - "app/api/sessions/**"
  - "app/api/display/**"
  - "app/host/**"
  - "components/host/**"
  - "supabase/**"
---

# Data and sync model

- Tables: `live_sessions` (`data` and `runtime_data` JSONB, validated in app only; `runtime_version`, `controller_id`, `controller_seen_at`, `link_generation`), `session_runtime_snapshots` (latest host runtime), `session_events` (append-only; `runtime_snapshot` rows about every 2 seconds while the host holds the control lock; pg_cron keeps 90 days), `brands`, and the kit's `tv_*` pairing tables. Storage bucket `brand-assets`.
- **Sync is not Supabase Realtime.** Every console save goes to `POST /api/sessions/[id]/commands`, which calls `save_live_runtime`: the runtime, its snapshot row and its event in one transaction, held to the control lock and to the `runtime_version` the console last saw. Only a save that landed answers 200; a missing game is 404, another console's lock or a stale version 409, and the console shows each one (`lib/live/runtimeSync.ts`). A save that could not reach the server is kept in localStorage and retried every 5 seconds; a refusal is never retried. A trigger bumps `runtime_version` on every runtime change.
- **Control lock (spec M-9, S4.3)** is held in the database (migration `20261107120100`): one console tab in control (`x-host-device`, a per-tab id in sessionStorage), a heartbeat every 10 seconds, and **Take over** offered only after 30 seconds without contact and only when the host presses it. A laptop console without control is read only and follows the game every 3 seconds.
- **Phone remote** (Peter, 11 December 2026; migration `20261211170000`, applied to production as `20261211171202`): the laptop in the cupboard runs the console and holds control, so its engine does timing, reveals, auto-skips and the song list. A touch console (`pointer: coarse`) that finds another console in control becomes the remote by itself: each show button is queued through `POST /api/sessions/[id]/intents` (`queue_live_intent`) and the console in control claims the queue every second (`POST .../intents/claim`, `claim_live_intents`, controller only, requests older than 30 seconds dropped) and runs the same handler (`act()` in the console, allow-list in `lib/live/remoteActions.ts`, roles in `lib/live/remoteRole.ts`). A visible laptop that finds a phone in control queues `handover` and the phone gives control back; a hidden laptop never asks, because Chrome throttles hidden windows. A remote takes over by itself after 30 seconds without the laptop. Setup panels, Speaker and Edit stay laptop-only. The remote follows the game every second and never polls Spotify.
- The TV polls `/api/display/[id]/snapshot` every 1.5 seconds while running (5 idle) and drops any runtime older than the newest version it has seen (`lib/live/snapshotOrder.ts`). Same-device windows also get the console's `BroadcastChannel`, ordered by `updatedAtMs`; only the console in control broadcasts.
- End Session and Reset to Lobby are press-and-hold (kit HoldButton); everything else on the console is one tap. Previous and Next sit in the kit Dock at the foot of the laptop console.
- Supabase is the source of truth; localStorage holds only prep drafts, the retry queue and legacy saved sessions.
