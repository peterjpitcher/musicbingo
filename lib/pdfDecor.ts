import { PDFPage, rgb } from "pdf-lib";

import type { PrintStyle } from "@/lib/printStyle";

/**
 * Black-ink line-art decorations for the printed event pack (cards, What's On
 * page, run sheet). Everything is outline drawing on a white fill so it prints
 * cleanly on a mono laser and never needs colour (Peter, 11 December 2026).
 *
 * Coordinates are PDF points with y going up, like the rest of pdf-lib.
 * Shapes are emitted as SVG paths in absolute page points (pdf-lib flips y for
 * SVG, so every y is negated when the path text is written).
 */

const INK = rgb(0, 0, 0);
const PAPER = rgb(1, 1, 1);

type Pt = { x: number; y: number };

function fmt(n: number): string {
  return Number.isFinite(n) ? n.toFixed(2) : "0";
}

/** Closed polygon as SVG path text (page coordinates, y up). */
function polygonPath(points: Pt[]): string {
  if (points.length === 0) return "";
  const [first, ...rest] = points;
  return `M ${fmt(first!.x)} ${fmt(-first!.y)} ${rest.map((p) => `L ${fmt(p.x)} ${fmt(-p.y)}`).join(" ")} Z`;
}

function drawPath(page: PDFPage, path: string, opts: { fill?: boolean; filled?: boolean; width?: number }): void {
  page.drawSvgPath(path, {
    x: 0,
    y: 0,
    color: opts.filled ? INK : opts.fill === false ? undefined : PAPER,
    borderColor: INK,
    borderWidth: opts.width ?? 0.8,
  });
}

function rotate(p: Pt, deg: number): Pt {
  const r = (deg * Math.PI) / 180;
  return { x: p.x * Math.cos(r) - p.y * Math.sin(r), y: p.x * Math.sin(r) + p.y * Math.cos(r) };
}

/** Small deterministic random source, so the same pack always draws the same. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type BaublePattern = "band" | "zigzag" | "dots";

/**
 * A hanging Christmas bauble: string from `hangY` (when given) down to the cap,
 * a small cap, then the ball with a pattern and a highlight.
 */
export function drawBauble(
  page: PDFPage,
  opts: { cx: number; cy: number; r: number; pattern?: BaublePattern; hangY?: number },
): void {
  const { cx, cy, r } = opts;
  const capW = r * 0.56;
  const capH = r * 0.3;
  const capBottom = cy + r * 0.9;
  const capTop = capBottom + capH;

  if (opts.hangY !== undefined && opts.hangY > capTop) {
    page.drawLine({ start: { x: cx, y: opts.hangY }, end: { x: cx, y: capTop + r * 0.18 }, thickness: 0.6, color: INK });
    page.drawCircle({ x: cx, y: capTop + r * 0.1, size: r * 0.1, borderColor: INK, borderWidth: 0.6 });
  }

  page.drawCircle({ x: cx, y: cy, size: r, color: PAPER, borderColor: INK, borderWidth: 1 });
  page.drawRectangle({
    x: cx - capW / 2,
    y: capBottom,
    width: capW,
    height: capH,
    color: PAPER,
    borderColor: INK,
    borderWidth: 0.8,
  });
  // Cap ridges.
  for (const f of [-0.22, 0, 0.22]) {
    page.drawLine({
      start: { x: cx + capW * f, y: capBottom + capH * 0.2 },
      end: { x: cx + capW * f, y: capBottom + capH * 0.8 },
      thickness: 0.4,
      color: INK,
    });
  }

  const pattern = opts.pattern ?? "band";
  const chordHalf = (h: number): number => Math.sqrt(Math.max(0, r * r - h * h)) * 0.97;
  if (pattern === "band") {
    for (const h of [r * 0.22, -r * 0.22]) {
      const half = chordHalf(h);
      const sag = r * 0.12;
      page.drawSvgPath(
        `M ${fmt(cx - half)} ${fmt(-(cy + h))} Q ${fmt(cx)} ${fmt(-(cy + h - sag))} ${fmt(cx + half)} ${fmt(-(cy + h))}`,
        { x: 0, y: 0, borderColor: INK, borderWidth: 0.6 },
      );
    }
    for (const f of [-0.5, 0, 0.5]) {
      page.drawCircle({ x: cx + r * f, y: cy - r * 0.06 - (f === 0 ? r * 0.04 : 0), size: r * 0.08, color: INK });
    }
  } else if (pattern === "zigzag") {
    const pts: string[] = [];
    const steps = 6;
    const half = chordHalf(0);
    for (let i = 0; i <= steps; i++) {
      const x = cx - half + (2 * half * i) / steps;
      const y = cy + (i % 2 === 0 ? r * 0.16 : -r * 0.16);
      pts.push(`${i === 0 ? "M" : "L"} ${fmt(x)} ${fmt(-y)}`);
    }
    page.drawSvgPath(pts.join(" "), { x: 0, y: 0, borderColor: INK, borderWidth: 0.6 });
  } else {
    const ring = r * 0.55;
    for (let i = 0; i < 6; i++) {
      const p = rotate({ x: ring, y: 0 }, i * 60 + 30);
      page.drawCircle({ x: cx + p.x, y: cy + p.y, size: r * 0.09, color: INK });
    }
    page.drawCircle({ x: cx, y: cy, size: r * 0.09, color: INK });
  }

  // Highlight arc, upper left.
  const a = rotate({ x: r * 0.68, y: 0 }, 115);
  const b = rotate({ x: r * 0.68, y: 0 }, 160);
  const c = rotate({ x: r * 0.95, y: 0 }, 137);
  page.drawSvgPath(
    `M ${fmt(cx + a.x)} ${fmt(-(cy + a.y))} Q ${fmt(cx + c.x)} ${fmt(-(cy + c.y))} ${fmt(cx + b.x)} ${fmt(-(cy + b.y))}`,
    { x: 0, y: 0, borderColor: INK, borderWidth: 0.7 },
  );
}

