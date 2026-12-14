import {
  BOT_ACT_EASE_S,
  blendActFrame,
  clamp01,
  easeInOut,
  easeOut,
  resolvePartPose,
  type ActFrame,
  type BotAct,
  type BotRig,
  type ResolvedPartPose,
  type RigPart,
} from "@t3tools/client-runtime/nuko/bot-acts";

/** One numeric or degree channel sampled for React Native's native Animated driver. */
export type ScalarTrack<T> =
  | { readonly kind: "static"; readonly value: T }
  | { readonly kind: "animated"; readonly outputRange: ReadonlyArray<T> };

/** Whole-avatar stage transform channels about `[50, 90]`, already scaled to pixels (`unit`). */
export interface BodyTrack {
  readonly x: ScalarTrack<number>;
  readonly y: ScalarTrack<number>;
  readonly rotate: ScalarTrack<string>;
  readonly sx: ScalarTrack<number>;
  readonly sy: ScalarTrack<number>;
  /** True when rotation or scale leaves identity and needs the `[50, 90]` pivot. */
  readonly usesPivot: boolean;
  /** True when the body holds completely still at identity for the whole track. */
  readonly isIdentity: boolean;
}

/** One rig part's compiled animation plan for a single track. */
export type PartTrack =
  | { readonly kind: "hidden"; readonly part: RigPart }
  | { readonly kind: "static"; readonly part: RigPart; readonly pose: ResolvedPartPose }
  | {
      readonly kind: "animated";
      readonly part: RigPart;
      readonly x: ScalarTrack<number>;
      readonly y: ScalarTrack<number>;
      readonly rotate: ScalarTrack<string>;
      readonly sx: ScalarTrack<number>;
      readonly sy: ScalarTrack<number>;
      readonly opacity: ScalarTrack<number>;
      readonly usesPivot: boolean;
    };

/**
 * A compiled mobile act track: pre-sampled keyframes for native-driver `Animated.Value.interpolate`
 * plus a pure `sampleAt(seconds)` evaluator so `LiveAvatarSvg` steers eyes and yaw in lockstep.
 */
export interface MobileActTrack {
  readonly id: string;
  readonly durationMs: number;
  readonly loop: boolean;
  readonly inputRange: ReadonlyArray<number>;
  readonly body: BodyTrack;
  readonly backParts: ReadonlyArray<PartTrack>;
  readonly frontParts: ReadonlyArray<PartTrack>;
  sampleAt(elapsedSeconds: number): ActFrame;
  readonly endFrame: ActFrame;
}

const EPS = 1e-4;
const EMPTY_FRAME: ActFrame = {};
const SAMPLES_PER_SECOND = 30;
const MIN_SAMPLES = 12;
const MAX_SAMPLES = 96;

const round2 = (value: number): number => {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
};

const safeScale = (value: number): number => {
  // Android matrices warn when inverting an exact 0 scale; keep invisible scales sub-pixel non-zero.
  if (Math.abs(value) < 0.001) return value < 0 ? -0.001 : 0.001;
  return Math.round(value * 10000) / 10000;
};

const clampOpacity = (value: number): number => Math.round(clamp01(value) * 10000) / 10000;

const formatDeg = (degrees: number): string => `${round2(degrees)}deg`;

