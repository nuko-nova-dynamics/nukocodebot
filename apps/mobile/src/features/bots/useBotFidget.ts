import { NavigationContext } from "@react-navigation/native";
import { use, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { usePaneRole } from "../../components/ui/Pane";
import {
  isAppActive,
  readReduceMotionEnabled,
  useAppActive,
  useReduceMotionEnabled,
} from "../../lib/appState";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { takeBotActSlot } from "./botActTrack";

const PULSE_MS = 300;
const jitter = (maxMs: number) => Math.random() * maxMs;

/**
 * Whether this component's screen is currently visible to the user (works inside React Navigation
 * screens, iPad sidebars whose route sits beneath the detail screen, retained workspace tabs, and
 * standalone/test mounts outside a navigator).
 */
export function useBotScreenActive(): boolean {
  const navigation = use(NavigationContext);
  const inSidebar = usePaneRole() === "sidebar";
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (navigation === undefined) return () => {};
      const unsubFocus = navigation.addListener("focus", onStoreChange);
      const unsubBlur = navigation.addListener("blur", onStoreChange);
      return () => {
        unsubFocus();
        unsubBlur();
      };
    },
    [navigation],
  );
  const navFocused = useSyncExternalStore(subscribe, () => navigation?.isFocused() ?? true);
  return (navFocused || inSidebar) && tabActive;
}

/**
 * True for a moment now and then: the cue for an avatar to play one of its idle acts (BotAvatar's
 * `act="idle"`). The first wait is random, so Bots on one screen rarely move together, and no more
 * than two act at once. Nothing fires while backgrounded, off-screen, under Reduce Motion, or
 * while `enabled` is false.
 */
export function useBotFidget(enabled: boolean, everyMs = 9000, spreadMs = 8000): boolean {
  const appActive = useAppActive();
  const reducedMotion = useReduceMotionEnabled();
  const screenActive = useBotScreenActive();
  const active = enabled && appActive && screenActive && !reducedMotion;
  const [fidgeting, setFidgeting] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer chain cues an idle act every few seconds, and stops on cleanup
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout>;
    const rest = () => {
      timer = setTimeout(wake, everyMs + jitter(spreadMs));
    };
    const wake = () => {
      if (!isAppActive() || readReduceMotionEnabled() || !takeBotActSlot()) {
        rest();
        return;
      }
      setFidgeting(true);
      timer = setTimeout(() => {
        setFidgeting(false);
        rest();
      }, PULSE_MS);
    };
    timer = setTimeout(wake, jitter(everyMs + spreadMs));
    return () => {
      clearTimeout(timer);
      setFidgeting(false);
    };
  }, [active, everyMs, spreadMs]);
  return active && fidgeting;
}

/**
 * Pulses `greeting` true for a moment whenever `greet()` is called (such as on press), so
 * `BotAvatar`'s `act="greet"` can fire repeatedly across separate taps.
 */
export function useBotPressGreet(): { readonly greeting: boolean; readonly greet: () => void } {
  const [greeting, setGreeting] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const greet = useCallback(() => {
    clearTimeout(timerRef.current);
    setGreeting(true);
    timerRef.current = setTimeout(() => {
      setGreeting(false);
      timerRef.current = undefined;
    }, PULSE_MS);
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears any pending greet pulse timer on unmount
  useEffect(() => () => clearTimeout(timerRef.current), []);
  return { greeting, greet };
}
