import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import { HOME_TAP_GUARD_MS } from "@t3tools/client-runtime/nuko/home-focus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Haptics from "expo-haptics";
import { type ReactNode, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  Easing,
  interpolate,
  LinearTransition,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withDelay,
  withSpring,
  withTiming,
} from "react-native-reanimated";

import { RelativeTime } from "../../../components/RelativeTime";
import { AppText as Text } from "../../../components/ui/AppText";
import { useDecisionStatement } from "./useDecisionStatement";

type Item = DeskItem<EnvironmentThreadShell>;

const HOLD_MS = 420;
const EDGE = 28;
export const DECK_SETTLE = LinearTransition.duration(300)
  .easing(Easing.bezier(0.22, 1, 0.36, 1))
  .reduceMotion(ReduceMotion.System);
const DEPART = {
  duration: 300,
  easing: Easing.bezier(0.5, 0, 0.2, 1),
  reduceMotion: ReduceMotion.System,
};
const RETURN = { damping: 26, stiffness: 260, reduceMotion: ReduceMotion.System };

const SURFACE_STYLE = {
  boxShadow: "0 20px 40px -16px rgba(0, 0, 0, 0.36)",
  borderCurve: "continuous",
} as const;
const SHEEN_STYLE = {
  experimental_backgroundImage:
    "linear-gradient(180deg, rgba(255, 255, 255, 0.10) 0%, rgba(255, 255, 255, 0) 34%)",
  borderCurve: "continuous",
} as const;

export function DeckCardHeader(props: { readonly item: Item }) {
  const { item } = props;
  const work = item.worker?.title ?? item.work?.title ?? item.routine?.title;
  return (
    <View className="flex-row items-start gap-3 px-1">
      <View className="min-w-0 flex-1">
        <Text className="font-t3-bold text-base text-foreground" numberOfLines={2}>
          {item.bot.title}
        </Text>
        {work === undefined ? null : (
          <Text className="text-sm text-foreground-secondary" numberOfLines={2}>
            {work}
          </Text>
        )}
      </View>
      <Text className="shrink-0 pt-0.5 text-sm text-foreground-muted">
        <RelativeTime timestamp={item.since} />
      </Text>
    </View>
  );
}

function CardBehind(props: { readonly item: Item }) {
  const statement = useDecisionStatement(props.item);
  return (
    <View className="gap-3 px-4 pt-4">
      <DeckCardHeader item={props.item} />
      <Text className="px-1 font-t3-bold text-xl text-foreground" numberOfLines={4}>
        {statement}
      </Text>
    </View>
  );
}

export function DeckBase(props: { readonly behind: number }) {
  return (
    <>
      {props.behind > 1 ? (
        <Animated.View
          layout={DECK_SETTLE}
          className="absolute -bottom-[14px] h-[14px] rounded-b-[14px] border-x border-b border-border bg-card opacity-50"
          style={{ left: EDGE + 18, right: EDGE + 18 }}
        />
      ) : null}
      {props.behind > 0 ? (
        <Animated.View
          layout={DECK_SETTLE}
          className="absolute -bottom-[7px] h-[7px] rounded-b-[14px] border-x border-b border-border bg-card"
          style={{ left: EDGE, right: EDGE }}
        />
      ) : null}
      <Animated.View
        layout={DECK_SETTLE}
        className="absolute inset-0 rounded-[28px] border border-border bg-card"
        style={SURFACE_STYLE}
      />
    </>
  );
}

export function DeckCard(props: {
  readonly decision: string;
  readonly behind: Item | null;
  readonly leaving: "answered" | "aside" | null;
  readonly onSwiped: () => void;
  readonly onGone: (decision: string) => void;
  readonly children: ReactNode;
}) {
  const { behind, decision, leaving, onGone, onSwiped } = props;
  const [shownAt] = useState(() => Date.now());
  const travel = useWindowDimensions().width + 48;
  const drag = useSharedValue(0);
  const armed = useSharedValue(false);
  const height = useSharedValue(0);
  const canSwipe = behind !== null && leaving === null;
  const threshold = travel * 0.26;
  const tick = () => void Haptics.selectionAsync();
  const exit = useDerivedValue(() =>
    leaving === null
      ? 0
      : withDelay(
          leaving === "answered" ? HOLD_MS : 0,
          withTiming(leaving === "answered" ? 1 : -1, DEPART, (finished) => {
            if (finished) runOnJS(onGone)(decision);
          }),
        ),
  );
  const x = useDerivedValue(() => drag.value + exit.value * travel);
  const pan = usePanGesture({
    enabled: canSwipe,
    activeOffsetX: [-14, 14],
    failOffsetY: [-12, 12],
    onUpdate: (event) => {
      const next = event.translationX;
      drag.set(next < 0 ? next : next * 0.18);
      const past = next < -threshold;
      if (past !== armed.value) {
        armed.set(past);
        runOnJS(tick)();
      }
    },
    onDeactivate: (event) => {
      const flicked = event.velocityX < -900 && event.translationX < -24;
      if (!event.canceled && (event.translationX < -threshold || flicked)) runOnJS(onSwiped)();
      else drag.set(withSpring(0, RETURN));
      armed.set(false);
    },
  });
  const frontStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: x.value },
      { rotate: `${interpolate(x.value, [-travel, 0, travel], [-5, 0, 5], "clamp")}deg` },
    ],
    ...(leaving === null || height.value === 0 ? {} : { height: height.value }),
  }));
  const backingStyle = useAnimatedStyle(() => ({
    opacity: interpolate(Math.abs(x.value), [0, 10], [0, 1], "clamp"),
  }));
  const behindStyle = useAnimatedStyle(() => {
    const near = interpolate(Math.abs(x.value), [0, travel * 0.7], [0, 1], "clamp");
    return {
      opacity: Math.abs(x.value) > 1 ? 1 : 0,
      transform: [{ scale: 0.965 + near * 0.035 }],
    };
  });
  return (
    <>
      {behind === null ? null : (
        <Animated.View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, behindStyle]}
          className="overflow-hidden rounded-[28px]"
        >
          <CardBehind item={behind} />
        </Animated.View>
      )}
      <GestureDetector gesture={pan}>
        <Animated.View
          collapsable={false}
          pointerEvents={leaving === null ? "auto" : "none"}
          onStartShouldSetResponderCapture={() => Date.now() - shownAt < HOME_TAP_GUARD_MS}
          onLayout={(event) => {
            if (leaving === null) height.set(event.nativeEvent.layout.height);
          }}
          style={frontStyle}
        >
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, SURFACE_STYLE, backingStyle]}
            className="rounded-[28px] border border-border bg-sheet-solid"
          />
          <View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, SHEEN_STYLE]}
            className="rounded-[28px]"
          />
          <View className="gap-3 px-4 pt-4 pb-2">{props.children}</View>
        </Animated.View>
      </GestureDetector>
    </>
  );
}
