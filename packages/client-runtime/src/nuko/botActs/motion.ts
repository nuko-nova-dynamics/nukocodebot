import { clamp01, easeInOut, mix, span } from "./types.ts";

/**
 * A hop across [a, b] of the progress: a crouch before take-off, a stretch on the way up, and a
 * squash on landing. Returns the body's offset and squash; combine it with other motion.
 */
export function hop(
  p: number,
  a: number,
  b: number,
  height: number,
): { y: number; sx: number; sy: number } {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return { y: 0, sx: 1, sy: 1 };
  // 0-0.2 crouch, 0.2-0.8 airborne, 0.8-1 landing.
  if (t < 0.2) {
    const k = Math.sin((Math.PI * t) / 0.2);
    return { y: 0, sx: 1 + 0.1 * k, sy: 1 - 0.12 * k };
  }
  if (t < 0.8) {
    const air = (t - 0.2) / 0.6;
    const rise = Math.sin(Math.PI * air);
    // Stretched leaving the ground and coming back to it, round at the top. The stretch ramps in
    // and out at the ground, so it meets the crouch and the landing without a jump.
    const stretch = 0.1 * (1 - rise) * Math.min(1, 3 * Math.sin(Math.PI * air));
    return { y: -height * rise, sx: 1 - stretch * 0.6, sy: 1 + stretch };
  }
  const k = Math.sin((Math.PI * (t - 0.8)) / 0.2);
  return { y: 0, sx: 1 + 0.12 * k, sy: 1 - 0.14 * k };
}

/** How far a walk's legs swing, degrees, at progress `p` for a walk across [a, b] taking `steps` steps. */
export function stride(p: number, a: number, b: number, steps: number, swing = 24): number {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return 0;
  // The swing grows over the first step and dies over the last, so feet start and end planted.
  const amount = clamp01(Math.min(t, 1 - t) * steps);
  return swing * amount * Math.sin(Math.PI * steps * t);
}

/** The small rise and fall of a body as it walks: up as each leg passes under it. */
export function walkBob(p: number, a: number, b: number, steps: number, height = 1.4): number {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return 0;
  const amount = clamp01(Math.min(t, 1 - t) * steps);
  return -height * amount * Math.abs(Math.sin(Math.PI * steps * t));
}

/** Keyframes on one number: [progress, value] pairs, eased in and out between them. */
export function keys(p: number, frames: ReadonlyArray<readonly [number, number]>): number {
  const first = frames[0]!;
  if (p <= first[0]) return first[1];
  for (let i = 1; i < frames.length; i += 1) {
    const [at, value] = frames[i]!;
    const [before, from] = frames[i - 1]!;
    if (p <= at) return mix(from, value, easeInOut((p - before) / (at - before)));
  }
  return frames[frames.length - 1]![1];
}
