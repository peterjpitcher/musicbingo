import { PDFDocument, PDFFont, PDFImage, PDFPage, StandardFonts, rgb } from "pdf-lib";

import { formatEventDateWithWeekdayDisplay } from "@/lib/eventDate";
import { normalizeGameTheme } from "@/lib/gameInput";
import { DEFAULT_REVEAL_CONFIG, makeRevealConfigForSongPlayMs } from "@/lib/live/types";
import type { RevealConfig } from "@/lib/live/types";
import type { NormalisedEvent } from "@/lib/eventFeed";
import type { BrandConfig } from "@/lib/brands/types";
import { sanitizeFilenamePart } from "@/lib/utils";
import type { PrintStyle } from "@/lib/printStyle";
import { drawCornerOrnament, drawHeaderDecor } from "@/lib/pdfDecor";
import type { Song } from "@/lib/types";

type IntroSongEntry = {
  type: string;
  artist: string;
  title: string;
};

type RunSheetGame = {
  theme: string;
  songs: Song[];
  challengeSongs: Song[];
  introSong?: Song;
  challengeTypes?: string[];
  introSongs?: IntroSongEntry[];
};

export type RenderRunSheetPdfParams = {
  eventDateInput: string;
  game1: RunSheetGame;
  game2: RunSheetGame;
  upcomingEvents?: NormalisedEvent[];
  normalSongSeconds?: number;
  brandConfig?: BrandConfig | null;
  logoPngBytes?: Uint8Array | null;
  hostName?: string;
  eventName?: string;
  eventTime?: string;
  kitchenCloses?: string;
  /** Black-ink decoration set; Classic when absent. */
  style?: PrintStyle;
};

const MM = 72 / 25.4;
const PAGE_W = 210 * MM;
const PAGE_H = 297 * MM;
const MARGIN_X = 18 * MM;
const MARGIN_TOP = 16 * MM;
const MARGIN_BOTTOM = 16 * MM;
const CONTENT_W = PAGE_W - MARGIN_X * 2;

const BLACK = rgb(0, 0, 0);
const MUTE = rgb(0.33, 0.33, 0.33);
const BODY = rgb(0.1, 0.1, 0.1);
const WHITE = rgb(1, 1, 1);

type FontPair = { regular: PDFFont; bold: PDFFont };

type ScheduleRow = { title: string; note: string };

function songLabel(song: Song): string {
  return `${song.artist} - ${song.title}`;
}

function challengeTypeLabel(type: string): string {
  switch (type) {
    case "dance-along":
      return "Dance-along";
    case "sing-along":
      return "Sing-along";
    default:
      return type
        .split("-")
        .map((part) => (part.length > 0 ? part[0]!.toUpperCase() + part.slice(1) : part))
        .join("-");
  }
}

function sanitizeText(input: string, font: PDFFont): string {
  const replaced = input
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[–—―]/g, "-")
    .replace(/[ ]/g, " ")
    .replace(/[•]/g, "-")
    .replace(/[…]/g, "...");

  let safe = "";
  for (const ch of replaced) {
    try {
      font.widthOfTextAtSize(ch, 12);
      safe += ch;
    } catch {
      safe += " ";
    }
  }

  return safe.replace(/\s+/g, " ").trim();
}

function ellipsize(text: string, font: PDFFont, size: number, maxWidth: number): string {
  const safe = sanitizeText(text, font);
  if (font.widthOfTextAtSize(safe, size) <= maxWidth) return safe;
  let cut = safe;
  while (cut.length > 0 && font.widthOfTextAtSize(`${cut}...`, size) > maxWidth) {
    cut = cut.slice(0, -1);
  }
  return cut.length > 0 ? `${cut}...` : "";
}

function wrapLines(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const safe = sanitizeText(text, font);
  const words = safe.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const trial = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(trial, size) <= maxWidth) {
      current = trial;
      continue;
    }
    if (current) lines.push(current);
    current = font.widthOfTextAtSize(word, size) <= maxWidth
      ? word
      : ellipsize(word, font, size, maxWidth);
  }
  if (current) lines.push(current);
  return lines;
}

