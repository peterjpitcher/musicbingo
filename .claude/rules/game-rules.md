---
paths:
  - "lib/live/**"
  - "lib/parser*.ts"
  - "lib/gameInput.ts"
  - "lib/generator*.ts"
  - "lib/prep*.ts"
  - "lib/pdf*.ts"
  - "lib/clipboardDocx*.ts"
  - "lib/spotifyPlaylistId.ts"
  - "lib/spotifyLive*.ts"
  - "app/prep/**"
  - "app/host/**"
  - "components/host/**"
  - "components/screens/**"
  - "components/display/**"
  - "components/motifs/**"
---

# Game and show rules

- Input: one list per game, `Artist – Title` (en dash preferred; spaced hyphen or em dash also parse), decade headers ignored, max 50 songs per game, at least 25 unique pool items.
- **Song start times** (Peter, 13 November 2026): a song line may end `@0:40` (or `@45` seconds). The parser strips it from the title and pool (`splitStartTime`), the playlist signature ignores it, and the game saves it as `songStarts`. On the night the console seeks there once per track and sets `runtime.songStartMs`; the console and the TV count reveals and the song timer from that point (`lib/live/songStart.ts`). Spotify gives this app no song-structure data (audio-analysis returns 403), so start times are typed by hand.
- Cards: 3 rows by 6 columns, one blank per row, drawn from a combined artists-and-titles pool. IDs are a SHA-256 prefix of the cells; duplicates are rejected; a seed makes generation reproducible.
- Show order is fixed in `lib/live/runOfShow.ts`. One intro song per game: dance-along for game 1, sing-along for game 2. Both warm-ups and challenge songs are optional (Peter, 13 November 2026): a game with no warm-up song has no warm-up step or button on the console (`showStepsFor`), and the printed run sheet and clipboard leave out what a night does not have. Half-time standings show positions only.
- **Every TV screen keeps The Anchor logo in its top-left corner** (`TvCornerLogo`, drawn once over the screens by `LiveDisplay`, `TvIdleLoop`, the console's preview and the venue preview). Screens do not draw their own corner logo; keep new content clear of 90 to 264 by 70 to 154 canvas pixels.
- **Game screens show songs played and left** in the footer's right corner (`lib/live/songCount.ts`): played is the game's `playedTracks` (the Claim count, including the song now playing), the total is the playlist's `addedCount` (else `totalSongs`). No count without a live song or a known total.
- Break playlist: every game uses `DEFAULT_BREAK_PLAYLIST_URL` (`lib/spotifyPlaylistId.ts`) unless Event Setup sets another; a game saved without one gets the default on the night (`resolveBreakPlaylist`).
- Timing (`lib/live/types.ts`): 45 seconds per song by default (15 to 300); album art at 10s, title 15s, artist 20s, scaled to song length; challenge songs run 90 seconds with reveals at 10/20/25s and a default 10-point bonus; hosts extend in 30-second steps.
- Live Spotify control needs a Premium account and a Spotify app that is open. With no active device, play commands go to the only open app (`pickFallbackDevice`); with several open, the host is told to press play on one; with none, the show runs in manual host control mode. Auto-advance only runs while `mode === "running"`: a runtime left on `paused` while Spotify keeps playing stalls auto-skip without any error.
