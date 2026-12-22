// The last-resort error screen reports its error to Sentry (a no-op without a DSN), and says nothing of the
// error's own words (the reporter itself never throws: lib/sentry/browser.test.ts).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";

const { report } = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock("@/lib/sentry/browser", () => ({ reportBrowserError: report }));
// Effects do not run in a server render, so the effect is run on the spot.
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (effect: () => void) => effect(),
}));

import GlobalErrorFallback from "./global-error";

afterEach(() => report.mockReset());

const boom = Object.assign(new Error("made up failure for http://x.example.invalid/display/secret"), { digest: undefined });

describe("global-error.tsx", () => {
  test("reports the error as one nothing caught, and keeps its plain wording", () => {
    const html = renderToStaticMarkup(GlobalErrorFallback({ error: boom, reset: () => undefined }));
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(boom, false);
    expect(html).toContain("Something went wrong");
    expect(html).toContain("Try again");
    expect(html).toContain('lang="en-GB"');
  });

  test("never prints the error's own words, which the room could read on the TV", () => {
    const html = renderToStaticMarkup(GlobalErrorFallback({ error: boom, reset: () => undefined }));
    expect(html).not.toContain("made up failure");
    expect(html).not.toContain("secret");
  });
});
