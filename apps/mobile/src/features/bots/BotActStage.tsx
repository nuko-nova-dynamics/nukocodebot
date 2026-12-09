import {
  BOT_ACT_STAGE_ORIGIN,
  BOT_ACT_VIEWBOX_PAD,
  botPartFillColor,
  resolvePartPose,
  type ActFrame,
  type BotAct,
  type BotRig,
  type ResolvedPartPose,
  type RigPart,
} from "@t3tools/client-runtime/nuko/bot-acts";
import { memo, useMemo } from "react";
import { Animated as NativeAnimated, Easing } from "react-native";
import Svg, { G, Path } from "react-native-svg";

import {
  buildLoopTrack,
  buildOneShotTrack,
  buildSettleTrack,
  framesDiffer,
  type BodyTrack,
  type MobileActTrack,
  type PartTrack,
  type ScalarTrack,
} from "./botActTrack";

const VIEWBOX_SPAN = 100 + 2 * BOT_ACT_VIEWBOX_PAD;
const PADDED_VIEWBOX = `${-BOT_ACT_VIEWBOX_PAD} ${-BOT_ACT_VIEWBOX_PAD} ${VIEWBOX_SPAN} ${VIEWBOX_SPAN}`;
const EPS = 1e-4;

export interface ActiveTrackSnapshot {
  readonly track: MobileActTrack;
  readonly progress: NativeAnimated.Value;
  readonly runId: number;
  readonly onFinished: () => void;
}

export interface MobileActSyncInput {
  readonly rig: BotRig | undefined;
  readonly activeAct: BotAct | undefined;
  readonly activeRun: number;
  readonly isLoop: boolean;
  readonly rest: ActFrame | null;
  readonly marked: boolean;
  readonly canAnimate: boolean;
  readonly unit: number;
  readonly onOnceEnd: (() => void) | undefined;
}

/**
 * Owns one Bot avatar's native-driver act playback outside React state (mirroring web's
 * `ActTargets`), publishing the active compiled track via `useSyncExternalStore` and exposing
 * `sampleEyeFrame(now)` so `LiveAvatarSvg` steers eyes and yaw in lockstep with the native clock.
 */
export class MobileActController {
  private snapshot: ActiveTrackSnapshot | null = null;
  private readonly listeners = new Set<() => void>();
  private animation: NativeAnimated.CompositeAnimation | null = null;
  private startedAt = 0;
  private shownFrame: ActFrame | null = null;
  private rig: BotRig | undefined = undefined;
  private runId = 0;
  private disposed = false;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): ActiveTrackSnapshot | null => this.snapshot;

  /** Current act frame on the active native timeline for eye/yaw steering; null when resting. */
  sampleEyeFrame(now: number): ActFrame | null {
    if (this.snapshot === null) return null;
    return this.snapshot.track.sampleAt((now - this.startedAt) / 1000);
  }

  private currentFrame(): ActFrame | null {
    if (this.snapshot === null) return this.shownFrame;
    return this.snapshot.track.sampleAt((performance.now() - this.startedAt) / 1000);
  }

  private emit(next: ActiveTrackSnapshot | null) {
    if (this.snapshot === next) return;
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  private stopAnimation(captureFrame: boolean) {
    if (captureFrame && this.snapshot !== null) {
      this.shownFrame = this.snapshot.track.sampleAt((performance.now() - this.startedAt) / 1000);
    }
    this.animation?.stop();
    this.animation = null;
  }

  private queueTrack(track: MobileActTrack, runId: number, onFinished: () => void) {
    const progress = new NativeAnimated.Value(0, { useNativeDriver: true });
    this.startedAt = performance.now();
    this.emit({ track, progress, runId, onFinished });
  }

  /**
   * Starts native playback for the currently committed snapshot (called from `useEffect` after
   * React has attached every native `InterpolationAnimatedNode` to the mounted views).
   */
  play(snapshot: ActiveTrackSnapshot | null): () => void {
    if (this.disposed || snapshot === null || this.snapshot !== snapshot) return () => {};
    const { track, progress, runId, onFinished } = snapshot;
    progress.setValue(0);
    this.startedAt = performance.now();
    const timing = NativeAnimated.timing(progress, {
      toValue: 1,
      duration: track.durationMs,
      easing: Easing.linear,
      useNativeDriver: true,
    });
    const animation = track.loop ? NativeAnimated.loop(timing) : timing;
    this.animation = animation;
    let cancelled = false;
    animation.start(({ finished }) => {
      if (cancelled || this.disposed || !finished || this.runId !== runId) return;
      this.animation = null;
      this.shownFrame = track.endFrame;
      onFinished();
    });
    return () => {
      cancelled = true;
      if (this.animation === animation) {
        animation.stop();
        this.animation = null;
      }
    };
  }

  /** Synchronizes native playback with the avatar's current act, loop, resting pose, and motion settings. */
  sync(input: MobileActSyncInput) {
    if (this.disposed) return;
    const { rig, activeAct, activeRun, isLoop, rest, marked, canAnimate, unit, onOnceEnd } = input;
    const rigChanged = this.rig !== rig;
    this.rig = rig;
    this.stopAnimation(!rigChanged);
    if (rigChanged) {
      this.shownFrame = rest;
    }

    if (rig === undefined || marked || !canAnimate) {
      this.runId += 1;
      this.shownFrame = rest;
      this.emit(null);
      return;
    }

    const from = this.currentFrame();
    this.runId += 1;
    const runId = this.runId;

    if (activeAct !== undefined) {
      if (isLoop) {
        const startPhase = activeAct.still ?? 0.3;
        const loopAnchor = activeAct.frame(startPhase);
        const startLoop = () => {
          const loopTrack = buildLoopTrack({ rig, act: activeAct, startPhase, unit });
          this.queueTrack(loopTrack, runId, () => {});
        };
        if (framesDiffer(rig, from, loopAnchor)) {
          const intro = buildSettleTrack({ rig, from, to: loopAnchor, unit, key: runId });
          this.queueTrack(intro, runId, startLoop);
        } else {
          startLoop();
        }
        return;
      }
      const oneShot = buildOneShotTrack({
        rig,
        act: activeAct,
        from,
        rest,
        unit,
        runKey: activeRun,
      });
      this.queueTrack(oneShot, runId, () => {
        this.emit(null);
        onOnceEnd?.();
      });
      return;
    }

    if (framesDiffer(rig, from, rest)) {
      const settle = buildSettleTrack({ rig, from, to: rest, unit, key: runId });
      this.queueTrack(settle, runId, () => {
        this.emit(null);
      });
      return;
    }

    this.shownFrame = rest;
    this.emit(null);
  }

  dispose() {
    this.disposed = true;
    this.runId += 1;
    this.stopAnimation(false);
    this.snapshot = null;
    this.listeners.clear();
  }
}

