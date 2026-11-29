import { describe, expect, it } from "vite-plus/test";

import { lineDiff } from "./lineDiff.ts";

describe("lineDiff", () => {
  it("names every changed line of a very long text without the full comparison table", () => {
    const before = Array.from({ length: 5_000 }, (_, index) => `Line ${index}.`);
    const after = [...before.slice(1), "A new line.", "Line 7."];
    expect(lineDiff(before, after)).toEqual({
      removed: ["Line 0."],
      added: ["A new line.", "Line 7."],
    });
  });
});
