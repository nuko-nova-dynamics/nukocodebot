import { nukoOnComposerTyping } from "@t3tools/client-runtime/nuko/composer-typing";
import { NUKO_SPRINGS, type NukoSpringName } from "@t3tools/shared/nuko/motionTokens";
import { onNukoSendFailed } from "@t3tools/shared/nuko/sendFailures";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Animated as NativeAnimated, Easing, useAnimatedValue, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import { useBotScreenActive } from "./useBotFidget";

/** A typing burst that starts after this long a pause perks the avatar up again. */
const TYPING_PAUSE_MS = 4000;
/** An idle Bot left alone this long dozes off. */
export const BOT_DOZE_AFTER_MS = 30_000;
/** How long the avatar takes to hop up before its spring brings it back. */
const PERK_UP_MS = 90;
/** How long it takes to swing aside before its spring shakes it back. */
const SHAKE_OUT_MS = 40;
/** How long it takes to nod off, then each slow breath while it sleeps. */
const DOZE_SETTLE_MS = 900;
const DOZE_BREATH_MS = 3600;

// The same curves as web's botMotion.css, built on first use rather than at import.
const CURVES = {
  perk: [0.3, 0, 0.5, 1],
  easeOut: [0, 0, 0.58, 1],
  easeInOut: [0.42, 0, 0.58, 1],
  drawer: [0.32, 0.72, 0, 1],
} as const;
const curve = (name: keyof typeof CURVES) => {
  const [x1, y1, x2, y2] = CURVES[name];
  return Easing.bezier(x1, y1, x2, y2);
};

function springBack(value: NativeAnimated.Value, name: NukoSpringName) {
  const { stiffness, damping } = NUKO_SPRINGS[name].spring;
  return NativeAnimated.spring(value, {
    toValue: 0,
    stiffness,
    damping,
    mass: 1,
    useNativeDriver: true,
  });
}

/**
 * Brief moves on a Bot's avatar in its chat's bar, as on web: it perks up when the user starts
 * typing to it, shakes when a message to it fails to send, and dozes off with a drifting "z" once
 * it has been idle (not working, nothing waiting on the user) and left alone for a while. Typing,
 * tapping it (`poked`) or the Bot getting busy wakes it. Off under Reduce Motion.
 */
