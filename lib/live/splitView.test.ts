import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { FOLD_WIDE_QUERY, SPLIT_COLUMNS_QUERY, SPLIT_STACK_QUERY, SPLIT_VIEW_QUERY } from "@/lib/live/splitView";

const css = readFileSync(resolve(process.cwd(), "app/globals.css"), "utf8");

describe("the split view rules", () => {
  it.each([
    ["two columns", SPLIT_COLUMNS_QUERY],
    ["upright, above and below the fold", SPLIT_STACK_QUERY],
    ["sideways, either side of the fold", FOLD_WIDE_QUERY],
  ])("uses the same rule in the console and in globals.css: %s", (_name, query) => {
    expect(css).toContain(`@media ${query} {`);
  });

  it("draws the lists in their own half in both split layouts", () => {
    expect(SPLIT_VIEW_QUERY.split(", ")).toEqual([SPLIT_COLUMNS_QUERY, SPLIT_STACK_QUERY]);
  });

  it("puts the fold 475.5px from the page edge that does not move, never at half the page", () => {
    expect(css).toContain("--fold: 475.5px;");
  });
});
