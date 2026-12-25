import {
  BOT_ACT_EXPRESSIONS,
  BOT_ACT_STAGE_ORIGIN,
  BOT_ACT_VIEWBOX_PAD,
  BOT_BIG_ACT_MIN_PX,
  botActFor,
  botRestingPose,
  botRigDefinition,
  botRigFor,
  botRiggedStillSvg,
  type ActFrame,
  type BotAct,
  type BotRig,
} from "@t3tools/client-runtime/nuko/bot-acts";
import {
  type AvatarMood,
  type AvatarState,
  type BotAvatar as BotAvatarLook,
  botAvatarEngineState,
  botAvatarFor,
  botAvatarFrameSvg,
  botAvatarIsPale,
  botAvatarShownState,
  botAvatarStillSvg,
  botAvatarThinkingBadge,
  createBotAvatarAnimator,
} from "@t3tools/client-runtime/state/bot-avatar";
import type { BotAvatarChoice } from "@t3tools/contracts/bots";
import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  Animated as NativeAnimated,
  Easing,
  Platform,
  useAnimatedValue,
  View,
  type ViewStyle,
} from "react-native";
import { SvgXml } from "react-native-svg";

import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  ActiveRigLayer,
  buildBodyStageTransform,
  MobileActController,
  StaticRigLayer,
} from "./BotActStage";

// Each live body frame rebuilds an SVG string on the JS thread; rig parts and stage transforms run
// independently at 60/120 fps on the native driver, so small avatars can update eyes at 16 fps.
const LARGE_FRAME_MS = 1000 / 24;
const SMALL_FRAME_MS = 1000 / 16;

/**
 * A thin edge around the drawing (as the web sidebar's 1 px drop shadow) for a Bot whose color
 * would vanish into the page now that no plate sits behind it. It follows the drawing's alpha: a
 * layer shadow on iOS, a drop-shadow filter on Android 12+ (older Android draws no edge).
 */
function avatarEdge(shadow: "#000000" | "#ffffff", alpha: number): ViewStyle | null {
  return (
    Platform.select<ViewStyle | null>({
      ios: {
        shadowColor: shadow,
        shadowOffset: { width: 0, height: 0.5 },
        shadowOpacity: alpha,
        shadowRadius: 0.75,
      },
      android: {
        filter: [
          {
            dropShadow: {
              offsetX: 0,
              offsetY: 0.5,
              standardDeviation: 0.75,
              color: `${shadow}${Math.round(alpha * 255)
                .toString(16)
                .padStart(2, "0")}`,
            },
          },
        ],
      },
    }) ?? null
  );
}
const EDGE_ON_LIGHT = avatarEdge("#000000", 0.45);
const EDGE_ON_DARK = avatarEdge("#ffffff", 0.55);

/** Whether a body color is dark enough to vanish on the dark theme (a Bot can pick any hex). */
function isDeepColor(color: string): boolean {
  const hex = /^#([0-9a-f]{6})$/i.exec(color)?.[1];
  if (hex === undefined) return false;
  const [r, g, b] = [0, 2, 4].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! < 0.12;
}

/**
 * Draws the avatar's body and eyes frame by frame while live or playing an act. When an act is
 * running, steers the animator's gaze target, eye expression, happy mood, and 3D yaw in lockstep
 * with the native-driver rig stage.
 */