function formatSeconds(ms: number): string {
  return `${Math.round(ms / 1000)}s`;
}

function gameCountLabel(game1: RunSheetGame, game2: RunSheetGame): string {
  const g1 = game1.songs.length;
  const g2 = game2.songs.length;
  if (g1 > 0 && g1 === g2) return `2 x ${g1} songs`;
  if (g1 > 0 || g2 > 0) return `G1 ${g1 || "-"} / G2 ${g2 || "-"} songs`;
  return "2 x 50 songs";
}

function firstIntroSong(params: RenderRunSheetPdfParams): Song | undefined {
  return params.game1.introSong ?? params.game2.introSong;
}

export function buildSchedule(params: RenderRunSheetPdfParams, game1Theme: string, game2Theme: string): ScheduleRow[] {
  const intro = firstIntroSong(params);
  const introDetail = intro
    ? `Nikki enters to ${songLabel(intro)} (plays in full)`
    : "Nikki enters to the intro track (plays in full)";

  const g1Challenge = params.game1.challengeTypes?.[0] ?? "dance-along";
  const g2Challenge = params.game2.challengeTypes?.[0] ?? "sing-along";

  // A game with no warm-up song has no warm-up row (Peter, 13 November 2026).
  const hasWarmup = (game: RunSheetGame): boolean => (game.introSongs?.length ?? 0) > 0;

  const rows: (ScheduleRow | null)[] = [
    { title: "Welcome & intro song", note: introDetail },
    { title: "Tonight's running order", note: "Show the night's plan on screen" },
    { title: "Quiz - Round 1", note: "KaraFun mobile quiz - phones out" },
    { title: "Music Bingo title", note: "Logo reveal - hype it up" },
    { title: "House rules", note: "Explain how to play & how to win" },
    hasWarmup(params.game1)
      ? { title: `${challengeTypeLabel(g1Challenge)} warm up`, note: "Full song - get the room moving" }
      : null,
    { title: "Music Bingo - Game 1", note: `${game1Theme} - lines & full house` },
    { title: "Interval", note: "Break - bar refills (~10 min)" },
    { title: "Half-time standings", note: "Read out the positions - no scores" },
    { title: "Quiz - Round 2", note: "KaraFun mobile quiz round two" },
    hasWarmup(params.game2)
      ? { title: `${challengeTypeLabel(g2Challenge)} warm up`, note: "Full song - big sing-along" }
      : null,
    { title: "Music Bingo - Game 2", note: `${game2Theme} - different song list` },
    { title: "Winner entry", note: "Add the final team names and scores" },
    { title: "Winners reveal", note: "Reveal the league table from last place to first" },
    { title: "Thank you & reviews", note: "Review QR + plug the next event" },
  ];
  return rows.filter((row): row is ScheduleRow => row !== null);
}

// ---------------------------------------------------------------------------
// Layout
//
// Page 1 is the host's at-a-glance sheet: the night's details, the running
// order and the points. Page 2 is what to say and how to run the room. The
// last page lists every upcoming event to plug at the end. Black ink only.
// ---------------------------------------------------------------------------

const RULE_SOFT = rgb(0.75, 0.75, 0.75);
const PAGE_FOOTER_H = 12 * MM;

class Doc {
  private readonly pdf: PDFDocument;
  readonly fonts: FontPair;
  page: PDFPage;
  y: number;

  constructor(pdf: PDFDocument, fonts: FontPair) {
    this.pdf = pdf;
    this.fonts = fonts;
    this.page = pdf.addPage([PAGE_W, PAGE_H]);
    this.y = PAGE_H - MARGIN_TOP;
  }

  newPage(): void {
    this.page = this.pdf.addPage([PAGE_W, PAGE_H]);
    this.y = PAGE_H - MARGIN_TOP;
  }

  /** Starts a new page when `needed` points will not fit above the footer. */
  ensure(needed: number): void {
    if (this.y - needed < MARGIN_BOTTOM + PAGE_FOOTER_H) this.newPage();
  }

