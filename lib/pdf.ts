import fs from "node:fs/promises";
import path from "node:path";

import QRCode from "qrcode";
import { PDFDocument, PDFFont, PDFImage, PDFPage, StandardFonts, rgb } from "pdf-lib";
import sharp from "sharp";

import type { Card, FooterQrItem } from "@/lib/types";
import type { NormalisedEvent } from "@/lib/eventFeed";
import type { BrandConfig } from "@/lib/brands/types";
import { sanitizeFilenamePart } from "@/lib/utils";
import type { PrintStyle } from "@/lib/printStyle";
import {
  drawBauble,
  drawConfetti,
  drawCornerOrnament,
  drawHeaderDecor,
  drawHolly,
  drawSnowflake,
  drawStar,
} from "@/lib/pdfDecor";

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;

function mmToPt(mm: number): number {
  return (mm * 72) / 25.4;
}

type RenderOptions = {
  eventDate: string;
  theme?: string;
  footerItems?: FooterQrItem[];
  logoLeftPngBytes?: Uint8Array | null;
  logoRightPngBytes?: Uint8Array | null;
  showCardId?: boolean;
  brandConfig?: BrandConfig | null;
  /** Black-ink decoration set; Classic when absent. */
  style?: PrintStyle;
};

type PublicAssetLoadOptions = {
  origin?: string; // e.g. "https://your-app.vercel.app"
};


async function qrPng(url: string): Promise<Uint8Array> {
  const buf = await QRCode.toBuffer(url, {
    type: "png",
    errorCorrectionLevel: "M",
    margin: 1,
    scale: 6,
  });
  return new Uint8Array(buf);
}

const fontCharacterSetCache = new WeakMap<PDFFont, Set<number>>();

function getFontCharacterSet(font: PDFFont): Set<number> {
  const cached = fontCharacterSetCache.get(font);
  if (cached) return cached;
  const characterSet = new Set(font.getCharacterSet());
  fontCharacterSetCache.set(font, characterSet);
  return characterSet;
}

function isCombiningMark(codePoint: number): boolean {
  return (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
  );
}

function appendSingleSpace(text: string): string {
  return text.length === 0 || /[\s\n]$/.test(text) ? text : `${text} `;
}

function sanitizePdfText(text: string, font: PDFFont): string {
  const characterSet = getFontCharacterSet(font);
  const normalized = text
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[\u200b-\u200d\ufeff]/g, "");

  let safe = "";
  for (const char of normalized) {
    if (char === "\n") {
      safe += "\n";
      continue;
    }
    if (char === "\t") {
      safe = appendSingleSpace(safe);
      continue;
    }

    const codePoint = char.codePointAt(0);
    if (codePoint === undefined) continue;

    if (characterSet.has(codePoint)) {
      safe += char;
    } else if (!isCombiningMark(codePoint)) {
      safe = appendSingleSpace(safe);
    }
  }

  return safe
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

function wrapTextLines(params: {
  text: string;
  maxWidth: number;
  font: PDFFont;
  fontSize: number;
  minFontSize: number;
  maxHeight: number;
  leadingRatio: number;
}): { lines: string[]; fontSize: number; lineHeight: number } {
  const { maxWidth, font, minFontSize, maxHeight, leadingRatio } = params;
  const safeText = sanitizePdfText(params.text, font);
  const paragraphs = safeText
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) {
    return { lines: [], fontSize: params.fontSize, lineHeight: params.fontSize };
  }

  const truncateToWidth = (s: string, size: number): string => {
    if (font.widthOfTextAtSize(s, size) <= maxWidth) return s;
    let cut = s;
    while (cut.length > 0 && font.widthOfTextAtSize(`${cut}...`, size) > maxWidth) {
      cut = cut.slice(0, -1);
    }
    return cut.length ? `${cut}...` : "...";
  };

  const wrapWordsAtSize = (words: string[], size: number): string[] => {
    const out: string[] = [];
    let current = "";
    for (const word of words) {
      const trial = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(trial, size) <= maxWidth) {
        current = trial;
        continue;
      }
      if (current) {
        out.push(current);
        current = word;
      } else {
        out.push(truncateToWidth(word, size));
        current = "";
      }
    }
    if (current) out.push(current);
    return out;
  };

  const wrapAtSize = (size: number): string[] => {
    const lines: string[] = [];
    for (const para of paragraphs) {
      const words = para.split(/\s+/).filter(Boolean);
      if (words.length === 0) continue;
      lines.push(...wrapWordsAtSize(words, size));
    }
    return lines;
  };

  let fontSize = params.fontSize;
  let lines = wrapAtSize(fontSize);

  while (fontSize > minFontSize) {
    const lineHeight = font.heightAtSize(fontSize) * leadingRatio;
    if (lines.length * lineHeight <= maxHeight) break;
    fontSize -= 0.5;
    lines = wrapAtSize(fontSize);
  }

  const lineHeight = font.heightAtSize(fontSize) * leadingRatio;
  if (lines.length * lineHeight > maxHeight) {
    const maxLines = Math.max(1, Math.floor(maxHeight / lineHeight));
    lines = lines.slice(0, maxLines);
    if (lines.length) {
      lines[lines.length - 1] = truncateToWidth(lines[lines.length - 1], fontSize);
    }
  }

  return { lines, fontSize, lineHeight };
}

// ---------------------------------------------------------------------------
// Card cell text: always shown in full
// ---------------------------------------------------------------------------

