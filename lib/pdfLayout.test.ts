import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { displayUrl, fitCellText, renderCardsPdf, renderEventsPage, WHATS_ON_MAX_EVENTS } from "@/lib/pdf";
import { buildSchedule, renderRunSheetPdf, RUN_SHEET_MAX_EVENTS } from "@/lib/pdfRunSheet";
import { PRINT_STYLES } from "@/lib/printStyle";
import type { NormalisedEvent } from "@/lib/eventFeed";
import type { Card, Song } from "@/lib/types";

// Inner size of a card cell on the A4 sheet (see renderCardsPdf).
const CELL_W = 82.7;
const CELL_H = 56;

function makeEvent(i: number): NormalisedEvent {
  const day = 10 + i;
  return {
    name: `Event number ${i}`,
    date: new Date(Date.UTC(2026, 11, day)),
    time: "7:00 pm",
    dayOfWeek: "Thu",
    dayNumber: String(day),
    monthShort: "Dec",
    dateFormatted: `Thursday ${day} December`,
    price: "Free entry",
    description: "A friendly night out with plenty going on and a warm welcome for everyone who comes along.",
    highlights: [],
    eventUrl: `https://www.the-anchor.pub/events/event-${i}`,
  };
}

function makeCard(index: number): Card {
  return {
    cardId: `card-${index}`,
    items: Array.from({ length: 18 }, (_, i) => (i % 6 === index % 6 ? "" : `Item ${index}-${i}`)),
  };
}

async function helvetica() {
  const pdf = await PDFDocument.create();
  return pdf.embedFont(StandardFonts.Helvetica);
}

describe("fitCellText", () => {
  it("never shortens a song or artist with an ellipsis", async () => {
    const font = await helvetica();
    const samples = [
      "It's Beginning to Look a Lot Like Christmas",
      "Luis Fonsi & Daddy Yankee ft. Justin Bieber",
      "I Wanna Dance with Somebody (Who Loves Me)",
      "Supercalifragilisticexpialidocious",
      "Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch",
    ];
    for (const text of samples) {
      const fit = fitCellText({ text, font, maxWidth: CELL_W, maxHeight: CELL_H });
      const joined = fit.lines.join(" ").replace(/- /g, "").replace(/-$/, "");
      expect(fit.lines.join(" ")).not.toContain("...");
      expect(joined.replace(/\s+/g, "")).toBe(text.replace(/\s+/g, ""));
      for (const line of fit.lines) {
        expect(font.widthOfTextAtSize(line, fit.fontSize)).toBeLessThanOrEqual(CELL_W + 0.01);
      }
      expect(fit.lines.length * fit.lineHeight).toBeLessThanOrEqual(CELL_H + 0.01);
    }
  });

  it("balances lines instead of leaving one word on its own", async () => {
    const font = await helvetica();
    const fit = fitCellText({ text: "Blame It on the Boogie", font, maxWidth: CELL_W, maxHeight: CELL_H });
    expect(fit.lines.length).toBe(2);
    const widths = fit.lines.map((l) => font.widthOfTextAtSize(l, fit.fontSize));
    expect(Math.abs(widths[0]! - widths[1]!)).toBeLessThan(CELL_W * 0.35);
  });

  it("keeps short names on one line at the largest size", async () => {
    const font = await helvetica();
    const fit = fitCellText({ text: "ABBA", font, maxWidth: CELL_W, maxHeight: CELL_H });
    expect(fit.lines).toEqual(["ABBA"]);
    expect(fit.fontSize).toBe(11);
  });
});

describe("print styles", () => {
  it.each(PRINT_STYLES)("renders cards, What's On and run sheet in the %s style", async (style) => {
    const cards = await PDFDocument.load(
      await renderCardsPdf([makeCard(1), makeCard(2), makeCard(3)], {
        eventDate: "December 11th 2026",
        theme: "Sleigh My Name",
        style,
      }),
    );
    expect(cards.getPageCount()).toBe(1);

    const back = await PDFDocument.create();
    await renderEventsPage(
      back,
      await back.embedFont(StandardFonts.Helvetica),
      await back.embedFont(StandardFonts.HelveticaBold),
      { events: [1, 2, 3, 4, 5, 6].map(makeEvent), style },
    );
    expect(back.getPageCount()).toBe(1);
  });
});

describe("What's On back page", () => {
  it("shows up to seven events", () => {
    expect(WHATS_ON_MAX_EVENTS).toBe(7);
  });

  it("prints web addresses without the scheme or www", () => {
    expect(displayUrl("https://www.the-anchor.pub/")).toBe("the-anchor.pub");
    expect(displayUrl("the-anchor.pub")).toBe("the-anchor.pub");
  });
});

describe("run sheet", () => {
  const songs: Song[] = [{ artist: "Wham!", title: "Last Christmas" }] as Song[];
  const game = { theme: "Christmas", songs, challengeSongs: [] };

  it("lists every upcoming event it is given, up to eight", async () => {
    const events = Array.from({ length: 10 }, (_, i) => makeEvent(i + 1));
    const bytes = await renderRunSheetPdf({
      eventDateInput: "2026-12-11",
      game1: game,
      game2: game,
      upcomingEvents: events,
      style: "christmas",
    });
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBeGreaterThanOrEqual(3);
    expect(RUN_SHEET_MAX_EVENTS).toBe(8);
  });

  it("still leaves out a warm-up row for a game with no warm-up song", () => {
    const rows = buildSchedule({ eventDateInput: "2026-12-11", game1: game, game2: game }, "A", "B");
    expect(rows.some((r) => r.title.includes("warm up"))).toBe(false);
  });
});
