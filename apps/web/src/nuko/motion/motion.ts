import {
  NUKO_EASES,
  NUKO_SPRINGS,
  type NukoEaseName,
  type NukoSpringName,
} from "@t3tools/shared/nuko/motionTokens";

export const NUKO_REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** Whether the person asked their system to reduce motion. */
function nukoReducesMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia(NUKO_REDUCED_MOTION_QUERY).matches;
}

type Timing = { readonly easing: string; readonly duration: number };

/**
 * A motion token's easing and duration for the Web Animations API, read from the CSS custom
 * properties in `motion.generated.css`, which already account for Reduce Motion and for browsers
 * without `linear()`. A duration of 0 means the token is off: skip the animation.
 */
export function nukoMotion(token: `spring-${NukoSpringName}` | `ease-${NukoEaseName}`): Timing {
  const fallback = fallbackTiming(token);
  if (typeof document === "undefined") return fallback;
  const style = getComputedStyle(document.documentElement);
  const easing = style.getPropertyValue(`--nuko-${token}`).trim();
  const duration = nukoCssDurationMs(style.getPropertyValue(`--nuko-${token}-duration`));
  if (easing === "" || duration === null) return fallback;
  return { easing, duration };
}

/** A CSS time in milliseconds: the build's minifier writes `520ms` as `.52s`. Null when unreadable. */
export function nukoCssDurationMs(value: string): number | null {
  const match = /^\s*(-?[\d.]+)(ms|s)\s*$/.exec(value);
  if (match === null) return null;
  const amount = Number(match[1]);
  if (Number.isNaN(amount)) return null;
  return match[2] === "s" ? amount * 1000 : amount;
}

/** The token's values when its stylesheet is missing (tests, or a page without it). */
function fallbackTiming(token: string): Timing {
  const [kind, name] = token.split("-") as ["spring" | "ease", string];
  const reduced = nukoReducesMotion();
  if (kind === "spring") {
    const spring = NUKO_SPRINGS[name as NukoSpringName];
    return reduced
      ? { easing: "ease-out", duration: spring.reducedMs }
      : { easing: spring.fallback.easing, duration: spring.fallback.durationMs };
  }
  const ease = NUKO_EASES[name as NukoEaseName];
  return { easing: ease.easing, duration: reduced ? ease.reducedMs : ease.durationMs };
}