/** Six-armed snowflake with a small V on every arm. */
export function drawSnowflake(page: PDFPage, opts: { cx: number; cy: number; r: number; width?: number }): void {
  const { cx, cy, r } = opts;
  const thickness = opts.width ?? Math.max(0.45, r * 0.09);
  for (let i = 0; i < 6; i++) {
    const angle = i * 60 + 90;
    const tip = rotate({ x: r, y: 0 }, angle);
    page.drawLine({ start: { x: cx, y: cy }, end: { x: cx + tip.x, y: cy + tip.y }, thickness, color: INK });
    const base = rotate({ x: r * 0.55, y: 0 }, angle);
    for (const side of [-1, 1]) {
      const branch = rotate({ x: r * 0.32, y: 0 }, angle + side * 40);
      page.drawLine({
        start: { x: cx + base.x, y: cy + base.y },
        end: { x: cx + base.x + branch.x, y: cy + base.y + branch.y },
        thickness,
        color: INK,
      });
    }
  }
}

function hollyLeafPoints(length: number, angle: number, origin: Pt): Pt[] {
  const L = length;
  const w = length * 0.4;
  const top: Pt[] = [
    { x: 0, y: 0 },
    { x: 0.14 * L, y: 0.5 * w },
    { x: 0.26 * L, y: 1.0 * w },
    { x: 0.36 * L, y: 0.68 * w },
    { x: 0.5 * L, y: 1.0 * w },
    { x: 0.62 * L, y: 0.66 * w },
    { x: 0.76 * L, y: 0.9 * w },
    { x: 0.86 * L, y: 0.45 * w },
    { x: L, y: 0 },
  ];
  const bottom = top.slice(1, -1).reverse().map((p) => ({ x: p.x, y: -p.y }));
  return [...top, ...bottom].map((p) => {
    const q = rotate(p, angle);
    return { x: origin.x + q.x, y: origin.y + q.y };
  });
}

/** A sprig of holly: two leaves and three berries. `size` is one leaf's length. */
export function drawHolly(page: PDFPage, opts: { cx: number; cy: number; size: number; angle?: number }): void {
  const { cx, cy, size } = opts;
  const angle = opts.angle ?? 0;
  for (const leafAngle of [angle + 28, angle + 152]) {
    const pts = hollyLeafPoints(size, leafAngle, { x: cx, y: cy });
    drawPath(page, polygonPath(pts), { width: 0.8 });
    const tip = rotate({ x: size * 0.85, y: 0 }, leafAngle);
    page.drawLine({ start: { x: cx, y: cy }, end: { x: cx + tip.x, y: cy + tip.y }, thickness: 0.5, color: INK });
  }
  const br = size * 0.14;
  const berries: Pt[] = [
    { x: 0, y: br * 0.9 },
    { x: -br * 1.05, y: -br * 0.5 },
    { x: br * 1.05, y: -br * 0.5 },
  ];
  for (const b of berries) {
    const p = rotate(b, angle);
    page.drawCircle({ x: cx + p.x, y: cy + p.y, size: br, color: INK, borderColor: PAPER, borderWidth: 0.5 });
  }
}

function starPoints(cx: number, cy: number, r: number, rotation: number): Pt[] {
  const pts: Pt[] = [];
  for (let i = 0; i < 10; i++) {
    const radius = i % 2 === 0 ? r : r * 0.42;
    const p = rotate({ x: radius, y: 0 }, 90 + rotation + i * 36);
    pts.push({ x: cx + p.x, y: cy + p.y });
  }
  return pts;
}

