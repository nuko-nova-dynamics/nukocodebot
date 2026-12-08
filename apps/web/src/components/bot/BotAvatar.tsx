import {
  type BotAvatar as BotAvatarDefinition,
  botAvatarEngineState,
  botAvatarFor,
  botAvatarShownState,
  botAvatarStillSvg,
  botAvatarThinkingBadge,
} from "@t3tools/client-runtime/state/bot-avatar";
import type { BotAvatarChoice } from "@t3tools/contracts";
import type { AvatarMood, AvatarState, AvatarStateDefinition } from "open-bot-avatar";
import { mountAvatar, type MountedAvatar } from "open-bot-avatar/dom";
import { useEffect, useRef, useState, type CSSProperties } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import {
  BOT_BIG_ACT_MIN_PX,
  botActFor,
  botRestingPose,
  botRigDefinition,
  botRigFor,
} from "./acts/rigs";
import type { ActFrame, BotAct, BotRig } from "./acts/types";
import { ActTargets, RigLayer, useBotActPlayer } from "./BotActStage";
import { botMarkClass, useBotMarkPresence } from "./useBotMarkPresence";

const stillFrames = new Map<string, string>();

function stillFrame(avatar: BotAvatarDefinition, state: AvatarState, mood: AvatarMood): string {
  const key = `${avatar.definition.id}:${avatar.color}:${state}:${mood}`;
  let frame = stillFrames.get(key);
  if (frame === undefined) {
    frame = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(botAvatarStillSvg(avatar, state, mood, { centered: true }))}`;
    stillFrames.set(key, frame);
  }
  return frame;
}

type AvatarGaze = { x: number; y: number } | null;

const PLAIN_EYES = { arc: 0, slit: 0 };

/** The "!" of a stopped white or pale gray Bot: dark enough to read on a light page, still neutral. */
const BLOCKED_ON_PALE = "#8a8a8a";

/** Whether a body color is pale enough that its "!" would fade into a light page. */
function botAvatarIsPale(color: string): boolean {
  const hex = /^#([0-9a-f]{6})$/i.exec(color)?.[1];
  if (hex === undefined) return false;
  const [r, g, b] = [0, 2, 4].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.8;
}

/**
 * The eye expressions an act can hold: the calm idle pose with the eyes shaped. Each sets the eye
 * shape itself, so a happy Bot's ^^ arcs give way to it while it lasts.
 */
const EXPRESSIONS: Record<NonNullable<ActFrame["eyes"]>, AvatarStateDefinition> = {
  closed: {
    id: "nuko-eyes-closed",
    pose: (ctx) => ({ ...ctx.rest(), eyes: PLAIN_EYES, blink: 1 }),
  },
  sleepy: {
    id: "nuko-eyes-sleepy",
    pose: (ctx) => ({ ...ctx.rest(), eyes: PLAIN_EYES, blink: 0.6 }),
  },
  wink: { id: "nuko-eyes-wink", pose: (ctx) => ({ ...ctx.rest(), eyes: PLAIN_EYES, squintR: 1 }) },
  bored: { id: "nuko-eyes-bored", pose: (ctx) => ({ ...ctx.rest(), eyes: { arc: 0, slit: 1 } }) },
};

function LiveAvatar(props: {
  avatar: BotAvatarDefinition;
  state: AvatarState;
  mood: AvatarMood;
  size: number;
  followPointer: boolean;
  lookAt: AvatarGaze;
  /** Called once the renderer has drawn its first frame, so the host can show it. Keep one identity. */
  onPainted: () => void;
  /** Where an act steers the eyes and turn from. */
  targets: ActTargets;
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const mountedRef = useRef<MountedAvatar | null>(null);
  const enteringRef = useRef(false);
  const lookRef = useRef({
    definition: props.avatar.definition,
    color: props.avatar.color,
    state: botAvatarEngineState(props.state),
    mood: props.mood,
    lookAt: props.lookAt,
  });
  const { avatar, mood, followPointer, lookAt, onPainted, targets } = props;
  // Nuko's own poses where it has one (BOT_NEEDS_YOU_STATE for waiting).
  const state = botAvatarEngineState(props.state);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the package's DOM renderer and destroys it on unmount
  useEffect(() => {
    // The renderer starts a pose it mounts in as already under way, which would skip `done`'s
    // celebration; that pose enters from idle once the first frame is drawn instead.
    const enters = props.state === "done";
    const host = hostRef.current!;
    // The renderer adds its canvas in the same frame it first paints it; until then the host is
    // empty, so the still drawing stays in front.
    const painted = new MutationObserver(() => {
      if (host.childElementCount === 0) return;
      painted.disconnect();
      onPainted();
    });
    painted.observe(host, { childList: true });
    const mounted = mountAvatar(host, {
      definition: avatar.definition,
      color: avatar.color,
      state: enters ? "idle" : state,
      mood,
      followPointer,
      lookAt,
      label: "",
    });
    mountedRef.current = mounted;
    enteringRef.current = enters;
    // An act looks and turns the body itself and shapes the eyes; null hands them back.
    // Each update() rewrites the host's styles and attributes, so a frame only sends one when
    // the steer changed; look and turn are rounded so drift below a pixel does not count.
    let sent = "";
    targets.setSteer((frame, force) => {
      if (enteringRef.current) return;
      const look = lookRef.current;
      const round = (value: number) => Math.round(value / 0.03) * 0.03;
      // A gaze the host set (at the composer, or straight ahead while handing over) wins.
      const gaze = look.lookAt ?? frame?.look ?? null;
      const lookAt = gaze === null ? null : { x: round(gaze.x), y: round(gaze.y) };
      const yaw = round(frame?.yaw ?? 0);
      const moodNow = frame?.happy === true ? "happy" : look.mood;
      const eyes = frame?.eyes;
      const key = `${lookAt?.x},${lookAt?.y}|${yaw}|${moodNow}|${eyes}|${look.state}`;
      if (key === sent && !force) return;
      sent = key;
      mounted.update({
        lookAt,
        view: { yaw, pitch: 0 },
        mood: moodNow,
        state: eyes === undefined ? look.state : EXPRESSIONS[eyes],
      });
    });
    let frame = enters
      ? requestAnimationFrame(() => {
          frame = requestAnimationFrame(() => {
            enteringRef.current = false;
            mounted.update(lookRef.current);
          });
        })
      : 0;
    return () => {
      targets.setSteer(null);
      painted.disconnect();
      cancelAnimationFrame(frame);
      enteringRef.current = false;
      mounted.destroy();
      mountedRef.current = null;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the look goes through update() below, so poses ease and a new shape or color does not restart a celebration; onPainted keeps one identity
  }, [followPointer]);
  const { definition, color } = avatar;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the look into the mounted renderer, which eases to the new pose
  useEffect(() => {
    lookRef.current = { definition, color, state, mood, lookAt };
    if (enteringRef.current) return;
    mountedRef.current?.update({ definition, color, state, mood, lookAt });
    // Re-send the act's steer on top, so a gaze the host clears hands back to the act.
    targets.resteer();
  }, [definition, color, state, mood, lookAt, targets]);
  return (
    <span
      ref={hostRef}
      aria-hidden
      className="block shrink-0"
      style={{ width: props.size, height: props.size }}
    />
  );
}

/** Where a live avatar looks while it hands over with its still pose, which looks straight ahead. */
const STRAIGHT_AHEAD = { x: 0, y: 0 };
/**
 * How long a live avatar holds the still pose's look after going live, and settles back to it
 * before going still: long enough for the renderer to ease its eyes.
 */
const HAND_IN_MS = 360;
const HAND_BACK_MS = 420;

/**
 * Whether a live avatar is handing over with its still pose: just after it goes live, and for a
 * moment after `live` turns off. Then it looks straight ahead, as the still pose does, so the cut
 * between the two drawings lands on matching poses.
 */
function useHandOver(
  live: boolean,
  /** Whether the live drawing was on screen as of the last render. */
  showing: boolean,
): { handingIn: boolean; handingBack: boolean } {
  const [wasLive, setWasLive] = useState(live);
  const [shownEdge, setEdge] = useState<"in" | "back" | null>(null);
  // The edge applies from this render on, so nothing downstream sees a frame without it.
  let edge = shownEdge;
  if (wasLive !== live) {
    // Live again while still handing back: the live drawing never left, so nothing hands in.
    // Stopped before the live drawing showed: the still one never left, so nothing hands back.
    edge = live ? (shownEdge === "back" ? null : "in") : showing ? "back" : null;
    setWasLive(live);
    setEdge(edge);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer ends the hand-over once the drawings line up
  useEffect(() => {
    if (edge === null) return;
    const timer = setTimeout(() => setEdge(null), edge === "in" ? HAND_IN_MS : HAND_BACK_MS);
    return () => clearTimeout(timer);
  }, [edge]);
  return { handingIn: live && edge === "in", handingBack: !live && edge === "back" };
}

/**
 * Whether the live drawing is mounted and whether it shows. It mounts hidden over the still one
 * and replaces it once it has painted and `ready` (its eyes have settled where the still pose's
 * are); when it stops, the still one returns at once. A cut between matching poses, so there is
 * never a blank or doubled frame.
 */
function useLiveLayer(wanted: boolean, ready: boolean) {
  const [painted, setPainted] = useState(false);
  if (!wanted && painted) setPainted(false);
  const onPainted = useStableCallback(() => setPainted(true));
  return { mounted: wanted, shows: wanted && painted && ready, onPainted };
}

type BotAvatarProps = {
  threadId: string;
  /** The avatar the Bot chose; absent picks one from its thread id. */
  choice?: BotAvatarChoice | null | undefined;
  state: AvatarState;
  /** How the Bot feels; happy shows ^^ eyes. */
  mood?: AvatarMood;
  size: number;
  live?: boolean;
  followPointer?: boolean;
  /** A fixed direction for a live avatar's eyes, each axis -1 to 1; overrides the pointer. Keep it stable between renders. */
  lookAt?: AvatarGaze;
  /**
   * Asks for an act: `idle` plays one of the shape's idle acts (or its state's act while it works
   * or waits) each time it is set, `greet` its greeting. The act plays out even if this clears.
   */
  act?: "idle" | "greet" | null;
};

/**
 * A Bot's avatar: a still pose, or animated while `live`. A shape with a rig (acts/rigs.ts) adds
 * parts and acts: on request, on a loop while live and busy, and its own `done` celebration.
 * Reduced motion keeps the still pose, which already carries the state. Each Bot gets its own
 * avatar state, so showing another Bot never carries over the last one's act or pose.
 */
export function BotAvatar(props: BotAvatarProps) {
  return <BotAvatarFor key={props.threadId} {...props} />;
}

function BotAvatarFor(props: BotAvatarProps) {
  const chosen = botAvatarFor(props.threadId, props.choice);
  const shown = botAvatarShownState(props.state, props.size);
  const mood = props.mood ?? "neutral";
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  // The rig draws under reduced motion too, so the still avatar is the same drawing; only its
  // acts stop.
  const rig = botRigFor(chosen.definition.id);
  // A pale body's "!" would vanish on a light page, so a stopped pale Bot draws it a shade darker.
  const color =
    shown === "blocked" && botAvatarIsPale(chosen.color) ? BLOCKED_ON_PALE : chosen.color;
  const avatar = { definition: botRigDefinition(chosen.definition, rig), color };
  const [targets] = useState(() => new ActTargets());
  const acting = reducedMotion ? undefined : rig;
  const once = useOneShotAct(
    acting,
    props.act ?? null,
    props.state,
    props.size < BOT_BIG_ACT_MIN_PX,
  );
  // The rig's own celebration replaces the renderer's (which would otherwise start as it ends),
  // and is happy only while it plays. A rig's working act carries the work, so the renderer's
  // own working swirl would fight it.
  const ownsState =
    (shown === "done" && rig?.done !== undefined) ||
    (shown === "working" && rig?.working !== undefined);
  const celebrates = once?.kind === "done";
  const state = ownsState ? "idle" : shown;
  // The renderer swaps the body for dots or "!" in these states; legs and props under a mark
  // would read as broken, so they leave with the body and return only once it is back.
  const marked = shown === "thinking" || shown === "blocked";
  const loopAct =
    once === null && props.live === true && acting !== undefined
      ? shown === "working"
        ? acting.working
        : shown === "waiting"
          ? acting.waiting
          : undefined
      : undefined;
  useBotActPlayer({
    rig,
    act: once?.act ?? loopAct,
    loop: once === null,
    run: once?.run ?? 0,
    rest: marked ? null : botRestingPose(rig, shown),
    size: props.size,
    reducedMotion,
    targets,
    onEnd: once?.end ?? noop,
  });
  const wantsLive = (props.live === true || once !== null) && !reducedMotion;
  const [liveShowing, setLiveShowing] = useState(false);
  const { handingIn, handingBack } = useHandOver(wantsLive, liveShowing);
  const handingOver = handingIn || handingBack;
  const live = useLiveLayer(wantsLive || handingBack, !handingIn);
  if (live.shows !== liveShowing) setLiveShowing(live.shows);
  const badge = useBotMarkPresence(botAvatarThinkingBadge(props.state, props.size));
  // Live, the renderer grows the body back from its mark, so the parts wait for it; still, the
  // body is back at once and so are they.
  const rigStyle: CSSProperties = marked
    ? { opacity: 0 }
    : reducedMotion || !live.shows
      ? {}
      : { transition: "opacity 160ms ease-out 180ms" };
  // Always wrapped, so a live avatar keeps running when the badge comes and goes.
  return (
    <span
      className="relative block shrink-0 contain-layout"
      style={{ width: props.size, height: props.size }}
    >
      <span
        ref={(element) => targets.setStage(element)}
        className="absolute inset-0 origin-[50%_90%]"
      >
        {rig === undefined ? null : (
          <span className="absolute inset-0" style={rigStyle}>
            <RigLayer
              rig={rig}
              layer="back"
              color={avatar.color}
              size={props.size}
              targets={targets}
            />
          </span>
        )}
        <StillAvatar
          avatar={avatar}
          state={state}
          mood={celebrates ? "happy" : mood}
          size={props.size}
          style={live.shows ? { opacity: 0 } : undefined}
        />
        {live.mounted ? (
          <span className="absolute inset-0" style={live.shows ? undefined : { opacity: 0 }}>
            <LiveAvatar
              avatar={avatar}
              state={state}
              mood={celebrates ? "happy" : mood}
              size={props.size}
              followPointer={props.followPointer === true}
              lookAt={handingOver ? STRAIGHT_AHEAD : (props.lookAt ?? null)}
              onPainted={live.onPainted}
              targets={targets}
            />
          </span>
        ) : null}
        {rig === undefined ? null : (
          <span className="absolute inset-0" style={rigStyle}>
            <RigLayer
              rig={rig}
              layer="front"
              color={avatar.color}
              size={props.size}
              targets={targets}
            />
          </span>
        )}
      </span>
      {badge === null ? null : <ThinkingBadge size={props.size} className={botMarkClass(badge)} />}
    </span>
  );
}

const noop = () => {};

type OneShot = {
  kind: "idle" | "greet" | "done";
  act: BotAct;
  run: number;
  end: () => void;
};

/**
 * The act playing once, if any: started when `act` is set (a fresh idle act each time) or when
 * the state turns `done`, and over when it has played out. A greeting does not cut into another
 * act; a celebration does.
 */
function useOneShotAct(
  rig: ReturnType<typeof botRigFor>,
  act: "idle" | "greet" | null,
  state: AvatarState,
  /** Too small for big acts. */
  small: boolean,
): OneShot | null {
  const [seen, setSeen] = useState({ act, state });
  // A random first pick, so Bots on one page do not all start with the same act.
  const [pick, setPick] = useState(() => Math.floor(Math.random() * 1000));
  const [playing, setPlaying] = useState<{
    kind: OneShot["kind"];
    act: BotAct;
    run: number;
    rig: BotRig;
  } | null>(null);
  const [runs, setRuns] = useState(0);
  const end = useStableCallback(() => setPlaying(null));
  // A Bot that starts thinking or stops shows dots or "!", and reduced motion stops acts: either
  // way, an act under way ends now rather than draw over them or wait to replay.
  // An act also belongs to the shape it was picked for: a new shape does not inherit it.
  if (playing !== null && (rig !== playing.rig || state === "thinking" || state === "blocked")) {
    setPlaying(null);
  }
  if (seen.act !== act || seen.state !== state) {
    setSeen({ act, state });
    let next: { kind: OneShot["kind"]; act: BotAct | undefined } | null = null;
    if (rig !== undefined && state === "done" && seen.state !== "done") {
      next = { kind: "done", act: rig.done };
    } else if (
      rig !== undefined &&
      act !== null &&
      act !== seen.act &&
      playing === null &&
      // A thinking or stopped Bot holds still, so its badge or "!" reads clearly.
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
    if (next?.act !== undefined) {
      setPlaying({ kind: next.kind, act: next.act, run: runs + 1, rig: rig! });
      setRuns(runs + 1);
    }
  }
  return playing === null ? null : { kind: playing.kind, act: playing.act, run: playing.run, end };
}

/** Three dots on a pill at a small avatar's corner, rising in turn while it thinks. */
function ThinkingBadge(props: { size: number; className: string | undefined }) {
  const dot = Math.max(2, Math.round(props.size * 0.08));
  return (
    <span
      aria-hidden
      ref={observeVisibleAnimation}
      className={cn(
        "absolute -bottom-0.5 -right-1 flex origin-bottom-right items-center justify-center rounded-full bg-popover shadow-xs ring-1 ring-foreground/15 dark:ring-foreground/35",
        props.className,
      )}
      style={{ gap: dot * 0.6, paddingInline: dot * 0.9, height: dot * 2.6 }}
    >
      {[0, 1, 2].map((index) => (
        <span
          key={index}
          className="bot-thinking-dot block rounded-full bg-foreground"
          style={{ width: dot, height: dot }}
        />
      ))}
    </span>
  );
}

function StillAvatar(props: {
  avatar: BotAvatarDefinition;
  state: AvatarState;
  mood?: AvatarMood | undefined;
  size: number;
  className?: string | undefined;
  style?: CSSProperties | undefined;
}) {
  const avatar = props.avatar;
  return (
    <img
      alt=""
      aria-hidden
      draggable={false}
      src={stillFrame(avatar, props.state, props.mood ?? "neutral")}
      // Positioned, so it paints in DOM order between a rig's back and front layers.
      className={cn("relative block shrink-0", props.className)}
      style={props.style}
      width={props.size}
      height={props.size}
    />
  );
}
