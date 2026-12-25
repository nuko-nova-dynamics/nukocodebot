import type { NukoPeerConversation } from "@t3tools/client-runtime/nuko/bot-peer-chat";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMemo, useSyncExternalStore } from "react";

import type { BotIdentity } from "../../bots/useBotSenders";
import { highBurnPeerKeys } from "./peerChatBurn";

const CLOCK_INTERVAL_MS = 60_000;

let clockMs = Date.now();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function subscribeClock(listener: () => void): () => void {
  if (listeners.size === 0) {
    clockMs = Date.now();
    timer = setInterval(() => {
      clockMs = Date.now();
      for (const notify of listeners) notify();
    }, CLOCK_INTERVAL_MS);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

function subscribeIdle(): () => void {
  return () => {};
}

function readClock(): number {
  return clockMs;
}

/**
 * One minute clock shared by the feed's pills and the Bot-to-Bot sheet, so both judge a group
 * chat's last hour at the same moment.
 */
export function useNukoMinuteClock(active: boolean): number {
  return useSyncExternalStore(active ? subscribeClock : subscribeIdle, readClock, readClock);
}

/** The group chats in a Bot's feed that burn tokens quickly. Same set while the keys hold. */
export function useNukoHighBurnPeerKeys(input: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly conversations: ReadonlyArray<NukoPeerConversation>;
  readonly bot: BotIdentity | null;
}): ReadonlySet<string> {
  const hasGroup = input.conversations.some(
    (conversation) => conversation.peer.groupId !== undefined,
  );
  const clock = useNukoMinuteClock(input.bot !== null && hasGroup);
  const joined = highBurnPeerKeys({ ...input, clockMs: clock }).join("\n");
  return useMemo(() => new Set(joined === "" ? [] : joined.split("\n")), [joined]);
}
