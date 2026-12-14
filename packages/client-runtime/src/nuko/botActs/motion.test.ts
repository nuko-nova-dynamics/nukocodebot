import { describe, expect, it } from "vite-plus/test";

import { hop } from "./motion.ts";

describe("hop", () => {
  it("squashes and stretches without a jump at take-off or landing", () => {
    const steps = 4000;
    let previous = hop(0, 0, 1, 10);
    let largest = 0;
    for (let step = 1; step <= steps; step += 1) {
      const next = hop(step / steps, 0, 1, 10);
      largest = Math.max(largest, Math.abs(next.sx - previous.sx), Math.abs(next.sy - previous.sy));
      previous = next;
    }
    // A 4000-step sweep moves the squash a few thousandths per step; a jump would be 0.1.
    expect(largest).toBeLessThan(0.01);
  });

  it("rests before and after it", () => {
    expect(hop(0, 0.2, 0.6, 10)).toEqual({ y: 0, sx: 1, sy: 1 });
    expect(hop(0.8, 0.2, 0.6, 10)).toEqual({ y: 0, sx: 1, sy: 1 });
  });
});