type TransformItem =
  | { readonly translateX: number | NativeAnimated.AnimatedInterpolation<number> }
  | { readonly translateY: number | NativeAnimated.AnimatedInterpolation<number> }
  | { readonly rotate: string | NativeAnimated.AnimatedInterpolation<string> }
  | { readonly scaleX: number | NativeAnimated.AnimatedInterpolation<number> }
  | { readonly scaleY: number | NativeAnimated.AnimatedInterpolation<number> };

function resolveScalar<T extends number | string>(
  track: ScalarTrack<T>,
  progress: NativeAnimated.Value,
  inputRange: ReadonlyArray<number>,
): T | NativeAnimated.AnimatedInterpolation<T> {
  if (track.kind === "static") return track.value;
  return progress.interpolate({
    inputRange: inputRange as number[],
    outputRange: track.outputRange as T[],
    extrapolate: "clamp",
  }) as NativeAnimated.AnimatedInterpolation<T>;
}

function resolveShiftedNumber(
  track: ScalarTrack<number>,
  offset: number,
  progress: NativeAnimated.Value,
  inputRange: ReadonlyArray<number>,
): number | NativeAnimated.AnimatedInterpolation<number> {
  if (Math.abs(offset) <= EPS) return resolveScalar(track, progress, inputRange);
  if (track.kind === "static") return track.value + offset;
  return progress.interpolate({
    inputRange: inputRange as number[],
    outputRange: track.outputRange.map((value) => value + offset),
    extrapolate: "clamp",
  });
}

function isStaticAt(track: ScalarTrack<number>, value: number): boolean {
  return track.kind === "static" && Math.abs(track.value - value) <= EPS;
}

/**
 * Builds a React Native `transform` array that executes CSS's
 * `transform-origin: ox% oy%; transform: translate(x, y) rotate(r) scale(sx, sy)`
 * using only native-driver-compatible translate/rotate/scale operations (no `transformOrigin`).
 */
