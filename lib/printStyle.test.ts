import { expect, test } from "vitest";

import { PRINT_STYLE_CHOICES, isPrintStyleChoice, resolvePrintStyle } from "@/lib/printStyle";

test("auto is Christmas for a December date", () => {
  expect(resolvePrintStyle("auto", "2026-12-18")).toBe("christmas");
});

test("auto is Classic for a November date", () => {
  expect(resolvePrintStyle("auto", "2026-11-27")).toBe("classic");
});

test("an explicit choice wins over the date", () => {
  expect(resolvePrintStyle("party", "2026-12-18")).toBe("party");
  expect(resolvePrintStyle("classic", "2026-12-18")).toBe("classic");
  expect(resolvePrintStyle("christmas", "2026-07-18")).toBe("christmas");
});

test("junk is resolved by the date", () => {
  expect(resolvePrintStyle("halloween", "2026-12-18")).toBe("christmas");
  expect(resolvePrintStyle(undefined, "2026-06-01")).toBe("classic");
  expect(resolvePrintStyle("", "2026-12-01")).toBe("christmas");
});

test("an unreadable date is Classic", () => {
  expect(resolvePrintStyle("auto", "")).toBe("classic");
  expect(resolvePrintStyle("auto", "not a date")).toBe("classic");
});

test("every select option is a valid choice", () => {
  for (const choice of PRINT_STYLE_CHOICES) expect(isPrintStyleChoice(choice.value)).toBe(true);
  expect(isPrintStyleChoice("nope")).toBe(false);
});
