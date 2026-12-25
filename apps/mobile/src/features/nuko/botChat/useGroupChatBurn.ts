import type { NukoPeerConversation } from "@t3tools/client-runtime/nuko/bot-peer-chat";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import type { BotIdentity } from "../../bots/useBotSenders";
import { assessPeerConversationBurn } from "./peerChatBurn";

const CLOCK_INTERVAL_MS = 60_000;
const EMPTY_PEER_KEYS: ReadonlySet<string> = new Set();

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

interface BurnPlan {
  readonly homeEnvironmentId: EnvironmentId;
  readonly bot: BotIdentity | null;
  readonly permanentKeys: ReadonlyArray<string>;
  readonly permanentJoined: string;
  readonly timeSensitive: ReadonlyArray<NukoPeerConversation>;
}

interface BurnCacheEntry {
  readonly clockMs: number;
  readonly joined: string;
  readonly remaining: ReadonlyArray<NukoPeerConversation>;
}

const burnCache = new WeakMap<BurnPlan, BurnCacheEntry>();

function evaluatePlan(plan: BurnPlan): BurnCacheEntry {
  if (plan.timeSensitive.length === 0 || plan.bot === null) {
    return { clockMs: 0, joined: plan.permanentJoined, remaining: [] };
  }
  const nowMs = readClock();
  const cached = burnCache.get(plan);
  if (
    cached !== undefined &&
    (cached.clockMs === nowMs || (cached.remaining.length === 0 && nowMs >= cached.clockMs))
  ) {
    return cached;
  }
  const candidates =
    cached !== undefined && nowMs > cached.clockMs ? cached.remaining : plan.timeSensitive;
  const activeKeys = [...plan.permanentKeys];
  const remaining: NukoPeerConversation[] = [];
  for (const conversation of candidates) {
    if (
      assessPeerConversationBurn({
        homeEnvironmentId: plan.homeEnvironmentId,
        conversation,
        bot: plan.bot,
        clockMs: nowMs,
      }).tokenBurn.level === "high"
    ) {
      activeKeys.push(conversation.peer.key);
      remaining.push(conversation);
    }
  }
  const entry: BurnCacheEntry = {
    clockMs: nowMs,
    joined: activeKeys.sort().join("\n"),
    remaining,
  };
  burnCache.set(plan, entry);
  return entry;
}

function readPlanJoined(plan: BurnPlan): string {
  return evaluatePlan(plan).joined;
}

function subscribePlan(plan: BurnPlan, listener: () => void): () => void {
  if (plan.timeSensitive.length === 0) return () => {};
  let unsub: (() => void) | null = null;
  const stopIfDone = () => {
    if (evaluatePlan(plan).remaining.length === 0) {
      unsub?.();
      unsub = null;
    }
  };
  unsub = subscribeClock(() => {
    stopIfDone();
    listener();
  });
  stopIfDone();
  return () => {
    unsub?.();
    unsub = null;
  };
}

/** The group chats in a Bot's feed that burn tokens quickly. Same set while the keys hold. */
export function useNukoHighBurnPeerKeys(input: {
  readonly homeEnvironmentId: EnvironmentId;
  readonly conversations: ReadonlyArray<NukoPeerConversation>;
  readonly bot: BotIdentity | null;
}): ReadonlySet<string> {
  const { homeEnvironmentId, conversations, bot } = input;
  const plan = useMemo<BurnPlan>(() => {
    if (bot === null || conversations.length === 0) {
      return {
        homeEnvironmentId,
        bot,
        permanentKeys: [],
        permanentJoined: "",
        timeSensitive: [],
      };
    }
    const permanentKeys: string[] = [];
    const timeSensitive: NukoPeerConversation[] = [];
    for (const conversation of conversations) {
      if (conversation.peer.groupId === undefined) continue;
      if (
        assessPeerConversationBurn({
          homeEnvironmentId,
          conversation,
          bot,
          clockMs: 0,
        }).tokenBurn.level !== "high"
      ) {
        continue;
      }
      if (
        assessPeerConversationBurn({
          homeEnvironmentId,
          conversation,
          bot,
          clockMs: Number.POSITIVE_INFINITY,
        }).tokenBurn.level === "high"
      ) {
        permanentKeys.push(conversation.peer.key);
      } else {
        timeSensitive.push(conversation);
      }
    }
    return {
      homeEnvironmentId,
      bot,
      permanentKeys,
      permanentJoined: [...permanentKeys].sort().join("\n"),
      timeSensitive,
    };
  }, [homeEnvironmentId, conversations, bot]);

  const subscribe = useCallback((listener: () => void) => subscribePlan(plan, listener), [plan]);
  const readJoined = useCallback(() => readPlanJoined(plan), [plan]);
  const joined = useSyncExternalStore(subscribe, readJoined, readJoined);
  return useMemo(() => (joined === "" ? EMPTY_PEER_KEYS : new Set(joined.split("\n"))), [joined]);
}