  fontFor(bold: boolean): PDFFont {
    return bold ? this.fonts.bold : this.fonts.regular;
  }

  text(raw: string, x: number, y: number, opts: { size: number; bold?: boolean; color?: ReturnType<typeof rgb> }): void {
    const font = this.fontFor(Boolean(opts.bold));
    this.page.drawText(sanitizeText(raw, font), { x, y, size: opts.size, font, color: opts.color ?? BLACK });
  }

  textRight(raw: string, right: number, y: number, opts: { size: number; bold?: boolean; color?: ReturnType<typeof rgb> }): void {
    const font = this.fontFor(Boolean(opts.bold));
    const safe = sanitizeText(raw, font);
    this.page.drawText(safe, { x: right - font.widthOfTextAtSize(safe, opts.size), y, size: opts.size, font, color: opts.color ?? BLACK });
  }

  rule(y: number, opts: { x?: number; width?: number; thickness?: number; color?: ReturnType<typeof rgb> } = {}): void {
    const x = opts.x ?? MARGIN_X;
    this.page.drawLine({
      start: { x, y },
      end: { x: x + (opts.width ?? CONTENT_W), y },
      thickness: opts.thickness ?? 1,
      color: opts.color ?? BLACK,
    });
  }
}

function drawLogo(page: PDFPage, logo: PDFImage | null, right: number, centreY: number, maxW: number, maxH: number): number {
  if (!logo) return 0;
  const scale = Math.min(maxW / logo.width, maxH / logo.height);
  const w = logo.width * scale;
  const h = logo.height * scale;
  page.drawImage(logo, { x: right - w, y: centreY - h / 2, width: w, height: h });
  return w;
}

/** Labelled boxes in one row, e.g. VENUE / DATE / TIME. Returns the row height. */
function tileRow(doc: Doc, tiles: Array<{ label: string; value: string }>, opts: { gap?: number } = {}): number {
  const gap = opts.gap ?? 3 * MM;
  const w = (CONTENT_W - gap * (tiles.length - 1)) / tiles.length;
  const labelSize = 6.8;
  const valueSize = 10.5;
  const pad = 7;
  const valueLines = tiles.map((t) => wrapLines(t.value || "-", doc.fontFor(true), valueSize, w - 2 * pad).slice(0, 2));
  const maxLines = Math.max(1, ...valueLines.map((l) => l.length));
  const h = pad + labelSize + 5 + maxLines * (valueSize + 2) + pad - 2;
  const top = doc.y;
  tiles.forEach((tile, i) => {
    const x = MARGIN_X + i * (w + gap);
    doc.page.drawRectangle({ x, y: top - h, width: w, height: h, borderColor: BLACK, borderWidth: 1 });
    doc.text(tile.label.toUpperCase(), x + pad, top - pad - labelSize * 0.75, { size: labelSize, bold: true, color: MUTE });
    valueLines[i]!.forEach((line, li) => {
      doc.text(line, x + pad, top - pad - labelSize - 5 - valueSize * 0.75 - li * (valueSize + 2), { size: valueSize, bold: true });
    });
  });
  doc.y = top - h;
  return h;
}