function LiveAvatarSvg(props: {
  readonly avatar: BotAvatarLook;
  readonly state: AvatarState;
  readonly mood: AvatarMood;
  readonly size: number;
  readonly gaze: { readonly x: number; readonly y: number } | null;
  readonly controller: MobileActController;
}) {
  const { state, mood, gaze, size, controller } = props;
  const { definition, color } = props.avatar;
  const [xml, setXml] = useState(() =>
    botAvatarStillSvg(props.avatar, state, mood, { centered: true }),
  );
  // One animator and clock for the mount, so a change of state or eye expression eases smoothly.
  const [animator] = useState(() => {
    const created = createBotAvatarAnimator();
    if (state === "done") {
      created.step({
        now: performance.now(),
        state: "idle",
        mood,
        target: null,
        reducedMotion: false,
      });
    }
    return created;
  });
  const [startedAt] = useState(() => performance.now());
  const frameMs = size < BOT_BIG_ACT_MIN_PX ? SMALL_FRAME_MS : LARGE_FRAME_MS;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the body SVG on the display clock while live or acting, and stops on cleanup
  useEffect(() => {
    let lastDrawnAt = -Infinity;
    let frame = 0;
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      if (now - lastDrawnAt < frameMs) return;
      lastDrawnAt = now;
      const actFrame = controller.sampleEyeFrame(now);
      // Host gaze (e.g. watching the composer) wins over an act's look, matching web.
      const lookTarget = gaze ?? actFrame?.look ?? null;
      const yaw = actFrame?.yaw ?? 0;
      const frameMood: AvatarMood = actFrame?.happy === true ? "happy" : mood;
      const engineState =
        actFrame?.eyes !== undefined
          ? BOT_ACT_EXPRESSIONS[actFrame.eyes]
          : botAvatarEngineState(state);
      const step = animator.step({
        now,
        state: engineState,
        mood: frameMood,
        target: lookTarget,
        reducedMotion: false,
      });
      setXml(
        botAvatarFrameSvg(
          { definition, color },
          {
            state: engineState,
            mood: frameMood,
            time: (now - startedAt) / 1000,
            stateAge: step.stateAge,
            motionBlend: step.motionBlend,
            gaze: step.gaze,
            ...(Math.abs(yaw) > 1e-4 ? { view: { yaw, pitch: 0 } } : {}),
          },
        ),
      );
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [animator, startedAt, definition, color, state, mood, gaze, frameMs, controller]);
  return <SvgXml xml={xml} width={size} height={size} />;
}

type OneShot = {
  readonly kind: "idle" | "greet" | "done";
  readonly act: BotAct;
  readonly run: number;
  readonly end: () => void;
};

/**
 * The act playing once, if any: started when `act` is set (a fresh idle act each time) or when
 * the state turns `done`, and over when it has played out. A celebration cuts into any act; an
 * explicit press greeting can wake an idle act without cutting into another greeting or celebration.
 */
function useOneShotAct(
  rig: BotRig | undefined,
  act: "idle" | "greet" | null,
  state: AvatarState,
  small: boolean,
): OneShot | null {
  const [seen, setSeen] = useState<{
    readonly act: "idle" | "greet" | null;
    readonly state: AvatarState;
  }>({ act: null, state });
  // A random first pick, so Bots on one screen do not all start with the same idle act.
  const [pick, setPick] = useState(() => Math.floor(Math.random() * 1000));
  const [playing, setPlaying] = useState<{
    readonly kind: OneShot["kind"];
    readonly act: BotAct;
    readonly run: number;
    readonly rig: BotRig;
  } | null>(null);
  const [runs, setRuns] = useState(0);
  const end = useCallback(() => setPlaying(null), []);

  // A thinking or stopped Bot shows dots or "!", and Reduce Motion stops acts: clear at once.
  if (playing !== null && (rig !== playing.rig || state === "thinking" || state === "blocked")) {
    setPlaying(null);
  }
  if (seen.act !== act || seen.state !== state) {
    setSeen({ act, state });
    let next: { readonly kind: OneShot["kind"]; readonly act: BotAct | undefined } | null = null;
    if (rig !== undefined && state === "done" && seen.state !== "done") {
      next = { kind: "done", act: rig.done };
    } else if (
      rig !== undefined &&
      act !== null &&
      act !== seen.act &&
      (playing === null || (act === "greet" && playing.kind === "idle")) &&
      state !== "thinking" &&
      state !== "blocked"
    ) {
      const busy = state === "working" || state === "waiting";
      next = {
        kind: act,
        act: act === "idle" && busy ? botActFor(rig, state, 0) : botActFor(rig, act, pick, small),
      };
      if (act === "idle") setPick(pick + 1);
    }
    if (next?.act !== undefined && rig !== undefined) {
      setPlaying({ kind: next.kind, act: next.act, run: runs + 1, rig });
      setRuns(runs + 1);
    }
  }
  return playing === null ? null : { kind: playing.kind, act: playing.act, run: playing.run, end };
}

function staticStageTransform(body: ActFrame["body"], unit: number) {
  if (body === undefined) return undefined;
  const x = (body.x ?? 0) * unit;
  const y = (body.y ?? 0) * unit;
  const rotate = body.rotate ?? 0;
  const sx = body.sx ?? 1;
  const sy = body.sy ?? 1;
  const hasPivot = Math.abs(rotate) > 1e-4 || Math.abs(sx - 1) > 1e-4 || Math.abs(sy - 1) > 1e-4;
  if (!hasPivot) {
    if (Math.abs(x) <= 1e-4 && Math.abs(y) <= 1e-4) return undefined;
    return [{ translateX: x }, { translateY: y }];
  }
  const py = (BOT_ACT_STAGE_ORIGIN[1] - 50) * unit;
  return [
    { translateX: x },
    { translateY: y + py },
    { rotate: `${rotate}deg` },
    { scaleX: sx },
    { scaleY: sy },
    { translateY: -py },
  ];
}

export type BotAvatarProps = {
  readonly threadId: string;
  /** The avatar the Bot chose; absent picks one from its thread id. */
  readonly choice?: BotAvatarChoice | null | undefined;
  readonly state: AvatarState;
  readonly mood?: AvatarMood;
  readonly size: number;
  /** Plays the state's motion and working/waiting loops while true. */
  readonly live?: boolean;
  /** Where a live avatar looks, each axis -1 to 1. Keep it stable between renders. */
  readonly gaze?: { readonly x: number; readonly y: number } | null;
  /**
   * Asks for an act: `idle` plays one of the shape's idle acts (or its state's act while it works
   * or waits) each time it is set, `greet` its greeting. The act plays out even if this clears.
   */
  readonly act?: "idle" | "greet" | null;
};

/**
 * A Bot's avatar: a still pose (with its shape's rig and working/waiting resting pose) drawn in
 * one cached SVG, or animated on the native driver while `live` or playing an act. Under Reduce
 * Motion nothing moves, and stills still show every rig and resting pose.
 */
export const BotAvatar = memo(function BotAvatar(props: BotAvatarProps) {
  return <BotAvatarFor key={props.threadId} {...props} />;
});

function BotAvatarFor(props: BotAvatarProps) {
  const reducedMotion = useReduceMotionEnabled();
  const appActive = useAppActive();
  const canAnimate = !reducedMotion && appActive;
  const chosen = botAvatarFor(props.threadId, props.choice);
  const shown = botAvatarShownState(props.state, props.size);
  const mood = props.mood ?? "neutral";
  const rig = botRigFor(chosen.definition.id);
  const avatar = { definition: botRigDefinition(chosen.definition, rig), color: chosen.color };
  const actingRig = canAnimate ? rig : undefined;
  const once = useOneShotAct(
    actingRig,
    props.act ?? null,
    props.state,
    props.size < BOT_BIG_ACT_MIN_PX,
  );
  // The rig's own celebration and working acts carry those states so the stock ribbons do not fight them.
  const ownsState =
    (shown === "done" && rig?.done !== undefined) ||
    (shown === "working" && rig?.working !== undefined);
  const celebrates = once?.kind === "done";
  const bodyState = ownsState ? "idle" : shown;
  const bodyMood: AvatarMood = celebrates ? "happy" : mood;
  // Dots or "!" replace the body, so rig parts leave with it.
  const marked = shown === "thinking" || shown === "blocked";
  const rest = marked ? null : botRestingPose(rig, shown);
  const loopAct =
    once === null && props.live === true && actingRig !== undefined
      ? shown === "working"
        ? actingRig.working
        : shown === "waiting"
          ? actingRig.waiting
          : undefined
      : undefined;
  const activeAct = once?.act ?? loopAct;
  const activeRun = once?.run ?? 0;
  const isLoop = once === null && loopAct !== undefined;
  const onOnceEnd = once?.end;
  const unit = props.size / 100;

  const [controller] = useState(() => new MobileActController());
  const activeTrack = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops native-driver animations when the avatar unmounts
  useEffect(() => () => controller.dispose(), [controller]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes the native-driver act controller with the current act, loop, and resting pose
  useEffect(() => {
    controller.sync({
      rig,
      activeAct,
      activeRun,
      isLoop,
      rest,
      marked,
      canAnimate,
      unit,
      onOnceEnd,
    });
  }, [controller, rig, activeAct, activeRun, isLoop, rest, marked, canAnimate, unit, onOnceEnd]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts native-driver timing once React has attached the track's interpolated styles
  useEffect(() => controller.play(activeTrack), [controller, activeTrack]);

  const stageTransform = useMemo(() => {
    if (activeTrack === null) return undefined;
    const ops = buildBodyStageTransform(
      activeTrack.track.body,
      unit,
      activeTrack.progress,
      activeTrack.track.inputRange,
    );
    return ops.length === 0 ? undefined : ops;
  }, [activeTrack, unit]);

  const padPx = BOT_ACT_VIEWBOX_PAD * unit;
  const paddedSize = props.size + 2 * padPx;
  const wantsLive = canAnimate && (props.live === true || activeTrack !== null);
  // A working or waiting loop can run for minutes, so its rig moves on the native driver over a
  // still body; the body is redrawn on JS only for a one-shot act, a reaction or a host's gaze.
  const bodyLive = once !== null || props.gaze != null || (props.live === true && !isLoop);
  const showThinkingBadge = botAvatarThinkingBadge(props.state, props.size);
  // With no plate behind it, a white Bot would vanish on the light theme and a black one on the
  // dark theme: give those a thin edge.
  const { themeAppearance } = useAppearancePreferences();
  const edge =
    themeAppearance === "light"
      ? botAvatarIsPale(avatar.color)
        ? EDGE_ON_LIGHT
        : null
      : isDeepColor(avatar.color)
        ? EDGE_ON_DARK
        : null;

  if (!wantsLive) {
    const stillXml = botRiggedStillSvg(avatar, rig, bodyState, bodyMood, rest, {
      centered: true,
      marked,
    });
    return (
      <View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ width: props.size, height: props.size }}
      >
        <SvgXml
          xml={stillXml}
          width={paddedSize}
          height={paddedSize}
          style={{ position: "absolute", top: -padPx, left: -padPx, ...edge }}
        />
        {showThinkingBadge ? <ThinkingBadge size={props.size} running={canAnimate} /> : null}
      </View>
    );
  }

  const staticStage =
    activeTrack === null && !marked ? staticStageTransform(rest?.body, unit) : undefined;

  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: props.size, height: props.size }}
    >
      {/* The edge sits on a box a whole avatar wider on every side: an Android filter clips to
          its view, and an act (a flame, a broom, a lift-off) reaches past the avatar's box. */}
      <View
        style={{
          position: "absolute",
          top: -props.size,
          left: -props.size,
          width: props.size * 3,
          height: props.size * 3,
          ...edge,
        }}
      >
        <NativeAnimated.View
          style={{
            position: "absolute",
            top: props.size,
            left: props.size,
            width: props.size,
            height: props.size,
            ...(stageTransform !== undefined
              ? { transform: stageTransform }
              : staticStage !== undefined
                ? { transform: staticStage }
                : {}),
          }}
        >
          {marked || rig === undefined ? null : activeTrack !== null ? (
            <ActiveRigLayer
              parts={activeTrack.track.backParts}
              bodyColor={avatar.color}
              size={props.size}
              progress={activeTrack.progress}
              inputRange={activeTrack.track.inputRange}
            />
          ) : (
            <StaticRigLayer
              rig={rig}
              layer="back"
              rest={rest}
              bodyColor={avatar.color}
              size={props.size}
            />
          )}
          {bodyLive ? (
            <LiveAvatarSvg
              avatar={avatar}
              state={bodyState}
              mood={bodyMood}
              size={props.size}
              gaze={props.gaze ?? null}
              controller={controller}
            />
          ) : (
            <SvgXml
              xml={botAvatarStillSvg(avatar, bodyState, bodyMood, { centered: true })}
              width={props.size}
              height={props.size}
            />
          )}
          {marked || rig === undefined ? null : activeTrack !== null ? (
            <ActiveRigLayer
              parts={activeTrack.track.frontParts}
              bodyColor={avatar.color}
              size={props.size}
              progress={activeTrack.progress}
              inputRange={activeTrack.track.inputRange}
            />
          ) : (
            <StaticRigLayer
              rig={rig}
              layer="front"
              rest={rest}
              bodyColor={avatar.color}
              size={props.size}
            />
          )}
        </NativeAnimated.View>
      </View>
      {showThinkingBadge ? <ThinkingBadge size={props.size} running={canAnimate} /> : null}
    </View>
  );
}