export function buildPivotTransform(input: {
  readonly x: ScalarTrack<number>;
  readonly y: ScalarTrack<number>;
  readonly rotate: ScalarTrack<string>;
  readonly sx: ScalarTrack<number>;
  readonly sy: ScalarTrack<number>;
  readonly usesPivot: boolean;
  readonly origin: readonly [number, number];
  readonly unit: number;
  readonly progress: NativeAnimated.Value;
  readonly inputRange: ReadonlyArray<number>;
}): Array<TransformItem> {
  const { x, y, rotate, sx, sy, usesPivot, origin, unit, progress, inputRange } = input;
  const ops: TransformItem[] = [];
  if (!usesPivot) {
    if (!isStaticAt(x, 0)) ops.push({ translateX: resolveScalar(x, progress, inputRange) });
    if (!isStaticAt(y, 0)) ops.push({ translateY: resolveScalar(y, progress, inputRange) });
    return ops;
  }
  const px = (origin[0] - 50) * unit;
  const py = (origin[1] - 50) * unit;
  if (!(isStaticAt(x, 0) && Math.abs(px) <= EPS)) {
    ops.push({ translateX: resolveShiftedNumber(x, px, progress, inputRange) });
  }
  if (!(isStaticAt(y, 0) && Math.abs(py) <= EPS)) {
    ops.push({ translateY: resolveShiftedNumber(y, py, progress, inputRange) });
  }
  if (!(rotate.kind === "static" && rotate.value === "0deg")) {
    ops.push({ rotate: resolveScalar(rotate, progress, inputRange) });
  }
  if (!isStaticAt(sx, 1)) ops.push({ scaleX: resolveScalar(sx, progress, inputRange) });
  if (!isStaticAt(sy, 1)) ops.push({ scaleY: resolveScalar(sy, progress, inputRange) });
  if (Math.abs(px) > EPS) ops.push({ translateX: -px });
  if (Math.abs(py) > EPS) ops.push({ translateY: -py });
  return ops;
}

/** Builds the native-driver transform array for the whole-avatar stage about `[50, 90]`. */
export function buildBodyStageTransform(
  body: BodyTrack,
  unit: number,
  progress: NativeAnimated.Value,
  inputRange: ReadonlyArray<number>,
): Array<TransformItem> {
  if (body.isIdentity) return [];
  return buildPivotTransform({
    x: body.x,
    y: body.y,
    rotate: body.rotate,
    sx: body.sx,
    sy: body.sy,
    usesPivot: body.usesPivot,
    origin: BOT_ACT_STAGE_ORIGIN,
    unit,
    progress,
    inputRange,
  });
}

function StaticPartPath(props: {
  readonly part: RigPart;
  readonly pose: ResolvedPartPose;
  readonly bodyColor: string;
}) {
  const { part, pose, bodyColor } = props;
  const fill = botPartFillColor(part.fill, bodyColor);
  const stroke = part.stroke === undefined ? undefined : botPartFillColor(part.stroke, bodyColor);
  const hasRotOrScale =
    Math.abs(pose.rotate) > EPS || Math.abs(pose.sx - 1) > EPS || Math.abs(pose.sy - 1) > EPS;
  const hasTranslate = Math.abs(pose.x) > EPS || Math.abs(pose.y) > EPS;
  const path = (
    <Path
      d={part.d}
      fill={fill}
      opacity={pose.opacity}
      {...(stroke === undefined
        ? {}
        : { stroke, strokeWidth: part.strokeWidth ?? 1.5, strokeLinejoin: "round" as const })}
    />
  );
  if (!hasRotOrScale && !hasTranslate) return path;
  return (
    <G
      x={pose.x}
      y={pose.y}
      originX={part.origin[0]}
      originY={part.origin[1]}
      rotation={pose.rotate}
      scaleX={pose.sx}
      scaleY={pose.sy}
    >
      {path}
    </G>
  );
}

/**
 * Memoized single-path SVG for one animated rig part, padded by `BOT_ACT_VIEWBOX_PAD` so flames,
 * steam, and raised limbs are never clipped.
 */
const AnimatedRigPartSvg = memo(function AnimatedRigPartSvg(props: {
  readonly part: RigPart;
  readonly bodyColor: string;
  readonly paddedSize: number;
}) {
  const { part, bodyColor, paddedSize } = props;
  const fill = botPartFillColor(part.fill, bodyColor);
  const stroke = part.stroke === undefined ? undefined : botPartFillColor(part.stroke, bodyColor);
  return (
    <Svg width={paddedSize} height={paddedSize} viewBox={PADDED_VIEWBOX} pointerEvents="none">
      <Path
        d={part.d}
        fill={fill}
        {...(stroke === undefined
          ? {}
          : { stroke, strokeWidth: part.strokeWidth ?? 1.5, strokeLinejoin: "round" as const })}
      />
    </Svg>
  );
});