function drawHeader(doc: Doc, params: RenderRunSheetPdfParams, logo: PDFImage | null, eventDate: string, style: PrintStyle): void {
  const hostName = params.hostName?.trim() || "Nikki";
  const eventName = params.eventName?.trim() || "Music Bingo with Nikki";
  const top = PAGE_H - MARGIN_TOP;
  const titleSize = 30;
  const titleBaseline = top - titleSize * 0.75;
  doc.text("HOST RUN SHEET", MARGIN_X, titleBaseline, { size: titleSize, bold: true });
  const titleEnd = MARGIN_X + doc.fontFor(true).widthOfTextAtSize("HOST RUN SHEET", titleSize);
  doc.text(`${eventName.toUpperCase()}  ·  HOST: ${hostName.toUpperCase()}`, MARGIN_X, titleBaseline - 17, {
    size: 9,
    bold: true,
    color: MUTE,
  });

  const logoW = drawLogo(doc.page, logo, PAGE_W - MARGIN_X, titleBaseline + 4, 34 * MM, 15 * MM);
  drawHeaderDecor(
    doc.page,
    style,
    {
      x: titleEnd + 5 * MM,
      y: titleBaseline - 10,
      width: PAGE_W - MARGIN_X - logoW - 5 * MM - (titleEnd + 5 * MM),
      height: top - (titleBaseline - 10) + MARGIN_TOP - 4,
      hangFromY: PAGE_H,
    },
    41,
  );

  const ruleY = titleBaseline - 27;
  doc.rule(ruleY, { thickness: 2.5 });
  doc.y = ruleY - 4 * MM;

  const venueName = params.brandConfig?.name?.trim() || "The Anchor";
  tileRow(doc, [
    { label: "Venue", value: venueName },
    { label: "Date", value: eventDate || "-" },
    { label: "Time", value: params.eventTime?.trim() || "8:00 pm - 12:00 am" },
    { label: "Kitchen closes", value: params.kitchenCloses?.trim() || "9 pm" },
  ]);
  doc.y -= 3 * MM;
}

function drawFacts(doc: Doc, params: RenderRunSheetPdfParams, normalReveal: RevealConfig): void {
  const challengeReveal = makeRevealConfigForSongPlayMs(90_000);
  tileRow(doc, [
    { label: "Games", value: gameCountLabel(params.game1, params.game2) },
    { label: "Song length", value: `~${formatSeconds(normalReveal.nextMs)}` },
    {
      label: "Reveals",
      value: `album ${formatSeconds(normalReveal.albumMs)} · title ${formatSeconds(normalReveal.titleMs)} · artist ${formatSeconds(normalReveal.artistMs)}`,
    },
    { label: "Challenge song", value: formatSeconds(challengeReveal.nextMs) },
  ]);
  doc.y -= 7 * MM;
}

/** Bold block heading with a rule under it, sized for a column. */
function columnHeading(doc: Doc, x: number, width: number, y: number, title: string, aside?: string): number {
  doc.text(title.toUpperCase(), x, y - 12, { size: 14, bold: true });
  if (aside) doc.textRight(aside.toUpperCase(), x + width, y - 11, { size: 6.8, bold: true, color: MUTE });
  doc.rule(y - 18, { x, width, thickness: 1.2 });
  return y - 18;
}

function drawRunningOrder(doc: Doc, rows: ScheduleRow[], x: number, width: number, top: number): number {
  let y = columnHeading(doc, x, width, top, "Running order", "Pulled live from events");
  const badge = 15;
  const textX = x + badge + 8;
  const textW = width - (textX - x);
  rows.forEach((row, index) => {
    const titleLines = wrapLines(row.title, doc.fontFor(true), 9.6, textW);
    const noteLines = wrapLines(row.note, doc.fontFor(false), 8.2, textW).slice(0, 3);
    const rowH = Math.max(badge + 8, 6 + titleLines.length * 11.5 + noteLines.length * 10 + 5);
    const rowTop = y;
    doc.page.drawRectangle({
      x,
      y: rowTop - 5 - badge,
      width: badge,
      height: badge,
      borderColor: BLACK,
      borderWidth: 1,
    });
    const num = String(index + 1);
    const numW = doc.fontFor(true).widthOfTextAtSize(num, 8);
    doc.text(num, x + (badge - numW) / 2, rowTop - 5 - badge / 2 - 2.9, { size: 8, bold: true });

    let ty = rowTop - 5 - 9.6 * 0.75 - 1;
    for (const line of titleLines) {
      doc.page.drawText(line, { x: textX, y: ty, size: 9.6, font: doc.fontFor(true), color: BLACK });
      ty -= 11.5;
    }
    for (const line of noteLines) {
      doc.page.drawText(line, { x: textX, y: ty + 1, size: 8.2, font: doc.fontFor(false), color: MUTE });
      ty -= 10;
    }
    y = rowTop - rowH;
    if (index < rows.length - 1) doc.rule(y, { x: textX, width: textW, thickness: 0.45, color: RULE_SOFT });
  });
  return y;
}

