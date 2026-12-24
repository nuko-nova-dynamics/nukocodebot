import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import {
  type NukoBotPresence,
  type NukoBotStep,
  nukoBotPresenceActivity,
  nukoBotPresencePose,
  nukoPresenceWaitingOnBots,
} from "@t3tools/client-runtime/nuko/bot-transcript";
import { nukoOnComposerTyping } from "@t3tools/client-runtime/nuko/composer-typing";
import { botAvatarFor } from "@t3tools/client-runtime/state/bot-avatar";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import {
  Animated as NativeAnimated,
  Easing,
  Pressable,
  View,
  useAnimatedValue,
} from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { useAppActive, useReduceMotionEnabled } from "../../../lib/appState";
import { BotAvatar } from "../../bots/BotAvatar";
import type { BotIdentity } from "../../bots/useBotSenders";
import { useBotAvatarReaction } from "../../bots/useBotAvatarReaction";
import { useBotFidget, useBotPressGreet } from "../../bots/useBotFidget";
import { ShimmeringWorkContent } from "../../threads/thread-work-log";
import { waitingOnBotsAtom } from "../botChat/botChatState";
import { NUKO_STATUS_SYMBOL, useNukoBotSteps } from "./NukoBotSteps";

const PLATE_SIZE = 28;
const AVATAR_SIZE = 24;
const DOT_SIZE = 5;
// Down and toward the composer, where the user is typing.
const COMPOSER_GAZE = { x: 0.35, y: 0.9 };
const GLANCE_MS = 1200;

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
  const { bot } = props;
  const presence = nukoPresenceWaitingOnBots(
    props.presence,
    useAtomValue(waitingOnBotsAtom(bot.threadId)),
    useMessages(),
  );
  const reducedMotion = useReduceMotionEnabled();
  const appIsActive = useAppActive();
  const screenIsFocused = useIsFocused();
  const moving = !reducedMotion && appIsActive && screenIsFocused;
  const reaction = useBotAvatarReaction(bot.threadId, nukoBotPresenceActivity(presence));
  const pose = reaction.pose === "done" ? "done" : nukoBotPresencePose(presence);
  const { watchingComposer, transform } = useComposerReaction(bot.threadId, moving);
  // At rest it plays one of its small idle acts now and then; busy, it runs its working/waiting loop.
  const fidgeting = useBotFidget(
    moving && presence.kind === "idle" && !reaction.reacting,
    12000,
    10000,
  );
  const { greeting, greet } = useBotPressGreet();
  const steps = useNukoBotSteps(props.steps);
  const color = botAvatarFor(bot.threadId, bot.avatar).color;

  const live =
    moving && (reaction.reacting || pose === "working" || pose === "waiting" || watchingComposer);
  const avatar =
    pose === "thinking" && !reducedMotion ? (
      <ThinkingDots color={color} running={moving} />
    ) : (
      <BotAvatar
        threadId={bot.threadId}
        choice={bot.avatar}
        state={pose}
        size={AVATAR_SIZE}
        live={live}
        gaze={watchingComposer ? COMPOSER_GAZE : null}
        act={greeting ? "greet" : fidgeting ? "idle" : null}
      />
    );

  const status =
    presence.kind === "thinking"
      ? gt({ context: "a Bot is working out its answer" })`Thinking it through`
      : presence.kind === "working"
        ? presence.action
        : null;
  const statusIcon = presence.kind === "working" ? presence.icon : undefined;
  return (
    <View className="mb-2">
      <View className="min-h-8 flex-row items-center gap-2 px-1">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={bot.name}
          hitSlop={8}
          onPress={greet}
        >
          <NativeAnimated.View
            className="items-center justify-center"
            style={[
              {
                width: PLATE_SIZE,
                height: PLATE_SIZE,
                transform,
              },
              presence.kind === "typing" ? { opacity: 0.5 } : null,
            ]}
          >
            {avatar}
            {presence.kind === "waiting" ? (
              <View className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full border-2 border-screen bg-warning-foreground" />
            ) : null}
          </NativeAnimated.View>
        </Pressable>
        {status !== null ? (
          <View className="min-w-0 shrink flex-row items-center gap-1.5">
            {statusIcon === undefined ? null : (
              <SymbolView
                name={NUKO_STATUS_SYMBOL[statusIcon]}
                size={13}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
              />
            )}
            <ShimmeringWorkContent
              className="flex-initial"
              textClassName="text-sm"
              icon="brain"
              iconSubtleColor="transparent"
              label={status}
              showIcon={false}
            />
          </View>
        ) : presence.kind === "waiting-on-bots" ? (
          <View className="min-w-0 shrink flex-row items-center gap-1.5">
            <SymbolView
              name={NUKO_STATUS_SYMBOL.message}
              size={13}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
            <Text numberOfLines={1} className="shrink text-sm text-foreground-muted">
              {presence.action}
            </Text>
          </View>
        ) : presence.kind === "waiting" ? (
          <View className="min-w-0 shrink flex-row items-center gap-1.5">
            <SymbolView
              name={NUKO_STATUS_SYMBOL.waiting}
              size={13}
              tintColorClassName="accent-warning-foreground"
              type="monochrome"
            />
            <Text numberOfLines={1} className="shrink text-sm text-foreground-muted">
              {gt({
                context: "a Bot is waiting for the user's answer or approval",
              })`Waiting for you`}
            </Text>
          </View>
        ) : presence.kind === "typing" ? (
          <Text numberOfLines={1} className="shrink text-sm text-foreground-muted opacity-70">
            {gt({ context: "a Bot is writing its reply" })`Typing…`}
          </Text>
        ) : null}
        {steps.toggle}
      </View>
      {steps.list}
    </View>
  );
}
