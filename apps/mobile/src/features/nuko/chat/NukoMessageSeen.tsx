import { RegistryContext } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { createNukoMessageSeenReporter } from "@t3tools/client-runtime/nuko/bot-chat";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import Constants from "expo-constants";
import { use, useCallback, useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";

import { useAppActive } from "../../../lib/appState";
import { botChatEnvironment } from "../botChat/botChatState";

const report = createNukoMessageSeenReporter({
  command: botChatEnvironment.recordSeen,
  client: Platform.OS === "android" ? "android" : "ios",
  appVersion: Constants.expoConfig?.version ?? "0.0.0",
});

interface ViewAmount {
  readonly sizeVisible: number;
  readonly size: number;
  readonly scrollSize: number;
}

const onScreenOf = (amount: ViewAmount) =>
  amount.sizeVisible > 0 && amount.sizeVisible >= Math.min(amount.size, amount.scrollSize) / 2;

// LegendList keeps one viewability callback per row, which the feed's row already holds, so it
// relays each amount here by row id. The last amount stays for a watcher that mounts later.
const lastOnScreen = new Map<string, boolean>();
const listeners = new Map<string, () => void>();
const MAX_REMEMBERED_ROWS = 200;

export function nukoRowViewAmount(rowId: string, amount: ViewAmount): void {
  lastOnScreen.delete(rowId);
  lastOnScreen.set(rowId, onScreenOf(amount));
  if (lastOnScreen.size > MAX_REMEMBERED_ROWS) {
    lastOnScreen.delete(lastOnScreen.keys().next().value!);
  }
  listeners.get(rowId)?.();
}

function useRowOnScreen(rowId: string): boolean {
  return useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        listeners.set(rowId, onChange);
        return () => {
          if (listeners.get(rowId) === onChange) listeners.delete(rowId);
        };
      },
      [rowId],
    ),
    () => lastOnScreen.get(rowId) ?? false,
  );
}

/**
 * Inside a feed row of a `send_to_user` message: tells the server once when at least half the
 * bubble (or half the screen, for a taller one) shows while the app is active and this chat is
 * the focused screen.
 */
export function NukoSentMessageSeen(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}) {
  const registry = use(RegistryContext);
  const focused = useIsFocused();
  const active = useAppActive();
  const { environmentId, threadId, itemId } = props;
  const onScreen = useRowOnScreen(itemId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server, an outside system, once the bubble is in view
  useEffect(() => {
    if (onScreen && focused && active) report(registry, { environmentId, threadId, itemId });
  }, [onScreen, focused, active, registry, environmentId, threadId, itemId]);
  return null;
}
