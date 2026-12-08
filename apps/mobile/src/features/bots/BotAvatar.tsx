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
import { memo, useEffect, useState } from "react";
import { View } from "react-native";
import { SvgXml } from "react-native-svg";

import { useReduceMotionEnabled } from "../../lib/appState";

// Each frame is a fresh SVG (a `done` frame is about 34 KB) built and parsed on the JS thread, so
// a live moment draws at a modest rate; it lasts only a few seconds.
const FRAME_MS = 1000 / 24;

/**
 * Draws the avatar's motion frame by frame while it is mounted. Only mounted for a Bot's brief
 * reaction to a state change, so nothing repaints once it settles.
 */
function LiveAvatarSvg(props: {
  readonly avatar: BotAvatarLook;
  readonly state: AvatarState;
  readonly mood: AvatarMood;
  readonly size: number;
  readonly gaze: { readonly x: number; readonly y: number } | null;
}) {
  const { state, mood, gaze } = props;
  const { definition, color } = props.avatar;
  const [xml, setXml] = useState(() => botAvatarStillSvg(props.avatar, state, mood));
  // One animator and clock for the mount, so a change of state while live eases into the next.
  const [animator] = useState(() => {
    const created = createBotAvatarAnimator();
    // A fresh animator treats its first state as long under way, which would skip most of
    // `done`'s celebration; that state enters from idle instead.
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the avatar's frames from the display's clock while it reacts, and stops on unmount
  useEffect(() => {
    let lastDrawnAt = -Infinity;
    let frame = 0;
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      if (now - lastDrawnAt < FRAME_MS) return;
      lastDrawnAt = now;
      // The same pose the frame draws (Nuko's own "needs you" for waiting), so blends line up.
      const step = animator.step({
        now,
        state: botAvatarEngineState(state),
        mood,
        target: gaze,
        reducedMotion: false,
      });
      setXml(
        botAvatarFrameSvg(
          { definition, color },
          {
            state,
            mood,
            time: (now - startedAt) / 1000,
            stateAge: step.stateAge,
            motionBlend: step.motionBlend,
            gaze: step.gaze,
          },
        ),
      );
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [animator, startedAt, definition, color, state, mood, gaze]);
  return <SvgXml xml={xml} width={props.size} height={props.size} />;
}

/**
 * A Bot's avatar: a still pose for its state, drawn from the same SVG the web shows, or its
 * motion while `live`. With Reduce Motion on, it always shows the still pose, which already
 * carries the state.
 */
export const BotAvatar = memo(function BotAvatar(props: {
  readonly threadId: string;
  /** The avatar the Bot chose; absent picks one from its thread id. */
  readonly choice?: BotAvatarChoice | null | undefined;
  readonly state: AvatarState;
  readonly mood?: AvatarMood;
  readonly size: number;
  /** Plays the state's motion, for a Bot's short reaction to a change. */
  readonly live?: boolean;
  /** Where a live avatar looks, each axis -1 to 1. Keep it stable between renders. */
  readonly gaze?: { readonly x: number; readonly y: number } | null;
}) {
  const reducedMotion = useReduceMotionEnabled();
  const avatar = botAvatarFor(props.threadId, props.choice);
  const mood = props.mood ?? "neutral";
  const state = botAvatarShownState(props.state, props.size);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: props.size, height: props.size }}
    >
      {props.live === true && !reducedMotion ? (
        <LiveAvatarSvg
          avatar={avatar}
          state={state}
          mood={mood}
          size={props.size}
          gaze={props.gaze ?? null}
        />
      ) : (
        <SvgXml
          xml={botAvatarStillSvg(avatar, state, mood)}
          width={props.size}
          height={props.size}
        />
      )}
      {botAvatarThinkingBadge(props.state, props.size) ? <ThinkingBadge size={props.size} /> : null}
    </View>
  );
});

/** Three still dots on a pill at a small avatar's corner, saying it is thinking. */
function ThinkingBadge(props: { readonly size: number }) {
  const dot = Math.max(2, Math.round(props.size * 0.08));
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
      {[0, 1, 2].map((index) => (
        <View
          key={index}
          className="rounded-full bg-foreground-muted"
          style={{ width: dot, height: dot }}
        />
      ))}
    </View>
  );
}
