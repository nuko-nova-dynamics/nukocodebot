import { RegistryContext } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { createNukoMessageSeenReporter } from "@t3tools/client-runtime/nuko/bot-chat";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import Constants from "expo-constants";
import { use, useCallback, useEffect, useState, useSyncExternalStore } from "react";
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
// relays each amount here, by feed and row: a thread can show in two feeds at once. The last
// amount stays for a watcher that mounts later.
const rowKey = (feed: string, rowId: string) => `${feed}\n${rowId}`;
const lastOnScreen = new Map<string, boolean>();
const listeners = new Map<string, () => void>();
const MAX_REMEMBERED_ROWS = 200;

export function nukoRowViewAmount(feed: string, rowId: string, amount: ViewAmount): void {
  const key = rowKey(feed, rowId);
  lastOnScreen.delete(key);
  lastOnScreen.set(key, onScreenOf(amount));
  if (lastOnScreen.size > MAX_REMEMBERED_ROWS) {
    lastOnScreen.delete(lastOnScreen.keys().next().value!);
  }
  listeners.get(key)?.();
}

// A feed lays its rows out hidden before it shows them; rows report sightings only once shown.
const shownFeeds = new Set<string>();
let feedCount = 0;
const nextFeedId = () => `feed-${++feedCount}`;

/** One mounted feed's id, which its rows' relay and sighting watcher share. */
export function useNukoFeed(shown: boolean): string {
  const [feed] = useState(nextFeedId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the feed's rows, which LegendList renders outside this tree's updates, whether the feed shows
  useEffect(() => {
    if (!shown) return;
    shownFeeds.add(feed);
    for (const [key, listener] of listeners) if (key.startsWith(`${feed}\n`)) listener();
    return () => {
      shownFeeds.delete(feed);
      for (const [key, listener] of listeners) if (key.startsWith(`${feed}\n`)) listener();
    };
  }, [feed, shown]);
  return feed;
}

function useRowOnScreen(feed: string, rowId: string): boolean {
  const key = rowKey(feed, rowId);
  return useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        listeners.set(key, onChange);
        return () => {
          if (listeners.get(key) === onChange) listeners.delete(key);
        };
      },
      [key],
    ),
    () => shownFeeds.has(feed) && (lastOnScreen.get(key) ?? false),
  );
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
  const onScreen = useRowOnScreen(props.feed, itemId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server, an outside system, once the bubble is in view
  useEffect(() => {
    if (onScreen && focused && active) report(registry, { environmentId, threadId, itemId });
  }, [onScreen, focused, active, registry, environmentId, threadId, itemId]);
  return null;
}
