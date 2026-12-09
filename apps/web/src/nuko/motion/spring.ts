/**
 * Damped springs compiled to CSS `linear()` easing curves. A spring that starts at rest at 0 and
 * pulls toward 1 traces a curve that may overshoot and ring; sampled and simplified, that curve
 * runs as an ordinary CSS or Web Animations easing for as long as the spring takes to settle.
 */

export type Spring = {
  readonly stiffness: number;
  readonly damping: number;
  readonly mass?: number;
};

/** The spring's position at `seconds`, starting at rest at 0 and settling at 1. */
export function springPosition(spring: Spring, seconds: number): number {
  const mass = spring.mass ?? 1;
  const natural = Math.sqrt(spring.stiffness / mass);
  const ratio = spring.damping / (2 * Math.sqrt(spring.stiffness * mass));
  const t = seconds;
  if (ratio < 1) {
    const damped = natural * Math.sqrt(1 - ratio * ratio);
    const decay = Math.exp(-ratio * natural * t);
    return 1 - decay * (Math.cos(damped * t) + ((ratio * natural) / damped) * Math.sin(damped * t));
  }
  if (ratio === 1) {
    return 1 - Math.exp(-natural * t) * (1 + natural * t);
  }
  const root = natural * Math.sqrt(ratio * ratio - 1);
  const fast = -ratio * natural - root;
  const slow = -ratio * natural + root;
  return 1 - (slow * Math.exp(fast * t) - fast * Math.exp(slow * t)) / (slow - fast);
}

const STEP_MS = 1;
const LONGEST_MS = 10_000;

/**
 * How long the spring takes to settle: the first moment after which it never strays more than
 * `tolerance` from 1, rounded up to 10 ms.
 */
export function springSettleMs(spring: Spring, tolerance = 0.002): number {
  let lastOut = 0;
  for (let ms = 0; ms <= LONGEST_MS; ms += STEP_MS) {
    if (Math.abs(1 - springPosition(spring, ms / 1000)) > tolerance) lastOut = ms;
  }
  return Math.ceil((lastOut + STEP_MS) / 10) * 10;
}

type Point = { readonly at: number; readonly value: number };

/**
 * Drops points the straight line between their neighbors already reproduces within `tolerance`
 * (Ramer–Douglas–Peucker, measured vertically, which is the error `linear()` interpolation makes).
 */
function simplify(points: ReadonlyArray<Point>, tolerance: number): Point[] {
  const keep = new Array<boolean>(points.length).fill(false);
  keep[0] = true;
  keep[points.length - 1] = true;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop()!;
    const a = points[first]!;
    const b = points[last]!;
    let worst = -1;
    let worstError = tolerance;
    for (let index = first + 1; index < last; index += 1) {
      const point = points[index]!;
      const line = a.value + ((b.value - a.value) * (point.at - a.at)) / (b.at - a.at);
      const error = Math.abs(point.value - line);
      if (error > worstError) {
        worst = index;
        worstError = error;
      }
    }
    if (worst !== -1) {
      keep[worst] = true;
      stack.push([first, worst], [worst, last]);
    }
  }
  return points.filter((_, index) => keep[index]);
}

const trim = (value: number, digits: number) => String(Number(value.toFixed(digits)));

/**
 * The spring as a CSS `linear()` easing and the duration to run it for. Points sit at most
 * `tolerance` off the true curve, so a short string still draws the overshoot and ringing.
 */
export function springToLinear(
  spring: Spring,
  options: { readonly tolerance?: number; readonly settleTolerance?: number } = {},
): { readonly easing: string; readonly durationMs: number } {
  const durationMs = springSettleMs(spring, options.settleTolerance);
  const samples: Point[] = [];
  for (let ms = 0; ms <= durationMs; ms += STEP_MS) {
    samples.push({ at: ms / durationMs, value: springPosition(spring, ms / 1000) });
  }
  // The curve ends exactly at rest, so the animation's last frame matches the element's style.
  samples[samples.length - 1] = { at: 1, value: 1 };
  const kept = simplify(samples, options.tolerance ?? 0.002);
  const stops = kept.map((point, index) =>
    index === 0 || index === kept.length - 1
      ? trim(point.value, 4)
      : `${trim(point.value, 4)} ${trim(point.at * 100, 2)}%`,
  );
  return { easing: `linear(${stops.join(", ")})`, durationMs };
}