// One pass of the thinking dots: each rises for 180 ms and falls for 180 ms, 140 ms after the one
// before it, then all rest until the pass ends.
const THINKING_CYCLE_MS = 960;
const THINKING_DOT_RANGES = [0, 1, 2].map((index) => {
  const start = (index * 140) / THINKING_CYCLE_MS;
  const peak = (index * 140 + 180) / THINKING_CYCLE_MS;
  const end = (index * 140 + 360) / THINKING_CYCLE_MS;
  return start === 0
    ? { inputRange: [0, peak, end, 1], outputRange: [0, 1, 0, 0] }
    : { inputRange: [0, start, peak, end, 1], outputRange: [0, 0, 1, 0, 0] };
});

/** Three dots on a pill at a small avatar's corner, rising in turn while it thinks. */
function ThinkingBadge(props: { readonly size: number; readonly running: boolean }) {
  const dot = Math.max(2, Math.round(props.size * 0.08));
  // One value loops 0 to 1 on the native driver and each dot reads its own phase of it, so a
  // thinking avatar costs the JS thread nothing per pass (a sequence or stagger loops on JS).
  const phase = useAnimatedValue(0, { useNativeDriver: true });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loops the thinking dots on the native driver while active, and stops on cleanup
  useEffect(() => {
    if (!props.running) {
      phase.setValue(0);
      return;
    }
    const loop = NativeAnimated.loop(
      NativeAnimated.timing(phase, {
        toValue: 1,
        duration: THINKING_CYCLE_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => {
      loop.stop();
      phase.setValue(0);
    };
  }, [props.running, phase]);
  const dots = THINKING_DOT_RANGES.map((range) => phase.interpolate(range));
  return (
    <View
      className="absolute flex-row items-center justify-center rounded-full border border-border bg-card"
      style={{
        right: -dot,
        bottom: -dot / 2,
        gap: dot * 0.6,
        paddingHorizontal: dot * 0.9,
        height: dot * 2.6,
      }}
    >
      {dots.map((value, index) => (
        <NativeAnimated.View
          // oxlint-disable-next-line react/no-array-index-key -- three fixed dots
          key={index}
          className="rounded-full bg-foreground-muted"
          style={{
            width: dot,
            height: dot,
            transform: [
              {
                translateY: value.interpolate({
                  inputRange: [0, 1],
                  outputRange: [0, -Math.max(1.5, dot * 0.7)],
                }),
              },
            ],
          }}
        />
      ))}
    </View>
  );
}