function drawScoreCard(doc: Doc, x: number, top: number, w: number, title: string, rows: Array<[string, string]>, footnote: string): number {
  const rowH = 17;
  const pad = 9;
  const h = pad + 14 + 6 + rows.length * rowH + 4 + 10 + pad;
  doc.page.drawRectangle({ x, y: top - h, width: w, height: h, borderColor: BLACK, borderWidth: 1.4 });
  doc.text(title.toUpperCase(), x + pad, top - pad - 10, { size: 12, bold: true });
  let y = top - pad - 14 - 6;
  rows.forEach(([label, points], i) => {
    doc.text(label, x + pad, y - 11, { size: 9.5, bold: true });
    doc.textRight(points, x + w - pad, y - 12, { size: 14, bold: true });
    y -= rowH;
    if (i < rows.length - 1) {
      doc.page.drawLine({
        start: { x: x + pad, y: y + 1 },
        end: { x: x + w - pad, y: y + 1 },
        thickness: 0.45,
        color: RULE_SOFT,
        dashArray: [1, 2],
      });
    }
  });
  doc.text(footnote, x + pad, y - 10, { size: 8, color: MUTE });
  return top - h;
}

function drawCallAndResponse(doc: Doc, x: number, top: number, w: number, style: PrintStyle): number {
  const pad = 9;
  const text =
    'Call-and-response: when you say "Cards down", the room says "Eyes up". Use it to pull focus before every Party Mode moment.';
  const lines = wrapLines(text, doc.fontFor(false), 8.4, w - 2 * pad);
  const h = pad + 16 + 18 + 6 + lines.length * 10.5 + pad;
  doc.page.drawRectangle({ x, y: top - h, width: w, height: h, borderColor: BLACK, borderWidth: 2.2 });
  doc.text("CARDS DOWN?", x + pad, top - pad - 13, { size: 16, bold: true });
  doc.text("EYES UP!", x + pad, top - pad - 31, { size: 16, bold: true });
  if (style !== "classic") drawCornerOrnament(doc.page, style, x + w - pad - 9, top - pad - 11, 13);
  let y = top - pad - 34 - 6;
  for (const line of lines) {
    doc.page.drawText(line, { x: x + pad, y: y - 8, size: 8.4, font: doc.fontFor(false), color: BODY });
    y -= 10.5;
  }
  return top - h;
}

function drawAtAGlance(doc: Doc, rows: ScheduleRow[], style: PrintStyle): void {
  const gap = 7 * MM;
  const leftW = CONTENT_W * 0.58;
  const rightW = CONTENT_W - leftW - gap;
  const rightX = MARGIN_X + leftW + gap;
  const top = doc.y;

  const leftBottom = drawRunningOrder(doc, rows, MARGIN_X, leftW, top);

  let y = columnHeading(doc, rightX, rightW, top, "Points");
  y -= 4 * MM;
  y = drawScoreCard(doc, rightX, y, rightW, "Music Bingo", [
    ["1 line", "15"],
    ["2 lines", "25"],
    ["Full house", "50"],
  ], "First to call gets the points");
  y -= 4 * MM;
  y = drawScoreCard(doc, rightX, y, rightW, "KaraFun Quiz", [
    ["1st place", "30"],
    ["2nd place", "20"],
    ["3rd place", "10"],
  ], "Mobile quiz - two rounds");
  y -= 5 * MM;
  y = drawCallAndResponse(doc, rightX, y, rightW, style);

  doc.y = Math.min(leftBottom, y);
}