function numericTrack(values: ReadonlyArray<number>): ScalarTrack<number> {
  const first = values[0]!;
  let min = first;
  let max = first;
  for (let i = 1; i < values.length; i += 1) {
    const v = values[i]!;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (max - min <= EPS) return { kind: "static", value: first };
  return { kind: "animated", outputRange: values };
}

function degreeTrack(values: ReadonlyArray<number>): ScalarTrack<string> {
  const first = values[0]!;
  let min = first;
  let max = first;
  for (let i = 1; i < values.length; i += 1) {
    const v = values[i]!;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (max - min <= EPS) return { kind: "static", value: formatDeg(first) };
  return { kind: "animated", outputRange: values.map(formatDeg) };
}

const isConstantAt = (track: ScalarTrack<number>, target: number): boolean =>
  track.kind === "static" && Math.abs(track.value - target) <= EPS;

const isConstantZeroDeg = (track: ScalarTrack<string>): boolean =>
  track.kind === "static" && track.value === "0deg";

function compileBody(frames: ReadonlyArray<ActFrame>, unit: number): BodyTrack {
  const xs = frames.map((frame) => round2((frame.body?.x ?? 0) * unit));
  const ys = frames.map((frame) => round2((frame.body?.y ?? 0) * unit));
  const rots = frames.map((frame) => frame.body?.rotate ?? 0);
  const sxs = frames.map((frame) => safeScale(frame.body?.sx ?? 1));
  const sys = frames.map((frame) => safeScale(frame.body?.sy ?? 1));
  const x = numericTrack(xs);
  const y = numericTrack(ys);
  const rotate = degreeTrack(rots);
  const sx = numericTrack(sxs);
  const sy = numericTrack(sys);
  const usesPivot = !isConstantZeroDeg(rotate) || !isConstantAt(sx, 1) || !isConstantAt(sy, 1);
  const isIdentity = !usesPivot && isConstantAt(x, 0) && isConstantAt(y, 0);
  return { x, y, rotate, sx, sy, usesPivot, isIdentity };
}

function compilePart(part: RigPart, frames: ReadonlyArray<ActFrame>, unit: number): PartTrack {
  const poses = frames.map((frame) => resolvePartPose(part, frame.parts?.[part.id]));
  let maxOpacity = 0;
  for (const pose of poses) {
    if (pose.opacity > maxOpacity) maxOpacity = pose.opacity;
  }
  if (maxOpacity <= 0.001) return { kind: "hidden", part };

  const xs = poses.map((pose) => round2(pose.x * unit));
  const ys = poses.map((pose) => round2(pose.y * unit));
  const rots = poses.map((pose) => pose.rotate);
  const sxs = poses.map((pose) => safeScale(pose.sx));
  const sys = poses.map((pose) => safeScale(pose.sy));
  const opacities = poses.map((pose) => clampOpacity(pose.opacity));

  const x = numericTrack(xs);
  const y = numericTrack(ys);
  const rotate = degreeTrack(rots);
  const sx = numericTrack(sxs);
  const sy = numericTrack(sys);
  const opacity = numericTrack(opacities);

  if (
    x.kind === "static" &&
    y.kind === "static" &&
    rotate.kind === "static" &&
    sx.kind === "static" &&
    sy.kind === "static" &&
    opacity.kind === "static"
  ) {
    return { kind: "static", part, pose: poses[0]! };
  }

  const usesPivot = !isConstantZeroDeg(rotate) || !isConstantAt(sx, 1) || !isConstantAt(sy, 1);
  return { kind: "animated", part, x, y, rotate, sx, sy, opacity, usesPivot };
}

function compileTrack(input: {
  readonly id: string;
  readonly rig: BotRig;
  readonly totalSeconds: number;
  readonly loop: boolean;
  readonly unit: number;
  readonly sampleAt: (elapsedSeconds: number) => ActFrame;
  readonly endFrame: ActFrame;
}): MobileActTrack {
  const { id, rig, totalSeconds, loop, unit, sampleAt, endFrame } = input;
  const steps = Math.max(
    MIN_SAMPLES,
    Math.min(MAX_SAMPLES, Math.ceil(totalSeconds * SAMPLES_PER_SECOND)),
  );
  const inputRange: number[] = [];
  const frames: ActFrame[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    inputRange.push(t);
    // For loops, pin the closing keyframe to the opening one so Animated.loop wraps without a seam.
    frames.push(loop && i === steps ? frames[0]! : sampleAt(t * totalSeconds));
  }
  const backParts = rig.parts
    .filter((part) => part.layer === "back")
    .map((part) => compilePart(part, frames, unit));
  const frontParts = rig.parts
    .filter((part) => part.layer === "front")
    .map((part) => compilePart(part, frames, unit));
  return {
    id,
    durationMs: Math.max(16, Math.round(totalSeconds * 1000)),
    loop,
    inputRange,
    body: compileBody(frames, unit),
    backParts,
    frontParts,
    sampleAt,
    endFrame,
  };
}

/**
 * Compiles a one-shot act (`idle`, `greet`, or `done`) into a single native-driver timeline:
 * eases in from `from` over `BOT_ACT_EASE_S` if needed, plays `act`, and eases back to `rest` if
 * the Bot holds a resting pose (working or waiting).
 */
export function buildOneShotTrack(input: {
  readonly rig: BotRig;
  readonly act: BotAct;
  readonly from: ActFrame | null;
  readonly rest: ActFrame | null;
  readonly unit: number;
  readonly runKey: number;
}): MobileActTrack {
  const { rig, act, from, rest, unit, runKey } = input;
  const needsTail = rest !== null;
  const totalSeconds = act.seconds + (needsTail ? BOT_ACT_EASE_S : 0);
  const endFrame = rest ?? act.frame(1);
  const sampleAt = (elapsedSeconds: number): ActFrame => {
    const s = Math.max(0, Math.min(totalSeconds, elapsedSeconds));
    if (s <= act.seconds) {
      const raw = act.frame(clamp01(s / act.seconds));
      return from !== null && s < BOT_ACT_EASE_S
        ? blendActFrame(rig, from, raw, easeOut(s / BOT_ACT_EASE_S))
        : raw;
    }
    return blendActFrame(rig, act.frame(1), rest, easeInOut((s - act.seconds) / BOT_ACT_EASE_S));
  };
  return compileTrack({
    id: `once:${act.id}:${runKey}`,
    rig,
    totalSeconds,
    loop: false,
    unit,
    sampleAt,
    endFrame,
  });
}

/**
 * Compiles a continuous `working` or `waiting` act starting at `startPhase` (typically `act.still`
 * so transitioning from the still resting pose into the loop has zero jump).
 */
export function buildLoopTrack(input: {
  readonly rig: BotRig;
  readonly act: BotAct;
  readonly startPhase: number;
  readonly unit: number;
}): MobileActTrack {
  const { rig, act, startPhase, unit } = input;
  const anchor = act.frame(((startPhase % 1) + 1) % 1);
  const sampleAt = (elapsedSeconds: number): ActFrame => {
    const p = (((startPhase + elapsedSeconds / act.seconds) % 1) + 1) % 1;
    return act.frame(p);
  };
  return compileTrack({
    id: `loop:${act.id}:${round2(startPhase)}`,
    rig,
    totalSeconds: act.seconds,
    loop: true,
    unit,
    sampleAt,
    endFrame: anchor,
  });
}

/** Smoothly eases from `from` to `to` (null is plain rest) over `seconds` (default `BOT_ACT_EASE_S`). */
export function buildSettleTrack(input: {
  readonly rig: BotRig;
  readonly from: ActFrame | null;
  readonly to: ActFrame | null;
  readonly unit: number;
  readonly seconds?: number;
  readonly key: number;
}): MobileActTrack {
  const { rig, from, to, unit, key } = input;
  const totalSeconds = input.seconds ?? BOT_ACT_EASE_S;
  const endFrame = to ?? EMPTY_FRAME;
  const sampleAt = (elapsedSeconds: number): ActFrame => {
    const t = clamp01(elapsedSeconds / totalSeconds);
    if (t >= 1) return endFrame;
    return blendActFrame(rig, from, to, t * t * (3 - 2 * t));
  };
  return compileTrack({
    id: `settle:${key}`,
    rig,
    totalSeconds,
    loop: false,
    unit,
    sampleAt,
    endFrame,
  });
}

/** Whether two frames differ visibly enough to warrant an ease transition between them. */
export function framesDiffer(rig: BotRig, a: ActFrame | null, b: ActFrame | null): boolean {
  if (a === b) return false;
  const ba = a?.body;
  const bb = b?.body;
  if (
    Math.abs((ba?.x ?? 0) - (bb?.x ?? 0)) > 0.05 ||
    Math.abs((ba?.y ?? 0) - (bb?.y ?? 0)) > 0.05 ||
    Math.abs((ba?.rotate ?? 0) - (bb?.rotate ?? 0)) > 0.1 ||
    Math.abs((ba?.sx ?? 1) - (bb?.sx ?? 1)) > 0.005 ||
    Math.abs((ba?.sy ?? 1) - (bb?.sy ?? 1)) > 0.005
  ) {
    return true;
  }
  for (const part of rig.parts) {
    const pa = resolvePartPose(part, a?.parts?.[part.id]);
    const pb = resolvePartPose(part, b?.parts?.[part.id]);
    if (
      Math.abs(pa.x - pb.x) > 0.05 ||
      Math.abs(pa.y - pb.y) > 0.05 ||
      Math.abs(pa.rotate - pb.rotate) > 0.1 ||
      Math.abs(pa.sx - pb.sx) > 0.005 ||
      Math.abs(pa.sy - pb.sy) > 0.005 ||
      Math.abs(pa.opacity - pb.opacity) > 0.01
    ) {
      return true;
    }
  }
  return false;
}

/** At most this many avatars start an idle act within ACT_WINDOW_MS of each other, app-wide. */
const MAX_ACTING = 2;
const ACT_WINDOW_MS = 4500;
let recentStarts: number[] = [];

/** Whether another avatar may start a fidget act now, and if so counts it. */
export function takeBotActSlot(now = Date.now()): boolean {
  recentStarts = recentStarts.filter((at) => now - at < ACT_WINDOW_MS);
  if (recentStarts.length >= MAX_ACTING) return false;
  recentStarts.push(now);
  return true;
}

/** Resets the global fidget concurrency window (for unit tests). */
export function resetBotActSlots() {
  recentStarts = [];
}
