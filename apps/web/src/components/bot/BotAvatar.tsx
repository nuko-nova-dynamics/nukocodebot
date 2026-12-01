import {
  type BotAvatar as BotAvatarDefinition,
  botAvatarFor,
  botAvatarShownState,
  botAvatarStillSvg,
  botAvatarThinkingBadge,
} from "@t3tools/client-runtime/state/bot-avatar";
import type { BotAvatarChoice } from "@t3tools/contracts";
import type { AvatarMood, AvatarState } from "open-bot-avatar";
import { mountAvatar, type MountedAvatar } from "open-bot-avatar/dom";
import { useEffect, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";

const stillFrames = new Map<string, string>();

function stillFrame(avatar: BotAvatarDefinition, state: AvatarState, mood: AvatarMood): string {
  const key = `${avatar.definition.id}:${avatar.color}:${state}:${mood}`;
  let frame = stillFrames.get(key);
  if (frame === undefined) {
    frame = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(botAvatarStillSvg(avatar, state, mood))}`;
    stillFrames.set(key, frame);
  }
  return frame;
}

type AvatarGaze = { x: number; y: number } | null;

function LiveAvatar(props: {
  avatar: BotAvatarDefinition;
  state: AvatarState;
  mood: AvatarMood;
  size: number;
  followPointer: boolean;
  lookAt: AvatarGaze;
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const mountedRef = useRef<MountedAvatar | null>(null);
  const enteringRef = useRef(false);
  const lookRef = useRef({
    definition: props.avatar.definition,
    color: props.avatar.color,
    state: props.state,
    mood: props.mood,
    lookAt: props.lookAt,
  });
  const { avatar, state, mood, followPointer, lookAt } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the package's DOM renderer and destroys it on unmount
  useEffect(() => {
    // The renderer starts a pose it mounts in as already under way, which would skip `done`'s
    // celebration; that pose enters from idle once the first frame is drawn instead.
    const enters = state === "done";
    const mounted = mountAvatar(hostRef.current!, {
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
    let frame = enters
      ? requestAnimationFrame(() => {
          frame = requestAnimationFrame(() => {
            enteringRef.current = false;
            mounted.update(lookRef.current);
          });
        })
      : 0;
    return () => {
      cancelAnimationFrame(frame);
      enteringRef.current = false;
      mounted.destroy();
      mountedRef.current = null;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the look goes through update() below, so poses ease and a new shape or color does not restart a celebration
  }, [followPointer]);
  const { definition, color } = avatar;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the look into the mounted renderer, which eases to the new pose
  useEffect(() => {
    lookRef.current = { definition, color, state, mood, lookAt };
    if (enteringRef.current) return;
    mountedRef.current?.update({ definition, color, state, mood, lookAt });
  }, [definition, color, state, mood, lookAt]);
  return (
    <span
      ref={hostRef}
      aria-hidden
      className="block shrink-0"
      style={{ width: props.size, height: props.size }}
    />
  );
}

/**
 * A Bot's avatar: a still pose for its state, or the animated avatar while `live`. With reduced
 * motion on, it always shows the still pose, which already carries the state.
 */
export function BotAvatar(props: {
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
}) {
  const avatar = botAvatarFor(props.threadId, props.choice);
  const state = botAvatarShownState(props.state, props.size);
  const drawn =
    props.live === true ? (
      <LiveOrStillAvatar
        avatar={avatar}
        state={state}
        mood={props.mood ?? "neutral"}
        size={props.size}
        followPointer={props.followPointer === true}
        lookAt={props.lookAt ?? null}
      />
    ) : (
      <StillAvatar avatar={avatar} state={state} mood={props.mood} size={props.size} />
    );
  // Always wrapped, so a live avatar keeps running when the badge comes and goes.
  return (
    <span className="relative block shrink-0" style={{ width: props.size, height: props.size }}>
      {drawn}
      {botAvatarThinkingBadge(props.state, props.size) ? <ThinkingBadge size={props.size} /> : null}
    </span>
  );
}

/** Three still dots on a pill at a small avatar's corner, saying it is thinking. */
function ThinkingBadge(props: { size: number }) {
  const dot = Math.max(2, Math.round(props.size * 0.08));
  return (
    <span
      aria-hidden
      className="absolute -bottom-0.5 -right-1 flex items-center justify-center rounded-full bg-background shadow-xs ring-1 ring-border"
      style={{ gap: dot * 0.6, paddingInline: dot * 0.9, height: dot * 2.6 }}
    >
      {[0, 1, 2].map((index) => (
        <span
          key={index}
          className="block rounded-full bg-foreground/70"
          style={{ width: dot, height: dot }}
        />
      ))}
    </span>
  );
}

/** The animated avatar, or its still pose when reduced motion is on. */
function LiveOrStillAvatar(props: {
  avatar: BotAvatarDefinition;
  state: AvatarState;
  mood: AvatarMood;
  size: number;
  followPointer: boolean;
  lookAt: AvatarGaze;
}) {
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  if (reducedMotion) return <StillAvatar {...props} />;
  return <LiveAvatar {...props} />;
}

function StillAvatar(props: {
  avatar: BotAvatarDefinition;
  state: AvatarState;
  mood?: AvatarMood | undefined;
  size: number;
}) {
  const avatar = props.avatar;
  return (
    <img
      alt=""
      aria-hidden
      draggable={false}
      src={stillFrame(avatar, props.state, props.mood ?? "neutral")}
      className="block shrink-0"
      width={props.size}
      height={props.size}
    />
  );
}
