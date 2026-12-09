---
paths:
  - "app/tv/**"
  - "app/display/**"
  - "app/globals.css"
  - "components/**"
  - "lib/tvType.ts"
---

# TV and UI stack

- Tailwind 4 with the shared kit `@anchor-nights/kit` (git tag in `package.json`, TypeScript source, so `transpilePackages`). `app/globals.css` imports the kit's `tokens.css`: The Anchor's look (DM Serif Display, Outfit, Clicker Script; deep green, cream, gold). The TV and the host console use the night register; prep, the games list, venue and admin pages add `theme-desk`. No `tailwind.config.ts`.
- Kit pieces in use: `ui` (Button, `buttonClass`, Card, Banner, `fieldClass`, AnchorLogo, HoldButton, Dock), `tv` (Stage, `useWakeLock`, `useFitStep`, `measureLayout`, `layoutFits`), `qr` (the QR guard), `errors` (`reportError`), `env` (build checks), `events` and `promo` (the TV's events loops and Thank You screen), `auth` (staff sign-in: server actions, screens, proxy, security headers and SQL templates) and `pairing` (TV pairing: `createTvPairing` in `lib/tv-pairing.ts`, `TvPageShell`, `PairTvForm`, `TvDevicesPanel` and its SQL templates). Prefer them to local copies.
- TV screens sit on the kit Stage (a 1920 by 1080 canvas scaled to the TV), so their text sizes are canvas pixels from `lib/tvType.ts` (the kit's TV sizes at 1080p), never below 32px. The kit's vh-based TV tokens would scale twice there. Fit text with `useFitStep` and `(el) => layoutFits(measureLayout(el))` from the kit (since v2.0.1 it reads layout pixels, so it is right at any Stage scale). Any vh or vw of the app's own inside the Stage is `calc(n * var(--anchor-vh, 1vh))`; never read `var(--text-tv-*)` in app CSS.
