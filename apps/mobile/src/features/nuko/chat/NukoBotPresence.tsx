import { useIsFocused } from "@react-navigation/native";
import {
  type NukoBotPresence,
  type NukoBotStep,
  nukoBotPresenceActivity,
  nukoBotPresencePose,
} from "@t3tools/client-runtime/nuko/bot-transcript";
import { nukoOnComposerTyping } from "@t3tools/client-runtime/nuko/composer-typing";
import { botAvatarFor } from "@t3tools/client-runtime/state/bot-avatar";
import { useGT } from "gt-react-native";
import { type ReactNode, useEffect, useState } from "react";
import { Animated as NativeAnimated, Easing, View, useAnimatedValue } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { useAppActive, useReduceMotionEnabled } from "../../../lib/appState";
import { BotAvatar } from "../../bots/BotAvatar";
import type { BotIdentity } from "../../bots/useBotSenders";
import { useBotAvatarReaction } from "../../bots/useBotAvatarReaction";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { nukoAvatarPlateColor } from "../home/botHomeView";
import { ShimmeringWorkContent } from "../../threads/thread-work-log";
import { useNukoBotSteps } from "./NukoBotSteps";

const PLATE_SIZE = 28;
const AVATAR_SIZE = 20;
const DOT_SIZE = 5;
// Down and toward the composer, where the user is typing.
const COMPOSER_GAZE = { x: 0.35, y: 0.9 };
const GLANCE_MS = 1200;
// An idle Bot glances to one side now and then, as the web avatar looks around.
const IDLE_GLANCES = [
  { x: -0.7, y: -0.1 },
  { x: 0.7, y: 0.1 },
  { x: 0.2, y: -0.6 },
];
const IDLE_GLANCE_EVERY_MS = 9000;

/**
 * Where an idle avatar glances now, or null between glances. The eyes live in the SVG, which only
 * the JS thread can redraw, so glances are short and spaced out rather than continuous.
 */
function useIdleGlance(enabled: boolean): { readonly x: number; readonly y: number } | null {
  const [glance, setGlance] = useState<{ readonly x: number; readonly y: number } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- times the avatar's occasional glance while the row is on screen, and stops on cleanup
  useEffect(() => {
    if (!enabled) return;
    let index = 0;
    let end: ReturnType<typeof setTimeout> | undefined;
    const every = setInterval(() => {
      setGlance(IDLE_GLANCES[index % IDLE_GLANCES.length]!);
      index += 1;
      end = setTimeout(() => setGlance(null), GLANCE_MS);
    }, IDLE_GLANCE_EVERY_MS);
    return () => {
      clearInterval(every);
      clearTimeout(end);
      setGlance(null);
    };
  }, [enabled]);
  return glance;
}

// Loops use React Native's Animated on the native driver, not Reanimated: continuous Reanimated
// frames can starve React's commits (docs/internals/16_performance-regressions.md).
function useLoop(make: () => NativeAnimated.CompositeAnimation, running: boolean) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs a native loop while the row is on screen and the app is active, and stops it on cleanup
  useEffect(() => {
    if (!running) return;
    const loop = NativeAnimated.loop(make());
    loop.start();
    return () => loop.stop();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the loop's values are stable for the mount
  }, [running]);
}

/** The thinking pose's three dots, hopping in turn as the web avatar's do. */
function ThinkingDots(props: { readonly color: string; readonly running: boolean }) {
  const first = useAnimatedValue(0, { useNativeDriver: true });
  const second = useAnimatedValue(0, { useNativeDriver: true });
  const third = useAnimatedValue(0, { useNativeDriver: true });
  const dots = [first, second, third];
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
  useLoop(
    () =>
      NativeAnimated.sequence([
        NativeAnimated.stagger(140, dots.map(hop)),
        NativeAnimated.delay(320),
      ]),
    props.running,
  );
  return (
    <View
      className="flex-row items-center justify-center"
      style={{ width: AVATAR_SIZE, height: AVATAR_SIZE, gap: DOT_SIZE / 2 }}
    >
      {dots.map((value, index) => (
        <NativeAnimated.View
          // oxlint-disable-next-line react/no-array-index-key -- three fixed dots
          key={index}
          style={{
            width: DOT_SIZE,
            height: DOT_SIZE,
            borderRadius: DOT_SIZE / 2,
            backgroundColor: props.color,
            transform: [
              { translateY: value.interpolate({ inputRange: [0, 1], outputRange: [0, -3] }) },
            ],
          }}
        />
      ))}
    </View>
  );
}

/** The working pose, bent over the work with a quick bob. */
function WorkingBob(props: { readonly children: ReactNode; readonly running: boolean }) {
  const bob = useAnimatedValue(0, { useNativeDriver: true });
  useLoop(
    () =>
      NativeAnimated.sequence([
        NativeAnimated.timing(bob, { toValue: 1, duration: 260, useNativeDriver: true }),
        NativeAnimated.timing(bob, { toValue: 0, duration: 260, useNativeDriver: true }),
        NativeAnimated.delay(180),
      ]),
    props.running,
  );
  return (
    <NativeAnimated.View
      style={{
        transform: [
          { translateY: bob.interpolate({ inputRange: [0, 1], outputRange: [0, -1.5] }) },
        ],
      }}
    >
      {props.children}
    </NativeAnimated.View>
  );
}

