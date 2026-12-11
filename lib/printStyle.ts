/**
 * Print style for the event pack (cards, What's On back page, run sheet).
 *
 * Every style prints in black ink only (Peter, 11 December 2026: black and
 * white keeps printing cheap). The style only changes the line-art
 * decorations: Classic has none, Christmas has baubles, holly and
 * snowflakes, Party has stars and confetti.
 */
export const PRINT_STYLES = ["classic", "christmas", "party"] as const;

export type PrintStyle = (typeof PRINT_STYLES)[number];

/** What the prep wizard offers. "auto" picks by the event date. */
export type PrintStyleChoice = PrintStyle | "auto";

export const PRINT_STYLE_CHOICES: ReadonlyArray<{ value: PrintStyleChoice; label: string }> = [
  { value: "auto", label: "Automatic (Christmas in December)" },
  { value: "classic", label: "Classic" },
  { value: "christmas", label: "Christmas" },
  { value: "party", label: "Party" },
];

export function isPrintStyle(value: unknown): value is PrintStyle {
  return typeof value === "string" && (PRINT_STYLES as readonly string[]).includes(value);
}

export function isPrintStyleChoice(value: unknown): value is PrintStyleChoice {
  return value === "auto" || isPrintStyle(value);
}

/**
 * Turns the wizard's choice into a concrete style. "auto" (or anything
 * unknown) is Christmas when the event date falls in December, else Classic.
 * The date is read from its YYYY-MM-DD text, so no time zone is involved.
 */
export function resolvePrintStyle(choice: unknown, eventDateInput: string): PrintStyle {
  if (isPrintStyle(choice)) return choice;
  const match = /^\d{4}-(\d{2})-\d{2}/.exec(eventDateInput.trim());
  return match && match[1] === "12" ? "christmas" : "classic";
}