/** Five-pointed star, outlined (default) or solid. */
export function drawStar(
  page: PDFPage,
  opts: { cx: number; cy: number; r: number; filled?: boolean; rotation?: number; width?: number },
): void {
  drawPath(page, polygonPath(starPoints(opts.cx, opts.cy, opts.r, opts.rotation ?? 0)), {
    filled: opts.filled,
    width: opts.width ?? 0.8,
  });
}

/** Scatter of party confetti (tiny stars, rings, squiggles, dots) in a box. */
export function drawConfetti(
  page: PDFPage,
  box: { x: number; y: number; width: number; height: number },
  opts: { count: number; seed: number; size?: number },
): void {
  const rand = seededRandom(opts.seed);
  const s = opts.size ?? 3.2;
  for (let i = 0; i < opts.count; i++) {
    const x = box.x + s + rand() * Math.max(0, box.width - 2 * s);
    const y = box.y + s + rand() * Math.max(0, box.height - 2 * s);
    const kind = i % 4;
    const turn = rand() * 360;
    if (kind === 0) {
      drawStar(page, { cx: x, cy: y, r: s * 0.95, filled: rand() > 0.5, rotation: turn, width: 0.5 });
    } else if (kind === 1) {
      page.drawCircle({ x, y, size: s * 0.5, borderColor: INK, borderWidth: 0.6 });
    } else if (kind === 2) {
      const a = rotate({ x: -s, y: 0 }, turn);
      const b = rotate({ x: -s / 3, y: s * 0.45 }, turn);
      const c = rotate({ x: s / 3, y: -s * 0.45 }, turn);
      const d = rotate({ x: s, y: 0 }, turn);
      page.drawSvgPath(
        `M ${fmt(x + a.x)} ${fmt(-(y + a.y))} L ${fmt(x + b.x)} ${fmt(-(y + b.y))} L ${fmt(x + c.x)} ${fmt(-(y + c.y))} L ${fmt(x + d.x)} ${fmt(-(y + d.y))}`,
        { x: 0, y: 0, borderColor: INK, borderWidth: 0.6 },
      );
    } else {
      page.drawCircle({ x, y, size: s * 0.28, color: INK });
    }
  }
}

/**
 * Decoration for a header strip (the space between the title and the meta
 * block on a sheet header). Christmas hangs baubles from the top edge with a
 * few snowflakes; Party scatters stars and confetti; Classic draws nothing.
 */
export function drawHeaderDecor(
  page: PDFPage,
  style: PrintStyle,
  box: { x: number; y: number; width: number; height: number; hangFromY?: number },
  seed = 7,
): void {
  if (style === "classic" || box.width < 30) return;
  const rand = seededRandom(seed);
  if (style === "christmas") {
    const count = Math.max(2, Math.min(6, Math.floor(box.width / 46)));
    const slot = box.width / count;
    const patterns: BaublePattern[] = ["band", "dots", "zigzag"];
    const hangY = box.hangFromY ?? box.y + box.height;
    for (let i = 0; i < count; i++) {
      const r = Math.min(slot * 0.3, box.height * 0.22) * (0.8 + rand() * 0.35);
      const cx = box.x + slot * (i + 0.5);
      const drop = box.height * (0.42 + (i % 2 === 0 ? 0.2 : 0) + rand() * 0.08);
      const cy = box.y + box.height - drop;
      if (i < count - 1) {
        drawSnowflake(page, {
          cx: cx + slot / 2,
          cy: box.y + box.height * (0.28 + rand() * 0.3),
          r: Math.min(5, box.height * 0.1),
          width: 0.5,
        });
      }
      drawBauble(page, { cx, cy: Math.max(box.y + r + 2, cy), r, pattern: patterns[i % patterns.length], hangY });
    }
    return;
  }
  // Party.
  drawConfetti(page, box, { count: Math.max(12, Math.floor(box.width / 5)), seed, size: Math.min(3.4, box.height * 0.07) });
  const bigStars = Math.max(2, Math.min(5, Math.floor(box.width / 45)));
  for (let i = 0; i < bigStars; i++) {
    drawStar(page, {
      cx: box.x + (box.width * (i + 0.5)) / bigStars,
      cy: box.y + box.height * (0.35 + (i % 2) * 0.3),
      r: Math.min(11, box.height * 0.2) * (i % 2 === 0 ? 1 : 0.7),
      filled: i % 2 === 1,
      rotation: (i * 17) % 36,
      width: 0.9,
    });
  }
}

/** A small single ornament for corners and badges (holly or a star). */
export function drawCornerOrnament(page: PDFPage, style: PrintStyle, cx: number, cy: number, size: number): void {
  if (style === "christmas") drawHolly(page, { cx, cy, size });
  else if (style === "party") drawStar(page, { cx, cy, r: size * 0.55, width: 0.8 });
}
