"use client";

import { useEffect } from "react";

import { reportBrowserError } from "@/lib/sentry/browser";

interface GlobalErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

/**
 * The last-resort screen, shown when the root layout itself fails. It replaces
 * the layout, so no stylesheet or font is loaded here: the night look is
 * written inline with The Anchor's values (kit tokens.css). It never prints
 * the error's own words, because this can be the pub TV that the room can
 * read. The error is reported to Sentry (a no-op without a DSN) and nothing
 * the reporter does can change what is shown.
 */
export default function GlobalErrorFallback({ error, reset }: GlobalErrorProps): React.JSX.Element {
  useEffect(() => {
    reportBrowserError(error, false);
  }, [error]);

  return (
    <html lang="en-GB">
      <body style={{ margin: 0, minHeight: "100vh", background: "#0c1d11", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, boxSizing: "border-box", fontFamily: "system-ui, sans-serif" }}>
        <div style={{ maxWidth: 460, padding: "36px 32px 32px", textAlign: "center", color: "#f0e6c6", background: "#172d1e", border: "1px solid #a57626", borderTop: "3px solid #c9a020", borderRadius: 12 }}>
          <h1 style={{ fontFamily: "'Times New Roman', serif", fontWeight: 400, fontSize: 32, lineHeight: 1.1, margin: "0 0 12px" }}>Something went wrong</h1>
          <p style={{ fontSize: 16, lineHeight: 1.6, margin: "0 0 24px", opacity: 0.85 }}>
            Music Bingo hit a problem it could not recover from. Try again, or refresh the page. If it keeps happening, tell whoever is running the night.
          </p>
          <button
            type="button"
            onClick={reset}
            style={{ background: "#a57626", color: "#fff", border: "none", borderRadius: 999, minHeight: 48, padding: "0 32px", fontWeight: 600, cursor: "pointer", fontSize: 16 }}
          >
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}