/** Numbered section heading: black square badge, title and an optional cue. */
function sectionHeading(doc: Doc, number: number, title: string, cue?: string): void {
  doc.ensure(70);
  const y = doc.y;
  const badge = 20;
  doc.page.drawRectangle({ x: MARGIN_X, y: y - badge, width: badge, height: badge, color: BLACK });
  const numberText = String(number);
  const numberW = doc.fontFor(true).widthOfTextAtSize(numberText, 11);
  doc.page.drawText(numberText, {
    x: MARGIN_X + (badge - numberW) / 2,
    y: y - badge / 2 - 11 * 0.36,
    size: 11,
    font: doc.fontFor(true),
    color: WHITE,
  });
  const titleSize = 16;
  doc.text(title.toUpperCase(), MARGIN_X + badge + 9, y - badge / 2 - titleSize * 0.36, { size: titleSize, bold: true });
  if (cue) doc.textRight(cue.toUpperCase(), PAGE_W - MARGIN_X, y - badge / 2 - 7 * 0.36, { size: 7, bold: true, color: MUTE });
  doc.rule(y - badge - 6, { thickness: 1.2 });
  doc.y = y - badge - 6 - 14;
}

function paragraph(doc: Doc, text: string, opts: { size?: number } = {}): void {
  const size = opts.size ?? 9.6;
  const lines = wrapLines(text, doc.fontFor(false), size, CONTENT_W);
  doc.ensure(lines.length * 13 + 4);
  for (const line of lines) {
    doc.page.drawText(line, { x: MARGIN_X, y: doc.y, size, font: doc.fontFor(false), color: BODY });
    doc.y -= 13;
  }
  doc.y -= 3;
}

function bullet(doc: Doc, text: string): void {
  const size = 9.4;
  const textX = MARGIN_X + 8 * MM;
  const maxW = PAGE_W - MARGIN_X - textX;
  const lines = wrapLines(text, doc.fontFor(false), size, maxW);
  doc.ensure(lines.length * 12.5 + 4);
  doc.page.drawRectangle({ x: MARGIN_X + 2.5 * MM, y: doc.y + 2.2, width: 3.6, height: 3.6, color: BLACK });
  for (const line of lines) {
    doc.page.drawText(line, { x: textX, y: doc.y, size, font: doc.fontFor(false), color: BODY });
    doc.y -= 12.5;
  }
  doc.y -= 3;
}

function scriptBlock(doc: Doc, cue: string, line: string): void {
  const lineSize = 10.4;
  const x = MARGIN_X + 7 * MM;
  const maxW = PAGE_W - MARGIN_X - x;
  const lines = wrapLines(`"${line}"`, doc.fontFor(true), lineSize, maxW);
  const blockH = 13 + lines.length * 13.5 + 2;
  doc.ensure(blockH + 10);
  const topY = doc.y + 8;
  doc.page.drawRectangle({ x: MARGIN_X, y: topY - blockH, width: 3, height: blockH, color: BLACK });
  doc.text(cue.toUpperCase(), x, doc.y, { size: 7.2, bold: true, color: MUTE });
  doc.y -= 14;
  for (const wrapped of lines) {
    doc.page.drawText(wrapped, { x, y: doc.y, size: lineSize, font: doc.fontFor(true), color: BLACK });
    doc.y -= 13.5;
  }
  doc.y -= 10;
}

