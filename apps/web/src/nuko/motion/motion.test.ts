// oxlint-disable effecttsgo/node-builtin-import -- compares the checked-in stylesheet with the generator.
import * as NodeFS from "node:fs";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { nukoCssDurationMs, nukoMotion } from "./motion.ts";
import { NUKO_MOTION_GENERATE_COMMAND, nukoMotionCss } from "./motionCss.ts";
import { NUKO_SPRINGS } from "@t3tools/shared/nuko/motionTokens";
import { springPosition, springSettleMs, springToLinear } from "./spring.ts";

/** The `linear()` stops as [progress, value] pairs, with the implied 0% and 100% filled in. */
function stops(easing: string): Array<[number, number]> {
  const body = easing.slice("linear(".length, -1).split(", ");
  return body.map((stop, index) => {
    const [value, at] = stop.split(" ");
    const progress = at === undefined ? (index === 0 ? 0 : 1) : Number.parseFloat(at) / 100;
    return [progress, Number(value)];
  });
}

describe("springToLinear", () => {
  it("starts at 0, ends at rest at 1, and follows the spring between", () => {
    for (const { spring } of Object.values(NUKO_SPRINGS)) {
      const { easing, durationMs } = springToLinear(spring);
      expect(durationMs).toBe(springSettleMs(spring));
      const points = stops(easing);
      expect(points[0]).toEqual([0, 0]);
      expect(points.at(-1)).toEqual([1, 1]);
      for (const [progress, value] of points.slice(1, -1)) {
        // Rounding to 4 places and 2 percent places adds a little to the 0.002 tolerance.
        const exact = springPosition(spring, (progress * durationMs) / 1000);
        expect(Math.abs(value - exact)).toBeLessThan(0.01);
      }
    }
  });

  it("overshoots only when underdamped", () => {
    const peak = (easing: string) => Math.max(...stops(easing).map(([, value]) => value));
    expect(peak(springToLinear({ stiffness: 100, damping: 20 }).easing)).toBe(1);
    expect(peak(springToLinear(NUKO_SPRINGS.bouncy.spring).easing)).toBeGreaterThan(1.1);
  });

  it("settles later for a looser spring", () => {
    expect(springSettleMs({ stiffness: 400, damping: 10 })).toBeGreaterThan(
      springSettleMs({ stiffness: 400, damping: 30 }),
    );
  });
});

describe("motion.generated.css", () => {
  it(`matches the tokens (run \`${NUKO_MOTION_GENERATE_COMMAND}\` after changing them)`, () => {
    const checkedIn = NodeFS.readFileSync(
      new URL("./motion.generated.css", import.meta.url),
      "utf8",
    );
    expect(checkedIn).toBe(nukoMotionCss());
  });

  it("turns the avatar springs off and stops springing under Reduce Motion", () => {
    const reduced = nukoMotionCss().split("@media (prefers-reduced-motion: reduce)")[1]!;
    expect(reduced).toContain("--nuko-spring-bouncy-duration: 0ms;");
    expect(reduced).toContain("--nuko-spring-wobbly-duration: 0ms;");
    expect(reduced).not.toContain("linear(");
  });
});

describe("nukoMotion", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const reduceMotion = (matches: boolean) =>
    vi.stubGlobal("matchMedia", (query: string) => ({ matches, media: query }));

  it("gives a spring's plain fallback without its stylesheet", () => {
    reduceMotion(false);
    expect(nukoMotion("spring-bouncy")).toEqual({
      easing: NUKO_SPRINGS.bouncy.fallback.easing,
      duration: NUKO_SPRINGS.bouncy.fallback.durationMs,
    });
  });

  it("gives the reduced duration under Reduce Motion, 0 for the avatar's springs", () => {
    reduceMotion(true);
    expect(nukoMotion("spring-bouncy").duration).toBe(0);
    expect(nukoMotion("spring-wobbly").duration).toBe(0);
    expect(nukoMotion("spring-gentle")).toEqual({ easing: "ease-out", duration: 120 });
  });
});

describe("nukoCssDurationMs", () => {
  it("reads milliseconds and the seconds the minifier writes", () => {
    expect(nukoCssDurationMs("520ms")).toBe(520);
    expect(nukoCssDurationMs(" .52s")).toBe(520);
    expect(nukoCssDurationMs("0ms")).toBe(0);
    expect(nukoCssDurationMs("")).toBeNull();
  });
});
