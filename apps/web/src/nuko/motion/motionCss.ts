import { NUKO_EASES, NUKO_SPRINGS } from "@t3tools/shared/nuko/motionTokens";
import { springToLinear } from "./spring.ts";

/** The command that rewrites `motion.generated.css` after a token changes. */
export const NUKO_MOTION_GENERATE_COMMAND = "node apps/web/src/nuko/motion/generate.ts";

/** The stylesheet `motion.generated.css` holds: every motion token as a CSS custom property. */
export function nukoMotionCss(): string {
  const springs = Object.entries(NUKO_SPRINGS);
  const eases = Object.entries(NUKO_EASES);
  const root: string[] = [];
  const fallback: string[] = [];
  const reduced: string[] = [];
  for (const [name, token] of springs) {
    const { easing, durationMs } = springToLinear(token.spring);
    // One stop per line, as the formatter lays out a long value, so `vp fmt` leaves it alone.
    const stopLines = easing.slice("linear(".length, -1).split(", ");
    root.push(`  --nuko-spring-${name}: linear(`);
    root.push(
      ...stopLines.map((stop, index) => `    ${stop}${index < stopLines.length - 1 ? "," : ""}`),
    );
    root.push("  );");
    root.push(`  --nuko-spring-${name}-duration: ${durationMs}ms;`);
    fallback.push(`    --nuko-spring-${name}: ${token.fallback.easing};`);
    fallback.push(`    --nuko-spring-${name}-duration: ${token.fallback.durationMs}ms;`);
    reduced.push(`    --nuko-spring-${name}: ease-out;`);
    reduced.push(`    --nuko-spring-${name}-duration: ${token.reducedMs}ms;`);
  }
  for (const [name, token] of eases) {
    root.push(`  --nuko-ease-${name}: ${token.easing};`);
    root.push(`  --nuko-ease-${name}-duration: ${token.durationMs}ms;`);
    reduced.push(`    --nuko-ease-${name}-duration: ${token.reducedMs}ms;`);
  }
  return [
    `/* Generated from motionTokens.ts by \`${NUKO_MOTION_GENERATE_COMMAND}\`. Do not edit. */`,
    "",
    ":root {",
    ...root,
    "}",
    "",
    "/* Browsers without linear() (Safari before 17.2, Chrome before 113) get a plain curve. */",
    "@supports not (transition-timing-function: linear(0, 1)) {",
    "  :root {",
    ...fallback,
    "  }",
    "}",
    "",
    "/* Reduce Motion: no springing; each token runs short or not at all. */",
    "@media (prefers-reduced-motion: reduce) {",
    "  :root {",
    ...reduced,
    "  }",
    "}",
    "",
  ].join("\n");
}