function AnimatedRigPart(props: {
  readonly partTrack: Extract<PartTrack, { readonly kind: "animated" }>;
  readonly bodyColor: string;
  readonly size: number;
  readonly progress: NativeAnimated.Value;
  readonly inputRange: ReadonlyArray<number>;
}) {
  const { partTrack, bodyColor, size, progress, inputRange } = props;
  const unit = size / 100;
  const padPx = BOT_ACT_VIEWBOX_PAD * unit;
  const paddedSize = size + 2 * padPx;
  const style = useMemo(() => {
    const transform = buildPivotTransform({
      x: partTrack.x,
      y: partTrack.y,
      rotate: partTrack.rotate,
      sx: partTrack.sx,
      sy: partTrack.sy,
      usesPivot: partTrack.usesPivot,
      origin: partTrack.part.origin,
      unit,
      progress,
      inputRange,
    });
    const opacity = resolveScalar(partTrack.opacity, progress, inputRange);
    return {
      position: "absolute" as const,
      top: -padPx,
      left: -padPx,
      width: paddedSize,
      height: paddedSize,
      opacity,
      ...(transform.length === 0 ? {} : { transform }),
    };
  }, [partTrack, unit, progress, inputRange, padPx, paddedSize]);

  return (
    <NativeAnimated.View pointerEvents="none" style={style}>
      <AnimatedRigPartSvg part={partTrack.part} bodyColor={bodyColor} paddedSize={paddedSize} />
    </NativeAnimated.View>
  );
}

/**
 * Draws one rig layer (`back` or `front`) during an active native-driver track: all parts that
 * hold still share one `<Svg>`, hidden parts are skipped, and moving parts run on `Animated.View`
 * with `useNativeDriver: true`.
 */
export function ActiveRigLayer(props: {
  readonly parts: ReadonlyArray<PartTrack>;
  readonly bodyColor: string;
  readonly size: number;
  readonly progress: NativeAnimated.Value;
  readonly inputRange: ReadonlyArray<number>;
}) {
  const { parts, bodyColor, size, progress, inputRange } = props;
  const unit = size / 100;
  const padPx = BOT_ACT_VIEWBOX_PAD * unit;
  const paddedSize = size + 2 * padPx;
  // Keep the rig's draw order: adjacent still parts share one `<Svg>`, each moving part sits
  // between them where the rig puts it, so a swinging paw passes behind the parts drawn after it.
  type StaticTrack = Extract<PartTrack, { readonly kind: "static" }>;
  const runs: Array<
    | { readonly kind: "static"; readonly parts: StaticTrack[] }
    | Extract<PartTrack, { readonly kind: "animated" }>
  > = [];
  for (const entry of parts) {
    if (entry.kind === "hidden") continue;
    if (entry.kind === "animated") {
      runs.push(entry);
      continue;
    }
    const last = runs[runs.length - 1];
    if (last?.kind === "static" && "parts" in last) last.parts.push(entry);
    else runs.push({ kind: "static", parts: [entry] });
  }
  if (runs.length === 0) return null;
  return (
    <>
      {runs.map((run) =>
        "parts" in run ? (
          <Svg
            key={`static:${run.parts[0]!.part.id}`}
            width={paddedSize}
            height={paddedSize}
            viewBox={PADDED_VIEWBOX}
            pointerEvents="none"
            style={{ position: "absolute", top: -padPx, left: -padPx }}
          >
            {run.parts.map((entry) => (
              <StaticPartPath
                key={entry.part.id}
                part={entry.part}
                pose={entry.pose}
                bodyColor={bodyColor}
              />
            ))}
          </Svg>
        ) : (
          <AnimatedRigPart
            key={run.part.id}
            partTrack={run}
            bodyColor={bodyColor}
            size={size}
            progress={progress}
            inputRange={inputRange}
          />
        ),
      )}
    </>
  );
}

/**
 * Draws one static rig layer (`back` or `front`) at `rest` when the avatar body is live (e.g.,
 * glancing at the composer) without an act running.
 */
export function StaticRigLayer(props: {
  readonly rig: BotRig;
  readonly layer: "back" | "front";
  readonly rest: ActFrame | null;
  readonly bodyColor: string;
  readonly size: number;
}) {
  const { rig, layer, rest, bodyColor, size } = props;
  const unit = size / 100;
  const padPx = BOT_ACT_VIEWBOX_PAD * unit;
  const paddedSize = size + 2 * padPx;
  const visible = rig.parts
    .filter((part) => part.layer === layer)
    .map((part) => ({ part, pose: resolvePartPose(part, rest?.parts?.[part.id]) }))
    .filter(({ pose }) => pose.opacity > 0.001);
  if (visible.length === 0) return null;
  return (
    <Svg
      width={paddedSize}
      height={paddedSize}
      viewBox={PADDED_VIEWBOX}
      pointerEvents="none"
      style={{ position: "absolute", top: -padPx, left: -padPx }}
    >
      {visible.map(({ part, pose }) => (
        <StaticPartPath key={part.id} part={part} pose={pose} bodyColor={bodyColor} />
      ))}
    </Svg>
  );
}