export type CellTextFit = { lines: string[]; fontSize: number; lineHeight: number };

const CELL_MAX_FONT = 11;
const CELL_MIN_FONT = 4.5;
const CELL_LEADING = 1.12;

function greedyWrap(words: string[], font: PDFFont, size: number, limit: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const trial = current ? `${current} ${word}` : word;
    if (!current || font.widthOfTextAtSize(trial, size) <= limit) {
      current = trial;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Same number of lines, but as even as possible, so a title never ends on a
 * lonely last word ("Blame It on the / Boogie" becomes "Blame It / on the
 * Boogie").
 */
function balancedWrap(words: string[], font: PDFFont, size: number, maxWidth: number): string[] {
  const greedy = greedyWrap(words, font, size, maxWidth);
  if (greedy.length < 2) return greedy;
  const widest = Math.max(...words.map((w) => font.widthOfTextAtSize(w, size)));
  let lo = widest;
  let hi = maxWidth;
  let best = greedy;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    const trial = greedyWrap(words, font, size, mid);
    if (trial.length <= greedy.length) {
      best = trial;
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return best;
}

/** Splits a word that is wider than the cell even at the smallest size. */
function hardBreak(word: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (const ch of word) {
    if (current && font.widthOfTextAtSize(`${current}${ch}-`, size) > maxWidth) {
      parts.push(`${current}-`);
      current = ch;
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * Fits a song title or artist into a card cell without ever cutting it short:
 * the largest size (up to 11pt) at which every word fits the width and every
 * line fits the height, with lines balanced. Below 4.5pt an over-long word is
 * broken with a hyphen rather than trimmed.
 */
export function fitCellText(params: {
  text: string;
  font: PDFFont;
  maxWidth: number;
  maxHeight: number;
  maxFontSize?: number;
  minFontSize?: number;
}): CellTextFit {
  const { font, maxWidth, maxHeight } = params;
  const maxSize = params.maxFontSize ?? CELL_MAX_FONT;
  const minSize = params.minFontSize ?? CELL_MIN_FONT;
  const words = sanitizePdfText(params.text, font).split(/\s+/).filter(Boolean);
  if (words.length === 0) return { lines: [], fontSize: maxSize, lineHeight: maxSize };

  for (let size = maxSize; size >= minSize - 1e-9; size -= 0.25) {
    if (words.some((w) => font.widthOfTextAtSize(w, size) > maxWidth)) continue;
    const lines = balancedWrap(words, font, size, maxWidth);
    const lineHeight = size * CELL_LEADING;
    if (lines.length * lineHeight <= maxHeight) return { lines, fontSize: size, lineHeight };
  }

  const size = minSize;
  const broken = words.flatMap((w) =>
    font.widthOfTextAtSize(w, size) > maxWidth ? hardBreak(w, font, size, maxWidth) : [w],
  );
  return { lines: greedyWrap(broken, font, size, maxWidth), fontSize: size, lineHeight: size * CELL_LEADING };
}

// ---------------------------------------------------------------------------
// Shared sheet header (cards and What's On)
// ---------------------------------------------------------------------------

const SHEET_MARGIN_X = mmToPt(9);
const SHEET_HEADER_H = mmToPt(24);

type HeaderLine = { text: string; bold?: boolean; muted?: boolean };

/**
 * Logo and title on the left, a right-aligned block of lines flush with the
 * right margin, and the style's decoration in the space between. Only one logo
 * is drawn: the white "light" logo used to sit in the right corner, where it
 * was invisible on paper but still pushed the date away from the margin.
 */
async function drawSheetHeader(
  pdf: PDFDocument,
  page: PDFPage,
  opts: {
    title: string;
    lines: HeaderLine[];
    logo: PDFImage | null;
    font: PDFFont;
    fontBold: PDFFont;
    style: PrintStyle;
    seed: number;
  },
): Promise<number> {
  void pdf;
  const pageW = page.getWidth();
  const top = page.getHeight();
  const bottom = top - SHEET_HEADER_H;
  const centreY = (top + bottom) / 2;
  const left = SHEET_MARGIN_X;
  const right = pageW - SHEET_MARGIN_X;

  let titleX = left;
  if (opts.logo) {
    const scale = Math.min(mmToPt(36) / opts.logo.width, mmToPt(13) / opts.logo.height);
    const w = opts.logo.width * scale;
    const h = opts.logo.height * scale;
    page.drawImage(opts.logo, { x: left, y: centreY - h / 2, width: w, height: h });
    titleX = left + w + mmToPt(4);
  }

  const titleSize = 26;
  const title = sanitizePdfText(opts.title, opts.fontBold);
  page.drawText(title, {
    x: titleX,
    y: centreY - titleSize * 0.36,
    size: titleSize,
    font: opts.fontBold,
    color: rgb(0, 0, 0),
  });
  const titleEnd = titleX + opts.fontBold.widthOfTextAtSize(title, titleSize);

  const metaSize = 10;
  const metaGap = 3.5;
  const lines = opts.lines
    .map((line) => ({ ...line, text: sanitizePdfText(line.text, line.bold ? opts.fontBold : opts.font) }))
    .filter((line) => line.text.length > 0);
  const blockH = lines.length * metaSize + (lines.length - 1) * metaGap;
  let baseline = centreY + blockH / 2 - metaSize * 0.8;
  let metaStart = right;
  for (const line of lines) {
    const font = line.bold ? opts.fontBold : opts.font;
    const w = font.widthOfTextAtSize(line.text, metaSize);
    page.drawText(line.text, {
      x: right - w,
      y: baseline,
      size: metaSize,
      font,
      color: line.muted ? rgb(0.3, 0.3, 0.3) : rgb(0, 0, 0),
    });
    metaStart = Math.min(metaStart, right - w);
    baseline -= metaSize + metaGap;
  }

  drawHeaderDecor(
    page,
    opts.style,
    {
      x: titleEnd + mmToPt(5),
      y: bottom + mmToPt(2),
      width: metaStart - mmToPt(5) - (titleEnd + mmToPt(5)),
      height: SHEET_HEADER_H - mmToPt(2),
      hangFromY: top,
    },
    opts.seed,
  );

  page.drawLine({ start: { x: 0, y: bottom }, end: { x: pageW, y: bottom }, thickness: 1.5, color: rgb(0, 0, 0) });
  return bottom;
}

function drawHatchedFreeCell(page: PDFPage, opts: {
  x: number;
  y: number;
  width: number;
  height: number;
  color: ReturnType<typeof rgb>;
}): void {
  const spacing = mmToPt(3.1);
  const thickness = 1.7;

  for (let offset = -opts.height; offset <= opts.width; offset += spacing) {
    const points: Array<{ x: number; y: number }> = [];

    const bottomX = offset;
    if (bottomX >= 0 && bottomX <= opts.width) points.push({ x: bottomX, y: 0 });

    const topX = opts.height + offset;
    if (topX >= 0 && topX <= opts.width) points.push({ x: topX, y: opts.height });

    const leftY = -offset;
    if (leftY >= 0 && leftY <= opts.height) points.push({ x: 0, y: leftY });

    const rightY = opts.width - offset;
    if (rightY >= 0 && rightY <= opts.height) points.push({ x: opts.width, y: rightY });

    if (points.length >= 2) {
      page.drawLine({
        start: { x: opts.x + points[0]!.x, y: opts.y + points[0]!.y },
        end: { x: opts.x + points[1]!.x, y: opts.y + points[1]!.y },
        thickness,
        color: opts.color,
      });
    }
  }
}

/** The blank square on each row: hatching for Classic, an ornament otherwise. */
function drawFreeCell(page: PDFPage, opts: {
  x: number;
  y: number;
  width: number;
  height: number;
  fontBold: PDFFont;
  style: PrintStyle;
  index: number;
}): void {
  const { x, y, width, height, style } = opts;
  const labelSize = 7;
  const label = "FREE";
  const labelW = opts.fontBold.widthOfTextAtSize(label, labelSize);

  if (style === "classic") {
    drawHatchedFreeCell(page, { x, y, width, height, color: rgb(0.86, 0.86, 0.86) });
    const pad = 3;
    page.drawRectangle({
      x: x + (width - labelW) / 2 - pad,
      y: y + height / 2 - labelSize / 2 - pad,
      width: labelW + 2 * pad,
      height: labelSize + 2 * pad,
      color: rgb(1, 1, 1),
    });
    page.drawText(label, {
      x: x + (width - labelW) / 2,
      y: y + height / 2 - labelSize * 0.36,
      size: labelSize,
      font: opts.fontBold,
      color: rgb(0.3, 0.3, 0.3),
    });
    return;
  }

  const r = Math.min(width, height) * 0.24;
  const cx = x + width / 2;
  const cy = y + height / 2 + labelSize * 0.6;
  if (style === "christmas") {
    const patterns = ["band", "dots", "zigzag"] as const;
    drawBauble(page, { cx, cy: cy - r * 0.1, r, pattern: patterns[opts.index % 3], hangY: y + height - 3 });
  } else {
    drawStar(page, { cx, cy, r: r * 1.15, width: 1 });
    const confettiBottom = y + labelSize * 2.4;
    drawConfetti(page, { x: x + 3, y: confettiBottom, width: width - 6, height: y + height - 3 - confettiBottom }, {
      count: 5,
      seed: 31 + opts.index,
      size: 2.4,
    });
  }
  page.drawText(label, {
    x: cx - labelW / 2,
    y: y + labelSize * 0.9,
    size: labelSize,
    font: opts.fontBold,
    color: rgb(0, 0, 0),
  });
}

export async function renderCardsPdf(cards: Card[], opts: RenderOptions): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const style: PrintStyle = opts.style ?? "classic";

  const black = rgb(0, 0, 0);
  // Soft grey inner rules and muted footer ink (greyscale, prints in black).
  const softLine = rgb(0.53, 0.53, 0.53);
  const muted = rgb(0.33, 0.33, 0.33);

  const pageW = A4_WIDTH;
  const pageH = A4_HEIGHT;

  const bodyPadX = SHEET_MARGIN_X;
  const bodyPadY = mmToPt(6);
  const rowGap = mmToPt(6);

  const CARDS_PER_PAGE = 3;
  const GRID_COLS = 6;
  const GRID_ROWS = 3;

  const cardHeaderH = mmToPt(10);
  const cardFooterH = mmToPt(5.5);

  const bodyTop = pageH - SHEET_HEADER_H;
  const cardW = pageW - 2 * bodyPadX;
  const cardH = (bodyTop - 2 * bodyPadY - (CARDS_PER_PAGE - 1) * rowGap) / CARDS_PER_PAGE;
  const gridH = cardH - cardHeaderH - cardFooterH;
  const cellW = cardW / GRID_COLS;
  const cellH = gridH / GRID_ROWS;

  const logoImage =
    opts.logoLeftPngBytes && opts.logoLeftPngBytes.length ? await pdf.embedPng(opts.logoLeftPngBytes) : null;

  const showCardId = opts.showCardId ?? true;
  const totalPages = Math.ceil(cards.length / CARDS_PER_PAGE);
  const venueName = opts.brandConfig?.name?.trim() || "Music Bingo";

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const page = pdf.addPage([pageW, pageH]);

    // The theme is on every card, so the sheet header carries venue and date.
    await drawSheetHeader(pdf, page, {
      title: "MUSIC BINGO",
      lines: [
        { text: venueName, bold: true },
        { text: opts.eventDate },
      ],
      logo: logoImage,
      font,
      fontBold,
      style,
      seed: 11,
    });

    for (let ci = 0; ci < CARDS_PER_PAGE; ci++) {
      const cardIdx = pageIdx * CARDS_PER_PAGE + ci;
      if (cardIdx >= cards.length) break;
      const card = cards[cardIdx]!;

      const cardX = bodyPadX;
      const cardY = bodyTop - bodyPadY - ci * (cardH + rowGap) - cardH;
      const headerBandBottom = cardY + cardH - cardHeaderH;
      const footerBandTop = cardY + cardFooterH;
      const gridX = cardX;
      const gridY = footerBandTop;

      // --- Header band: theme (left), ornament and #NNN (right) ---
      const headerPad = mmToPt(3);
      const headerBandCenterY = headerBandBottom + cardHeaderH / 2;
      const numberText = `#${String(cardIdx + 1).padStart(3, "0")}`;
      const numberSize = 13;
      const numberW = fontBold.widthOfTextAtSize(numberText, numberSize);
      const numberX = cardX + cardW - headerPad - numberW;
      page.drawText(numberText, {
        x: numberX,
        y: headerBandCenterY - numberSize * 0.36,
        size: numberSize,
        font: fontBold,
        color: black,
      });
      let themeMaxRight = numberX - mmToPt(3);
      if (style !== "classic") {
        const ornamentSize = cardHeaderH * (style === "christmas" ? 0.62 : 0.5);
        const ornamentX = numberX - mmToPt(2.5) - ornamentSize * 0.95;
        drawCornerOrnament(page, style, ornamentX, headerBandCenterY, ornamentSize);
        themeMaxRight = ornamentX - ornamentSize - mmToPt(2);
      }

      if (opts.theme) {
        const themeLabel = sanitizePdfText(opts.theme.toUpperCase(), fontBold);
        const themeMaxW = themeMaxRight - (cardX + headerPad);
        let themeSize = 11;
        while (themeSize > 7 && fontBold.widthOfTextAtSize(themeLabel, themeSize) > themeMaxW) themeSize -= 0.25;
        page.drawText(themeLabel, {
          x: cardX + headerPad,
          y: headerBandCenterY - themeSize * 0.36,
          size: themeSize,
          font: fontBold,
          color: black,
        });
      }

      // --- Grid: free cells first, then rules, then text ---
      for (let idx = 0; idx < GRID_COLS * GRID_ROWS; idx++) {
        const row = Math.floor(idx / GRID_COLS);
        const col = idx % GRID_COLS;
        if ((card.items[idx] ?? "").trim().length > 0) continue;
        drawFreeCell(page, {
          x: gridX + col * cellW,
          y: gridY + (GRID_ROWS - 1 - row) * cellH,
          width: cellW,
          height: cellH,
          fontBold,
          style,
          index: cardIdx * 3 + row,
        });
      }

      for (let c = 1; c < GRID_COLS; c++) {
        page.drawLine({
          start: { x: gridX + c * cellW, y: gridY },
          end: { x: gridX + c * cellW, y: gridY + gridH },
          thickness: 0.6,
          color: softLine,
        });
      }
      for (let r = 1; r < GRID_ROWS; r++) {
        page.drawLine({
          start: { x: gridX, y: gridY + r * cellH },
          end: { x: gridX + cardW, y: gridY + r * cellH },
          thickness: 0.6,
          color: softLine,
        });
      }

      const padX = 4;
      const padY = 4;
      for (let idx = 0; idx < GRID_COLS * GRID_ROWS; idx++) {
        const text = card.items[idx] ?? "";
        if (text.trim().length === 0) continue;
        const row = Math.floor(idx / GRID_COLS);
        const col = idx % GRID_COLS;
        const cX = gridX + col * cellW;
        const cY = gridY + (GRID_ROWS - 1 - row) * cellH;
        const innerW = cellW - 2 * padX;
        const innerH = cellH - 2 * padY;
        const { lines, fontSize, lineHeight } = fitCellText({ text, font, maxWidth: innerW, maxHeight: innerH });

        // Centre on the visible ink (cap height), not the font box, so a
        // one-line name sits in the true middle of the square.
        const capH = fontSize * 0.72;
        const blockH = (lines.length - 1) * lineHeight + capH;
        const firstBaseline = cY + cellH / 2 + blockH / 2 - capH;
        for (let li = 0; li < lines.length; li++) {
          const line = lines[li]!;
          const lineW = font.widthOfTextAtSize(line, fontSize);
          page.drawText(line, {
            x: cX + (cellW - lineW) / 2,
            y: firstBaseline - li * lineHeight,
            size: fontSize,
            font,
            color: black,
          });
        }
      }

      // Band rules and the card border, drawn last so they stay crisp.
      page.drawLine({
        start: { x: cardX, y: headerBandBottom },
        end: { x: cardX + cardW, y: headerBandBottom },
        thickness: 1,
        color: black,
      });
      page.drawLine({
        start: { x: cardX, y: footerBandTop },
        end: { x: cardX + cardW, y: footerBandTop },
        thickness: 1,
        color: black,
      });
      page.drawRectangle({ x: cardX, y: cardY, width: cardW, height: cardH, borderColor: black, borderWidth: 1.4 });

      // --- Footer band: caption (left), ornaments (centre), card id (right) ---
      const footerPad = mmToPt(3);
      const footerSize = 6.5;
      const footerCenterY = cardY + cardFooterH / 2;
      page.drawText("Dab a song when you hear it", {
        x: cardX + footerPad,
        y: footerCenterY - footerSize * 0.36,
        size: footerSize,
        font,
        color: muted,
      });
      if (style === "christmas") {
        for (const dx of [-14, 0, 14]) {
          drawSnowflake(page, { cx: cardX + cardW / 2 + dx, cy: footerCenterY, r: cardFooterH * 0.3, width: 0.45 });
        }
      } else if (style === "party") {
        for (const dx of [-14, 0, 14]) {
          drawStar(page, { cx: cardX + cardW / 2 + dx, cy: footerCenterY, r: cardFooterH * 0.3, filled: dx === 0, width: 0.5 });
        }
      }
      if (showCardId) {
        const idLabel = sanitizePdfText(card.cardId, font);
        const idW = font.widthOfTextAtSize(idLabel, footerSize);
        page.drawText(idLabel, {
          x: cardX + cardW - footerPad - idW,
          y: footerCenterY - footerSize * 0.36,
          size: footerSize,
          font,
          color: muted,
        });
      }
    }
  }

  return pdf.save();
}

// ---------------------------------------------------------------------------
// What's On back page (printed on the back of every card sheet)
// ---------------------------------------------------------------------------

type EventsPageOptions = {
  events: NormalisedEvent[];
  logoLeftPngBytes?: Uint8Array | null;
  logoRightPngBytes?: Uint8Array | null;
  brandConfig?: BrandConfig | null;
  style?: PrintStyle;
};

/** Featured event plus up to six more: every event the page can hold well. */
export const WHATS_ON_MAX_EVENTS = 7;

/** "https://www.the-anchor.pub/" reads better as "the-anchor.pub" in print. */
export function displayUrl(url: string): string {
  return url.trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "");
}

function joinParts(parts: Array<string | undefined | null>): string {
  return parts.map((p) => (p ?? "").trim()).filter(Boolean).join("  ·  ");
}

async function drawQr(
  pdf: PDFDocument,
  page: PDFPage,
  url: string | null,
  x: number,
  y: number,
  size: number,
): Promise<boolean> {
  if (!url) return false;
  try {
    const image = await pdf.embedPng(await qrPng(url));
    page.drawImage(image, { x, y, width: size, height: size });
    return true;
  } catch {
    // A failed QR render is skipped; the pack must still generate.
    return false;
  }
}

/** Outlined date tile: weekday, big day number, month. */
function drawDateTile(
  page: PDFPage,
  fontBold: PDFFont,
  ev: NormalisedEvent,
  box: { x: number; y: number; width: number; height: number },
): void {
  const black = rgb(0, 0, 0);
  page.drawRectangle({ ...box, borderColor: black, borderWidth: 1.2 });
  const cx = box.x + box.width / 2;
  const dow = sanitizePdfText(ev.dayOfWeek.toUpperCase(), fontBold);
  const day = sanitizePdfText(ev.dayNumber, fontBold);
  const month = sanitizePdfText(ev.monthShort.toUpperCase(), fontBold);
  const daySize = Math.min(24, box.height * 0.42);
  const smallSize = Math.min(8.5, box.height * 0.16);
  const gapT = 5;
  const total = smallSize + gapT + daySize * 0.72 + gapT + smallSize;
  let y = box.y + box.height / 2 + total / 2 - smallSize * 0.72;
  page.drawText(dow, { x: cx - fontBold.widthOfTextAtSize(dow, smallSize) / 2, y, size: smallSize, font: fontBold, color: black });
  y -= gapT + daySize * 0.72;
  page.drawText(day, { x: cx - fontBold.widthOfTextAtSize(day, daySize) / 2, y, size: daySize, font: fontBold, color: black });
  y -= gapT + smallSize * 0.72 + 1;
  page.drawText(month, { x: cx - fontBold.widthOfTextAtSize(month, smallSize) / 2, y, size: smallSize, font: fontBold, color: black });
}

export async function renderEventsPage(
  pdf: PDFDocument,
  font: PDFFont,
  fontBold: PDFFont,
  opts: EventsPageOptions,
): Promise<void> {
  const pageW = A4_WIDTH;
  const pageH = A4_HEIGHT;
  const marginX = SHEET_MARGIN_X;
  const contentW = pageW - 2 * marginX;
  const black = rgb(0, 0, 0);
  const muted = rgb(0.3, 0.3, 0.3);
  const style: PrintStyle = opts.style ?? "classic";

  const logoImage =
    opts.logoLeftPngBytes && opts.logoLeftPngBytes.length ? await pdf.embedPng(opts.logoLeftPngBytes) : null;
  const page = pdf.addPage([pageW, pageH]);

  const venueName = opts.brandConfig?.name?.trim() || "The Anchor";
  const headerBottom = await drawSheetHeader(pdf, page, {
    title: "WHAT'S ON",
    lines: [
      { text: venueName, bold: true },
      { text: "More great nights out", muted: true },
    ],
    logo: logoImage,
    font,
    fontBold,
    style,
    seed: 23,
  });

  // --- Footer ---
  const website = displayUrl(opts.brandConfig?.website_url?.trim() || "the-anchor.pub");
  const footerText = sanitizePdfText(`Book online at ${website}, or just ask at the bar`, fontBold);
  const footerSize = 10;
  const footerRuleY = mmToPt(16);
  page.drawLine({ start: { x: marginX, y: footerRuleY }, end: { x: pageW - marginX, y: footerRuleY }, thickness: 1, color: black });
  const footerW = fontBold.widthOfTextAtSize(footerText, footerSize);
  const footerY = mmToPt(8);
  page.drawText(footerText, { x: (pageW - footerW) / 2, y: footerY, size: footerSize, font: fontBold, color: black });
  if (style === "christmas") {
    drawHolly(page, { cx: (pageW - footerW) / 2 - mmToPt(8), cy: footerY + 3.5, size: 12 });
    drawHolly(page, { cx: (pageW + footerW) / 2 + mmToPt(8), cy: footerY + 3.5, size: 12 });
  } else if (style === "party") {
    drawStar(page, { cx: (pageW - footerW) / 2 - mmToPt(6), cy: footerY + 3.5, r: 5, filled: true });
    drawStar(page, { cx: (pageW + footerW) / 2 + mmToPt(6), cy: footerY + 3.5, r: 5, filled: true });
  }

  const bodyTop = headerBottom - mmToPt(6);
  const bodyBottom = footerRuleY + mmToPt(5);

  const events = (opts.events ?? []).slice(0, WHATS_ON_MAX_EVENTS);
  if (events.length === 0) {
    const boxH = mmToPt(60);
    const boxY = bodyBottom + (bodyTop - bodyBottom - boxH) / 2;
    page.drawRectangle({ x: marginX, y: boxY, width: contentW, height: boxH, borderColor: black, borderWidth: 1.4 });
    const msg = sanitizePdfText(`See what's on at ${website}`, fontBold);
    const msgSize = 18;
    page.drawText(msg, {
      x: (pageW - fontBold.widthOfTextAtSize(msg, msgSize)) / 2,
      y: boxY + boxH / 2 - msgSize * 0.36,
      size: msgSize,
      font: fontBold,
      color: black,
    });
    return;
  }

  // --- Featured event ---
  const featured = events[0]!;
  const rest = events.slice(1);
  // A quiet month keeps the normal sizes and sits in the middle of the page,
  // rather than stretching boxes to fill it.
  const featuredH = mmToPt(rest.length === 0 ? 100 : rest.length > 3 ? 56 : 72);
  const listRowMax = mmToPt(34);
  const listHeadH = mmToPt(7) + 11 + mmToPt(4);
  const naturalH = featuredH + (rest.length ? listHeadH + rest.length * listRowMax : 0);
  const centreShift = Math.max(0, (bodyTop - bodyBottom - naturalH) / 2);
  const blockTop = bodyTop - centreShift;
  const featuredBottom = blockTop - featuredH;
  const featPad = mmToPt(5);
  page.drawRectangle({ x: marginX, y: featuredBottom, width: contentW, height: featuredH, borderColor: black, borderWidth: 2 });
  if (style !== "classic") drawCornerOrnament(page, style, marginX + contentW - mmToPt(7), blockTop - mmToPt(6), 14);

  const featQr = Math.min(mmToPt(36), featuredH - 2 * featPad - mmToPt(6));
  const featQrX = marginX + contentW - featPad - featQr;
  const hasFeatQr = Boolean(featured.eventUrl);
  const featTextX = marginX + featPad;
  const featTextMaxW = (hasFeatQr ? featQrX - mmToPt(6) : marginX + contentW - featPad) - featTextX;

  let cursor = blockTop - featPad;
  const eyebrow = "NEXT UP  ·  DON'T MISS";
  page.drawText(sanitizePdfText(eyebrow, fontBold), { x: featTextX, y: cursor - 8, size: 8, font: fontBold, color: muted });
  cursor -= 8 + mmToPt(3);

  const nameFit = wrapTextLines({
    text: featured.name.toUpperCase(),
    maxWidth: featTextMaxW,
    font: fontBold,
    fontSize: 30,
    minFontSize: 16,
    maxHeight: featuredH * 0.36,
    leadingRatio: 1.0,
  });
  for (let i = 0; i < nameFit.lines.length; i++) {
    page.drawText(nameFit.lines[i]!, {
      x: featTextX,
      y: cursor - nameFit.fontSize * 0.75 - i * nameFit.lineHeight,
      size: nameFit.fontSize,
      font: fontBold,
      color: black,
    });
  }
  cursor -= nameFit.lines.length * nameFit.lineHeight + mmToPt(2.5);

  const when = sanitizePdfText(joinParts([featured.dateFormatted, featured.time, featured.price]), fontBold);
  page.drawText(when, { x: featTextX, y: cursor - 11, size: 11.5, font: fontBold, color: black });
  cursor -= 11 + mmToPt(3.5);

  const featDesc = featured.description.trim() || featured.highlights.join(", ");
  const featDescMaxH = cursor - featuredBottom - featPad;
  if (featDescMaxH > 10 && featDesc) {
    const fit = wrapTextLines({
      text: featDesc,
      maxWidth: featTextMaxW,
      font,
      fontSize: 9.5,
      minFontSize: 7,
      maxHeight: featDescMaxH,
      leadingRatio: 1.25,
    });
    for (let i = 0; i < fit.lines.length; i++) {
      page.drawText(fit.lines[i]!, {
        x: featTextX,
        y: cursor - fit.fontSize - i * fit.lineHeight,
        size: fit.fontSize,
        font,
        color: rgb(0.15, 0.15, 0.15),
      });
    }
  }

  if (hasFeatQr) {
    const capSize = 7.5;
    const qrY = featuredBottom + (featuredH - featQr - capSize - mmToPt(2)) / 2 + capSize + mmToPt(2);
    if (await drawQr(pdf, page, featured.eventUrl, featQrX, qrY, featQr)) {
      const cap = "SCAN TO BOOK";
      page.drawText(cap, {
        x: featQrX + (featQr - fontBold.widthOfTextAtSize(cap, capSize)) / 2,
        y: qrY - mmToPt(2) - capSize * 0.75,
        size: capSize,
        font: fontBold,
        color: black,
      });
    }
  }

  if (rest.length === 0) return;

  // --- Coming up: one row per event, filling the rest of the page ---
  const listTop = featuredBottom - mmToPt(7);
  page.drawText("COMING UP", { x: marginX, y: listTop - 11, size: 13, font: fontBold, color: black });
  const rowsTop = listTop - 11 - mmToPt(4);
  const available = rowsTop - bodyBottom;
  const rowH = Math.min(listRowMax, available / rest.length);
  const tileW = mmToPt(20);
  const rowPad = mmToPt(2.5);

  for (let i = 0; i < rest.length; i++) {
    const ev = rest[i]!;
    const top = rowsTop - i * rowH;
    const bottom = top - rowH;
    page.drawLine({ start: { x: marginX, y: top }, end: { x: marginX + contentW, y: top }, thickness: i === 0 ? 1.2 : 0.6, color: i === 0 ? black : rgb(0.6, 0.6, 0.6) });

    const tileH = Math.min(rowH - 2 * rowPad, mmToPt(26));
    drawDateTile(page, fontBold, ev, { x: marginX, y: top - rowPad - tileH, width: tileW, height: tileH });

    const qrSize = Math.min(mmToPt(22), tileH);
    const hasQr = Boolean(ev.eventUrl);
    const qrX = marginX + contentW - qrSize;
    const textX = marginX + tileW + mmToPt(5);
    const textMaxW = (hasQr ? qrX - mmToPt(18) : marginX + contentW) - textX;

    let y = top - rowPad;
    const nameFitRow = wrapTextLines({
      text: ev.name,
      maxWidth: textMaxW,
      font: fontBold,
      fontSize: 13,
      minFontSize: 9,
      maxHeight: tileH * 0.42,
      leadingRatio: 1.08,
    });
    for (let li = 0; li < nameFitRow.lines.length; li++) {
      page.drawText(nameFitRow.lines[li]!, {
        x: textX,
        y: y - nameFitRow.fontSize * 0.8 - li * nameFitRow.lineHeight,
        size: nameFitRow.fontSize,
        font: fontBold,
        color: black,
      });
    }
    y -= nameFitRow.lines.length * nameFitRow.lineHeight + 3;

    const meta = sanitizePdfText(joinParts([ev.time, ev.price]), fontBold);
    page.drawText(meta, { x: textX, y: y - 8, size: 8.8, font: fontBold, color: muted });
    y -= 8.8 + 4;

    const desc = ev.description.trim() || ev.highlights.join(", ");
    const descMaxH = y - (bottom + rowPad);
    if (desc && descMaxH > 9) {
      const fit = wrapTextLines({ text: desc, maxWidth: textMaxW, font, fontSize: 8.6, minFontSize: 7, maxHeight: descMaxH, leadingRatio: 1.25 });
      for (let li = 0; li < fit.lines.length; li++) {
        page.drawText(fit.lines[li]!, {
          x: textX,
          y: y - fit.fontSize - li * fit.lineHeight + 1,
          size: fit.fontSize,
          font,
          color: rgb(0.15, 0.15, 0.15),
        });
      }
    }

    if (hasQr) {
      const qrY = bottom + (rowH - qrSize) / 2;
      if (await drawQr(pdf, page, ev.eventUrl, qrX, qrY, qrSize)) {
        const capX = qrX - mmToPt(12);
        page.drawText("Scan to", { x: capX, y: qrY + qrSize / 2 + 1, size: 7.5, font: fontBold, color: muted });
        page.drawText("book", { x: capX, y: qrY + qrSize / 2 - 8, size: 7.5, font: fontBold, color: muted });
      }
    }
  }
}

export async function loadDefaultLogoPngBytes(opts: PublicAssetLoadOptions = {}): Promise<Uint8Array | null> {
  return loadFirstExistingPublicImageAsBwPngBytes([
    "logo.png",
    "logo.jpg",
    "logo.jpeg",
    "logo.PNG",
    "logo.JPG",
    "logo.JPEG",
  ], opts);
}

export async function loadDefaultEventLogoPngBytes(opts: PublicAssetLoadOptions = {}): Promise<Uint8Array | null> {
  return loadFirstExistingPublicImageAsBwPngBytes([
    "event_logo.jpeg",
    "event_logo.jpg",
    "event_logo.png",
    "event_logo.webp",
    "event_logo.JPEG",
    "event_logo.JPG",
    "event_logo.PNG",
    "event_logo.WEBP",
  ], opts);
}

export function makeDefaultFilename(eventDate: string): string {
  return `music-bingo-${sanitizeFilenamePart(eventDate, "event")}.pdf`;
}

async function loadFirstExistingPublicImageAsBwPngBytes(
  names: string[],
  opts: PublicAssetLoadOptions = {}
): Promise<Uint8Array | null> {
  const publicDir = path.join(process.cwd(), "public");
  let caseInsensitiveMap: Map<string, string> | null = null;
  try {
    const entries = await fs.readdir(publicDir);
    caseInsensitiveMap = new Map(entries.map((name) => [name.toLowerCase(), name]));
  } catch {
    caseInsensitiveMap = null;
  }

  for (const name of names) {
    const actualName = caseInsensitiveMap?.get(name.toLowerCase()) ?? name;
    const logoPath = path.join(publicDir, actualName);
    try {
      const buf = await fs.readFile(logoPath);
      const processed = await convertLogoToPrintablePngBytes(buf);
      if (!processed) {
        console.warn(`[music-bingo] Logo looks blank after processing: public/${actualName}`);
        continue;
      }
      console.info(`[music-bingo] Loaded logo from filesystem: public/${actualName}`);
      return processed;
    } catch {
      // Don't warn here; this is expected if the file doesn't exist in a particular env.
      // We'll warn only if all candidates fail.
      // try next
    }
  }

  // Vercel/serverless note: `public/` may not be present in the function filesystem bundle.
  // Fallback: fetch static assets via the current origin and rasterize with sharp.
  const origin = (opts.origin ?? "").trim();
  if (origin) {
    for (const name of names) {
      const url = new URL(`/${name}`, origin);
      try {
        const res = await fetch(url.toString(), { cache: "no-store" });
        if (!res.ok) continue;
        const arr = await res.arrayBuffer();
        const buf = Buffer.from(arr);
        const processed = await convertLogoToPrintablePngBytes(buf);
        if (!processed) {
          console.warn(`[music-bingo] Logo looks blank after processing: ${url.toString()}`);
          continue;
        }
        console.info(`[music-bingo] Loaded logo via fetch: ${url.toString()}`);
        return processed;
      } catch {
        // try next
      }
    }
  }

  console.warn(
    `[music-bingo] No logo found. Checked public/ (${names.join(", ")})${origin ? ` and ${origin}/...` : ""}`
  );
  return null;
}

async function convertLogoToPrintablePngBytes(input: Buffer): Promise<Uint8Array | null> {
  try {
    // failOn "none" keeps a slightly damaged logo printable (sharp 0.35 removed
    // the old `failOnError: false`, which meant the same thing).
    const base = sharp(input, { failOn: "none" }).ensureAlpha();

    const baseStats = await base.clone().stats().catch(() => null);
    const alphaMean = baseStats?.channels?.[3]?.mean ?? 255;

    // Primary attempt: flatten onto white background.
    const onWhite = base.clone().flatten({ background: "#ffffff" }).grayscale().removeAlpha();
    const whiteStats = await onWhite.clone().stats().catch(() => null);
    const whiteMin = whiteStats?.channels?.[0]?.min ?? null;
    const whiteMax = whiteStats?.channels?.[0]?.max ?? null;
    const whiteMean = whiteStats?.channels?.[0]?.mean ?? null;

    // If the logo is white-on-transparent, flattening on white makes it invisible.
    // Detect "basically blank" by low contrast AND very bright mean.
    const looksBlankOnWhite =
      whiteMin !== null &&
      whiteMax !== null &&
      whiteMean !== null &&
      whiteMax - whiteMin < 8 &&
      whiteMean > 245;

    // If it's blank on white but also fully opaque, treat as unusable (likely white-on-white export).
    if (looksBlankOnWhite && alphaMean >= 250) return null;

    if (!looksBlankOnWhite) {
      const out = await onWhite.normalize().png().toBuffer();
      return new Uint8Array(out);
    }

    // Fallback: flatten on black and negate -> black logo on white page.
    const onBlackNegated = base
      .clone()
      .flatten({ background: "#000000" })
      .grayscale()
      .negate({ alpha: false })
      .removeAlpha();

    const blackStats = await onBlackNegated.clone().stats().catch(() => null);
    const blackMin = blackStats?.channels?.[0]?.min ?? null;
    const blackMax = blackStats?.channels?.[0]?.max ?? null;
    const blackMean = blackStats?.channels?.[0]?.mean ?? null;

    const looksBlankAfterNegate =
      blackMin !== null &&
      blackMax !== null &&
      blackMean !== null &&
      blackMax - blackMin < 8 &&
      blackMean > 245;

    if (looksBlankAfterNegate) return null;

    const out = await onBlackNegated.normalize().png().toBuffer();
    return new Uint8Array(out);
  } catch {
    return null;
  }
}
