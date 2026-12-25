import { RegistryContext } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { createNukoMessageSeenReporter } from "@t3tools/client-runtime/nuko/bot-chat";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import Constants from "expo-constants";
import { use, useEffect } from "react";
import { Platform } from "react-native";

import { useAppActive } from "../../../lib/appState";
import { botChatEnvironment } from "../botChat/botChatState";
import {
  nukoRowViewAmount as recordRowViewAmount,
  useNukoFeed as useSightingFeed,
  useNukoRowOnScreen,
  type ViewAmount,
} from "./nukoMessageSeen.logic";

const report = createNukoMessageSeenReporter({
  command: botChatEnvironment.recordSeen,
  client: Platform.OS === "android" ? "android" : "ios",
  appVersion: Constants.expoConfig?.version ?? "0.0.0",
});

// LegendList keeps one viewability callback per row, which the feed's row already holds, so it
// relays each amount here, by feed and row: a thread can show in two feeds at once. The last
// amount stays for a watcher that mounts later.
export function nukoRowViewAmount(feed: string, rowId: string, amount: ViewAmount): void {
  recordRowViewAmount(feed, rowId, amount);
}

// A feed lays its rows out hidden before it shows them; rows report sightings only once shown.
/** One mounted feed's id, which its rows' relay and sighting watcher share. */
export function useNukoFeed(shown: boolean): string {
  return useSightingFeed(shown);
}

/**
 * Inside a feed row of a `send_to_user` message: tells the server once when at least half the
 * bubble (or half the screen, for a taller one) shows while the app is active and this chat is
 * the focused screen.
 */
export function NukoSentMessageSeen(props: {
  readonly feed: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}) {
  const registry = use(RegistryContext);
  const focused = useIsFocused();
  const active = useAppActive();
  const { environmentId, threadId, itemId } = props;
  const onScreen = useNukoRowOnScreen(props.feed, itemId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server, an outside system, once the bubble is in view
  useEffect(() => {
    if (onScreen && focused && active) report(registry, { environmentId, threadId, itemId });
  }, [onScreen, focused, active, registry, environmentId, threadId, itemId]);
  return null;
}