export function BotAvatarFeedback(props: {
  readonly threadId: string;
  /** Not working and nothing waiting on the user. */
  readonly idle: boolean;
  /** The avatar's size, which the moves scale with. */
  readonly size: number;
  /** True for a moment when the user taps the avatar, which wakes it. */
  readonly poked?: boolean;
  readonly children: ReactNode;
}) {
  const { threadId, idle, size } = props;
  const poked = props.poked === true;
  const reducedMotion = useReduceMotionEnabled();
  const appActive = useAppActive();
  const screenActive = useBotScreenActive();
  const [dozing, setDozing] = useState(false);
  const dozingRef = useRef(false);
  const wakeRef = useRef<(() => void) | null>(null);
  /** Stops the doze's loops; set while they run. */
  const stopSleepRef = useRef<(() => void) | null>(null);
  const perk = useAnimatedValue(0, { useNativeDriver: true });
  const shake = useAnimatedValue(0, { useNativeDriver: true });
  const doze = useAnimatedValue(0, { useNativeDriver: true });
  const breath = useAnimatedValue(0, { useNativeDriver: true });
  const drift = useAnimatedValue(0, { useNativeDriver: true });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for typing and failed sends and runs the doze timer; a keystroke moves the avatar on the native driver without a render
  useEffect(() => {
    const setDozed = (next: boolean) => {
      dozingRef.current = next;
      setDozing(next);
    };
    // A move the last run stopped mid-way returns to rest here, not in its cleanup: on unmount
    // the views detach first, and a reset then would make new native nodes for nothing.
    perk.setValue(0);
    shake.setValue(0);
    if (reducedMotion) {
      setDozed(false);
      doze.setValue(0);
      breath.setValue(0);
      return;
    }
    let dozeTimer: ReturnType<typeof setTimeout> | undefined;
    let moving: NativeAnimated.CompositeAnimation | null = null;
    // One move at a time: a new one stops the last and starts from rest.
    const play = (
      out: NativeAnimated.CompositeAnimation,
      back: NativeAnimated.CompositeAnimation,
    ) => {
      moving?.stop();
      perk.setValue(0);
      shake.setValue(0);
      moving = NativeAnimated.sequence([out, back]);
      moving.start();
    };
    // Back to awake, springing out of the doze pose if it was in one, and dozing again later.
    const wake = () => {
      clearTimeout(dozeTimer);
      if (dozingRef.current) {
        setDozed(false);
        // Stop the loops first: stopping them after the spring starts would stop it mid-pose.
        stopSleepRef.current?.();
        stopSleepRef.current = null;
        NativeAnimated.parallel([springBack(doze, "gentle"), springBack(breath, "gentle")]).start();
      }
      if (idle) dozeTimer = setTimeout(() => setDozed(true), BOT_DOZE_AFTER_MS);
    };
    wake();
    wakeRef.current = wake;

    let lastInputAt = Number.NEGATIVE_INFINITY;
    const offTyping = nukoOnComposerTyping((typingTo) => {
      if (typingTo !== threadId) return;
      const now = performance.now();
      const startsBurst = now - lastInputAt > TYPING_PAUSE_MS;
      lastInputAt = now;
      wake();
      if (!startsBurst) return;
      play(
        NativeAnimated.timing(perk, {
          toValue: 1,
          duration: PERK_UP_MS,
          easing: curve("perk"),
          useNativeDriver: true,
        }),
        springBack(perk, "bouncy"),
      );
    });
    const offSendFailed = onNukoSendFailed((failedThreadId) => {
      if (failedThreadId !== threadId) return;
      wake();
      play(
        NativeAnimated.timing(shake, {
          toValue: 1,
          duration: SHAKE_OUT_MS,
          easing: curve("easeOut"),
          useNativeDriver: true,
        }),
        springBack(shake, "wobbly"),
      );
    });
    return () => {
      wakeRef.current = null;
      clearTimeout(dozeTimer);
      moving?.stop();
      offTyping();
      offSendFailed();
      // A dozing avatar stays put; the next run's wake() springs it out of the pose.
    };
  }, [threadId, idle, reducedMotion, perk, shake, doze, breath]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a tap on the avatar wakes it, as hovering does on web
  useEffect(() => {
    if (poked) wakeRef.current?.();
  }, [poked]);

  // Nodding off and breathing run on the native driver while the bar is on screen.
  const animating = dozing && appActive && screenActive;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the doze's native loops while it sleeps on screen, and stops them on cleanup
  useEffect(() => {
    if (!animating) return;
    const breathe = (toValue: number) =>
      NativeAnimated.timing(breath, {
        toValue,
        duration: DOZE_BREATH_MS / 2,
        easing: curve("easeInOut"),
        useNativeDriver: true,
      });
    const sleep = NativeAnimated.sequence([
      NativeAnimated.timing(doze, {
        toValue: 1,
        duration: DOZE_SETTLE_MS,
        easing: curve("drawer"),
        useNativeDriver: true,
      }),
      NativeAnimated.loop(NativeAnimated.sequence([breathe(1), breathe(0)])),
    ]);
    drift.setValue(0);
    const z = NativeAnimated.sequence([
      NativeAnimated.delay(DOZE_SETTLE_MS),
      NativeAnimated.loop(
        NativeAnimated.timing(drift, {
          toValue: 1,
          duration: DOZE_BREATH_MS,
          easing: curve("easeOut"),
          useNativeDriver: true,
        }),
      ),
    ]);
    const stop = () => {
      sleep.stop();
      z.stop();
    };
    stopSleepRef.current = stop;
    sleep.start();
    z.start();
    return () => {
      // wake() already stopped them when it sprang the avatar out of the pose.
      if (stopSleepRef.current !== stop) return;
      stopSleepRef.current = null;
      stop();
    };
  }, [animating, doze, breath, drift]);

  const zSize = Math.max(9, Math.round(size * 0.5));
  // The "z" drifts over the avatar's top-right corner and ends at its right edge, so it never
  // reaches the name beside it, and stays inside the title pill, which clips what leaves it.
  const zDriftX = 0.4 * 0.6 * zSize;
  const zInset = Math.max(0, zDriftX - 0.04 * size);
  return (
    <NativeAnimated.View
      style={{
        transform: [
          { translateX: shake.interpolate({ inputRange: [0, 1], outputRange: [0, -0.18 * size] }) },
          { translateY: perk.interpolate({ inputRange: [0, 1], outputRange: [0, -0.18 * size] }) },
          { scale: perk.interpolate({ inputRange: [0, 1], outputRange: [1, 1.14] }) },
        ],
      }}
    >
      <NativeAnimated.View
        style={{
          opacity: NativeAnimated.multiply(
            doze.interpolate({ inputRange: [0, 1], outputRange: [1, 0.75] }),
            breath.interpolate({ inputRange: [0, 1], outputRange: [1, 0.7 / 0.75] }),
          ),
          transform: [
            { translateY: doze.interpolate({ inputRange: [0, 1], outputRange: [0, 0.06 * size] }) },
            { rotate: doze.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "-8deg"] }) },
            { scale: doze.interpolate({ inputRange: [0, 1], outputRange: [1, 0.94] }) },
            {
              translateY: breath.interpolate({ inputRange: [0, 1], outputRange: [0, 0.02 * size] }),
            },
            { scaleX: breath.interpolate({ inputRange: [0, 1], outputRange: [1, 0.96 / 0.94] }) },
            { scaleY: breath.interpolate({ inputRange: [0, 1], outputRange: [1, 0.92 / 0.94] }) },
          ],
        }}
      >
        {props.children}
      </NativeAnimated.View>
      {dozing ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{ position: "absolute", top: 0, right: zInset }}
        >
          <NativeAnimated.View
            testID="bot-doze-z"
            style={{
              opacity: drift.interpolate({ inputRange: [0, 0.3, 1], outputRange: [0, 1, 0] }),
              transform: [
                {
                  translateX: drift.interpolate({
                    inputRange: [0, 1],
                    // Web moves it by 40% of its own width; a "z" is about 0.6 em wide.
                    outputRange: [0, zDriftX],
                  }),
                },
                {
                  translateY: drift.interpolate({
                    inputRange: [0, 1],
                    outputRange: [0, -0.25 * zSize],
                  }),
                },
                { scale: drift.interpolate({ inputRange: [0, 1], outputRange: [0.8, 1] }) },
              ],
            }}
          >
            {/* On its own chip of the screen's color, so it reads over the avatar in either theme. */}
            <View className="rounded-full bg-screen px-0.5">
              <Text
                allowFontScaling={false}
                className="font-t3-bold text-header-foreground"
                style={{ fontSize: zSize, lineHeight: zSize }}
              >
                z
              </Text>
            </View>
          </NativeAnimated.View>
        </View>
      ) : null}
    </NativeAnimated.View>
  );
}
