import { describe, expect, it } from "vitest";

import { speakerMismatch } from "@/lib/live/speaker";

const pinned = { id: "laptop", name: "Cupboard laptop", type: "Computer" };

describe("speakerMismatch", () => {
  it("names the active device when it is not the pinned one", () => {
    expect(speakerMismatch(pinned, { id: "phone", name: "iPhone" })).toBe("iPhone");
  });
  it("is quiet when the pinned speaker is the active one", () => {
    expect(speakerMismatch(pinned, { id: "laptop", name: "Cupboard laptop" })).toBeNull();
  });
  it("is quiet with nothing pinned, nothing active or no active id", () => {
    expect(speakerMismatch(null, { id: "phone", name: "iPhone" })).toBeNull();
    expect(speakerMismatch(undefined, { id: "phone", name: "iPhone" })).toBeNull();
    expect(speakerMismatch(pinned, null)).toBeNull();
    expect(speakerMismatch(pinned, { id: null, name: "iPhone" })).toBeNull();
  });
});