function drawEventRow(doc: Doc, event: NormalisedEvent): void {
  const tileW = 17 * MM;
  const textX = MARGIN_X + tileW + 5 * MM;
  const textW = PAGE_W - MARGIN_X - textX;
  const nameLines = wrapLines(event.name, doc.fontFor(true), 12, textW).slice(0, 2);
  const meta = [event.dateFormatted, event.time, event.price].filter((part) => part.trim()).join("  ·  ");
  const description = event.description.trim() || event.highlights.slice(0, 2).join(", ");
  const descLines = wrapLines(description, doc.fontFor(false), 8.8, textW).slice(0, 3);
  const url = event.eventUrl ? event.eventUrl.replace(/^https?:\/\//i, "").replace(/^www\./i, "") : "";
  const urlLines = url ? wrapLines(url, doc.fontFor(false), 7.6, textW).slice(0, 1) : [];
  const textH = nameLines.length * 14 + 12 + descLines.length * 11.5 + urlLines.length * 10;
  const tileH = 17 * MM;
  const h = Math.max(tileH, textH) + 6 * MM;

  doc.ensure(h);
  const top = doc.y;
  // Date tile.
  const tileTop = top - 3 * MM;
  doc.page.drawRectangle({ x: MARGIN_X, y: tileTop - tileH, width: tileW, height: tileH, borderColor: BLACK, borderWidth: 1.2 });
  const cx = MARGIN_X + tileW / 2;
  const centred = (s: string, size: number, y: number): void => {
    const safe = sanitizeText(s, doc.fontFor(true));
    doc.page.drawText(safe, { x: cx - doc.fontFor(true).widthOfTextAtSize(safe, size) / 2, y, size, font: doc.fontFor(true), color: BLACK });
  };
  centred(event.dayOfWeek.toUpperCase(), 7, tileTop - 11);
  centred(event.dayNumber, 19, tileTop - tileH / 2 - 6.5);
  centred(event.monthShort.toUpperCase(), 7, tileTop - tileH + 6);

  let y = tileTop - 10;
  for (const line of nameLines) {
    doc.page.drawText(line, { x: textX, y, size: 12, font: doc.fontFor(true), color: BLACK });
    y -= 14;
  }
  doc.text(meta.toUpperCase(), textX, y - 1, { size: 8, bold: true, color: MUTE });
  y -= 13;
  for (const line of descLines) {
    doc.page.drawText(line, { x: textX, y, size: 8.8, font: doc.fontFor(false), color: BODY });
    y -= 11.5;
  }
  for (const line of urlLines) {
    doc.page.drawText(line, { x: textX, y: y - 1, size: 7.6, font: doc.fontFor(false), color: MUTE });
  }
  doc.y = top - h;
  doc.rule(doc.y, { thickness: 0.45, color: RULE_SOFT });
}

/** Every upcoming event the feed returns (it sends at most 12), for the closing plug. */
export const RUN_SHEET_MAX_EVENTS = 12;

function drawUpcomingEvents(doc: Doc, params: RenderRunSheetPdfParams): void {
  sectionHeading(doc, 5, "Upcoming events", "Mention at the end");
  const events = params.upcomingEvents?.slice(0, RUN_SHEET_MAX_EVENTS) ?? [];
  if (events.length === 0) {
    const websiteUrl = params.brandConfig?.website_url?.trim();
    paragraph(
      doc,
      websiteUrl
        ? `No upcoming events were returned by the feed. Point guests to ${websiteUrl} or add the next events before printing.`
        : "No upcoming events were returned by the feed. Add the next events before printing.",
    );
    return;
  }
  paragraph(
    doc,
    "Use these as the final plug while the Thank You screen is up. Keep it short and point people to the QR code or website.",
  );
  doc.rule(doc.y + 4, { thickness: 1.2 });
  for (const event of events) drawEventRow(doc, event);
}

/** Event, date and page number along the foot of every page. */
function drawPageFooters(pdf: PDFDocument, fonts: FontPair, label: string): void {
  const pages = pdf.getPages();
  pages.forEach((page, i) => {
    const y = MARGIN_BOTTOM;
    page.drawLine({ start: { x: MARGIN_X, y: y + 11 }, end: { x: PAGE_W - MARGIN_X, y: y + 11 }, thickness: 0.6, color: RULE_SOFT });
    const safe = sanitizeText(label, fonts.regular);
    page.drawText(safe, { x: MARGIN_X, y, size: 7.5, font: fonts.regular, color: MUTE });
    const pageLabel = `Page ${i + 1} of ${pages.length}`;
    page.drawText(pageLabel, {
      x: PAGE_W - MARGIN_X - fonts.bold.widthOfTextAtSize(pageLabel, 7.5),
      y,
      size: 7.5,
      font: fonts.bold,
      color: MUTE,
    });
  });
}

export async function renderRunSheetPdf(params: RenderRunSheetPdfParams): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const fonts: FontPair = { regular, bold };
  const doc = new Doc(pdf, fonts);
  const style: PrintStyle = params.style ?? "classic";

  const logo = params.logoPngBytes && params.logoPngBytes.length
    ? await pdf.embedPng(params.logoPngBytes)
    : null;

  const eventDate = formatEventDateWithWeekdayDisplay(params.eventDateInput) || params.eventDateInput || "";
  const game1Theme = normalizeGameTheme(params.game1.theme);
  const game2Theme = normalizeGameTheme(params.game2.theme);

  const normalSongMs =
    Number.isFinite(params.normalSongSeconds) && (params.normalSongSeconds as number) > 0
      ? Math.round((params.normalSongSeconds as number) * 1000)
      : DEFAULT_REVEAL_CONFIG.nextMs;
  const normalReveal: RevealConfig = makeRevealConfigForSongPlayMs(normalSongMs);
  const schedule = buildSchedule(params, game1Theme, game2Theme);
  const venueName = params.brandConfig?.name?.trim() || "The Anchor";

  // Page 1: at a glance.
  drawHeader(doc, params, logo, eventDate, style);
  drawFacts(doc, params, normalReveal);
  drawAtAGlance(doc, schedule, style);

  // Page 2: running the room.
  doc.newPage();
  sectionHeading(doc, 1, "Core idea for the night");
  paragraph(
    doc,
    "Music bingo is a party with a game running through it. The music comes first - the bingo gives the night structure.",
  );
  bullet(doc, "People should listen enough to mark their cards, then sing, laugh, dance in their seats and get involved.");
  bullet(doc, "Run two clear modes: PLAY MODE for listening and marking cards, and PARTY MODE for card-down moments.");
  bullet(doc, "The aim is not quiet bingo - it is a high-energy, interactive music night where the room feels involved from start to finish.");
  doc.y -= 5 * MM;

  sectionHeading(doc, 2, "Opening remarks", "Say at the start");
  scriptBlock(
    doc,
    "Opening line",
    `Welcome to Music Bingo at ${venueName}. This is not quiet bingo. This is a party with a game running through it - so sing along, dance in your seats, get involved and make some noise.`,
  );
  scriptBlock(
    doc,
    "How to play",
    "You'll hear a clip of a song. If that song is on your card, mark it off. When you get 1 line, 2 lines or a full house, shout loudly and quickly. First person to call gets the points - so don't be shy.",
  );
  scriptBlock(
    doc,
    "Energy rule",
    "Most songs are quick so the game keeps moving. But when I call CARD DOWN, EYES UP, the game pauses for a big singalong, dance moment or room challenge - that means you're not missing anything on your card.",
  );
  doc.y -= 3 * MM;

  sectionHeading(doc, 3, "Game rules & points", "Points on page 1");
  bullet(doc, "Two separate Music Bingo games, each using a different song list.");
  bullet(doc, `${formatSeconds(normalReveal.nextMs)} per song unless audience participation is high. Keep it moving unless there is a big room moment.`);
  bullet(doc, "Each game is capped at 50 songs.");
  bullet(doc, "Keep bonus points simple - don't over-explain the scoring during the night.");
  doc.y -= 5 * MM;

  sectionHeading(doc, 4, "Energy control - keep the room up");
  bullet(doc, "PLAY MODE for normal music bingo: listen, mark your sheet, build tension.");
  bullet(doc, "PARTY MODE for planned energy spikes: card down, eyes up, everyone joins in.");
  bullet(doc, "Don't make people dance and mark sheets at once - give them permission to pause the card.");
  bullet(doc, "Use short stand-up or hands-up prompts. The room doesn't need a full dancefloor moment every time.");

  // Last page: everything coming up.
  doc.newPage();
  drawUpcomingEvents(doc, params);

  const eventName = params.eventName?.trim() || "Music Bingo with Nikki";
  drawPageFooters(pdf, fonts, `${eventName}  ·  ${venueName}  ·  ${eventDate}`);

  const bytes = await pdf.save();
  return new Uint8Array(bytes);
}

export function makeRunSheetFilename(eventDate: string): string {
  return `run-sheet-${sanitizeFilenamePart(eventDate, "event")}.pdf`;
}
