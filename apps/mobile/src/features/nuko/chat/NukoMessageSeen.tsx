import { RegistryContext } from "@effect/atom-react";
import { useViewabilityAmount } from "@legendapp/list/react-native";
import { useIsFocused } from "@react-navigation/native";
import { createNukoMessageSeenReporter } from "@t3tools/client-runtime/nuko/bot-chat";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import Constants from "expo-constants";
import { use, useCallback, useEffect, useState } from "react";
import { Platform } from "react-native";

import { useAppActive } from "../../../lib/appState";
import { botChatEnvironment } from "../botChat/botChatState";

const report = createNukoMessageSeenReporter({
  command: botChatEnvironment.recordSeen,
  client: Platform.OS === "android" ? "android" : "ios",
  appVersion: Constants.expoConfig?.version ?? "0.0.0",
});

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
  const [onScreen, setOnScreen] = useState(false);
  useViewabilityAmount(
    useCallback(
      (token: { sizeVisible: number; size: number; scrollSize: number }) =>
        setOnScreen(
          token.sizeVisible > 0 && token.sizeVisible >= Math.min(token.size, token.scrollSize) / 2,
        ),
      [],
    ),
  );
  const { environmentId, threadId, itemId } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server, an outside system, once the bubble is in view
  useEffect(() => {
    if (onScreen && focused && active) report(registry, { environmentId, threadId, itemId });
  }, [onScreen, focused, active, registry, environmentId, threadId, itemId]);
  return null;
}
