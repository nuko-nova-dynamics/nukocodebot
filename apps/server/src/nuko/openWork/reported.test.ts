import { describe, expect, it } from "vite-plus/test";

import { reachedJulioAfter } from "./reported.ts";

describe("reachedJulioAfter", () => {
  it("counts only what reached Julio after the item ended", () => {
    expect(reachedJulioAfter(1_000, [{ text: "The tests pass now.", atMs: 2_000 }])).toBe(true);
    expect(
      reachedJulioAfter(1_000, [{ text: "I'll send you the result when it finishes.", atMs: 500 }]),
    ).toBe(false);
    expect(reachedJulioAfter(1_000, [])).toBe(false);
  });
});
