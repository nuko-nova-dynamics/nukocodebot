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
  botAvatarShownState,
  botAvatarStillSvg,
  botAvatarThinkingBadge,
  createBotAvatarAnimator,
} from "@t3tools/client-runtime/state/bot-avatar";
import type { BotAvatarChoice } from "@t3tools/contracts";
import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Animated as NativeAnimated, Easing, useAnimatedValue, View } from "react-native";
import { SvgXml } from "react-native-svg";

import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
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
  const showThinkingBadge = botAvatarThinkingBadge(props.state, props.size);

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
          style={{ position: "absolute", top: -padPx, left: -padPx }}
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
      <NativeAnimated.View
        style={{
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
        <LiveAvatarSvg
          avatar={avatar}
          state={bodyState}
          mood={bodyMood}
          size={props.size}
          gaze={props.gaze ?? null}
          controller={controller}
        />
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
      {showThinkingBadge ? <ThinkingBadge size={props.size} running={canAnimate} /> : null}
    </View>
  );
}

/** Three dots on a pill at a small avatar's corner, rising in turn while it thinks. */
function ThinkingBadge(props: { readonly size: number; readonly running: boolean }) {
  const dot = Math.max(2, Math.round(props.size * 0.08));
  const first = useAnimatedValue(0, { useNativeDriver: true });
  const second = useAnimatedValue(0, { useNativeDriver: true });
  const third = useAnimatedValue(0, { useNativeDriver: true });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hops the three thinking dots on the native driver while active, and stops on cleanup
  useEffect(() => {
    if (!props.running) {
      first.setValue(0);
      second.setValue(0);
      third.setValue(0);
      return;
    }
    const hop = (value: NativeAnimated.Value) =>
      NativeAnimated.sequence([
        NativeAnimated.timing(value, {
          toValue: 1,
          duration: 180,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }),
        NativeAnimated.timing(value, {
          toValue: 0,
          duration: 180,
          easing: Easing.in(Easing.quad),
          useNativeDriver: true,
        }),
      ]);
    const loop = NativeAnimated.loop(
      NativeAnimated.sequence([
        NativeAnimated.stagger(140, [hop(first), hop(second), hop(third)]),
        NativeAnimated.delay(320),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
      first.setValue(0);
      second.setValue(0);
      third.setValue(0);
    };
  }, [props.running, first, second, third]);
  const dots = [first, second, third];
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
