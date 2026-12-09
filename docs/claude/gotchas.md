# Known gotchas

- Diagnose live-show bugs by replaying the session's `session_events` rows before theorising from code; a sudden stop in rows means the host tab lost the lock or was suspended (`live_sessions.controller_id` and `controller_seen_at` say which tab held it and when it was last heard from).
- Host and display each compute reveal phases locally from `progressMs` and `revealConfig` via `lib/live/reveal.ts`. Keep it deterministic; change ratios only in `lib/live/types.ts`.
- Prep wizard drafts persist in localStorage so work is never lost; do not clear them on navigation. Drafts also keep the playlists already made, with a signature of the songs, themes, date and intro songs they were built from (`playlistInputSignature` in `lib/prepDraft.ts`); editing a saved game reattaches its playlists the same way. Changing any of those inputs discards the playlists, so sign only after anything that fills inputs in (the Create button's intro lookup discarded fresh playlists on 16 October 2026).
- PDF text is sanitised before drawing (pdf-lib's standard fonts cannot encode every character); keep new text paths on it.
