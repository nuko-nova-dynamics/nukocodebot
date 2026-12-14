import { describe, expect, it } from "vite-plus/test";

import { nukoMenuBarGlyph } from "./menuBarGlyph.ts";

const alphaAt = (pixels: Uint8Array, size: number, x: number, y: number) =>
  pixels[(y * size + x) * 4 + 3]!;

describe("nukoMenuBarGlyph", () => {
  it("draws a black template glyph whose shape tells the three states apart", () => {
    const size = 32;
    const idle = nukoMenuBarGlyph("idle", size);
    const working = nukoMenuBarGlyph("working", size);
    const attention = nukoMenuBarGlyph("attention", size);
    for (const glyph of [idle, working, attention]) {
      expect(glyph).toHaveLength(size * size * 4);
      // Template images are black: only alpha carries the shape.
      expect(glyph.every((value, index) => index % 4 === 3 || value === 0)).toBe(true);
    }
    // Working fills the cheek that idle leaves open.
    expect(alphaAt(idle, size, 8, 24)).toBe(0);
    expect(alphaAt(working, size, 8, 24)).toBe(255);
    // Attention adds the solid dot at the top right; idle has nothing there.
    expect(alphaAt(attention, size, 26, 8)).toBe(255);
    expect(alphaAt(idle, size, 26, 8)).toBe(0);
  });
});