/**
 * While the user types to this Bot: a short squish per keystroke, and whether its eyes look at the
 * composer, which ends a moment after the last keystroke.
 */
function useComposerReaction(threadId: string, enabled: boolean) {
  const squish = useAnimatedValue(0, { useNativeDriver: true });
  // Kept per thread, so a list row reused for another Bot does not inherit the glance.
  const [watching, setWatching] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows keystrokes in the composer, outside this row, and ends the glance on a timer
  useEffect(() => {
    if (!enabled) return;
    let running: NativeAnimated.CompositeAnimation | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = nukoOnComposerTyping((typingTo) => {
      if (typingTo !== threadId) return;
      setWatching(threadId);
      clearTimeout(timer);
      timer = setTimeout(() => setWatching(null), GLANCE_MS);
      running?.stop();
      running = NativeAnimated.sequence([
        NativeAnimated.timing(squish, { toValue: 1, duration: 90, useNativeDriver: true }),
        NativeAnimated.spring(squish, { toValue: 0, friction: 4, useNativeDriver: true }),
      ]);
      running.start();
    });
    return () => {
      stop();
      running?.stop();
      squish.setValue(0);
      clearTimeout(timer);
      setWatching(null);
    };
  }, [enabled, squish, threadId]);
  const watchingComposer = enabled && watching === threadId;
  return {
    watchingComposer,
    transform: [
      { scaleX: squish.interpolate({ inputRange: [0, 1], outputRange: [1, 1.1] }) },
      { scaleY: squish.interpolate({ inputRange: [0, 1], outputRange: [1, 0.88] }) },
    ],
  };
}

/**
 * The Bot's avatar under its latest message, with one line on what it is doing: thinking, typing
 * its reply, or the action it is working on. When a turn ends it celebrates once and settles.
 * Under Reduce Motion it holds the still pose and the line does not shimmer.
 */
export function NukoBotPresenceRow(props: {
  readonly bot: BotIdentity;
  readonly presence: NukoBotPresence;
  readonly steps?: ReadonlyArray<NukoBotStep>;
}) {
  const gt = useGT();
  const { presence, bot } = props;
  const reducedMotion = useReduceMotionEnabled();
  const appIsActive = useAppActive();
  const screenIsFocused = useIsFocused();
  const moving = !reducedMotion && appIsActive && screenIsFocused;
  const reaction = useBotAvatarReaction(bot.threadId, nukoBotPresenceActivity(presence));
  const pose = reaction.pose === "done" ? "done" : nukoBotPresencePose(presence);
  const { watchingComposer, transform } = useComposerReaction(bot.threadId, moving);
  const idleGlance = useIdleGlance(moving && presence.kind === "idle" && !reaction.reacting);
  const gaze = watchingComposer ? COMPOSER_GAZE : idleGlance;
  const steps = useNukoBotSteps(props.steps);
  const color = botAvatarFor(bot.threadId, bot.avatar).color;
  const { themeAppearance } = useAppearancePreferences();

  const still = (
    <BotAvatar threadId={bot.threadId} choice={bot.avatar} state={pose} size={AVATAR_SIZE} />
  );
  // Live frames are drawn on the JS thread, so they play only for a reaction or a glance.
  const avatar =
    reaction.reacting || (gaze !== null && pose !== "thinking") ? (
      <BotAvatar
        threadId={bot.threadId}
        choice={bot.avatar}
        state={pose}
        size={AVATAR_SIZE}
        live
        gaze={gaze}
      />
    ) : pose === "thinking" && !reducedMotion ? (
      <ThinkingDots color={color} running={moving} />
    ) : pose === "working" ? (
      <WorkingBob running={moving}>{still}</WorkingBob>
    ) : (
      still
    );

  const status =
    presence.kind === "thinking"
      ? gt("Thinking it through", { $context: "a Bot is working out its answer" })
      : presence.kind === "working"
        ? presence.action
        : null;
  return (
    <View className="mb-2">
      <View className="min-h-8 flex-row items-center gap-2 px-1">
        <NativeAnimated.View
          className="items-center justify-center rounded-full"
          style={[
            // A round plate, as in the roster, so a white or black Bot stays visible.
            {
              width: PLATE_SIZE,
              height: PLATE_SIZE,
              backgroundColor: nukoAvatarPlateColor(color, themeAppearance),
              transform,
            },
            presence.kind === "typing" ? { opacity: 0.5 } : null,
          ]}
        >
          {avatar}
        </NativeAnimated.View>
        {status !== null ? (
          <ShimmeringWorkContent
            className="flex-initial"
            textClassName="text-sm"
            icon="brain"
            iconSubtleColor="transparent"
            label={status}
            showIcon={false}
          />
        ) : presence.kind === "typing" ? (
          <Text numberOfLines={1} className="shrink text-sm text-foreground-muted opacity-70">
            {gt("Typing…", { $context: "a Bot is writing its reply" })}
          </Text>
        ) : null}
        {steps.toggle}
      </View>
      {steps.list}
    </View>
  );
}
