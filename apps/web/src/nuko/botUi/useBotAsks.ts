import { homeDecisions } from "@t3tools/client-runtime/nuko/home-brief";

import { botKeyOf, useSharedNeedsYou } from "~/nuko/layout/useNeedsYou";

import { useLostMachines } from "./lostMachines";
import type { BotAsk } from "./NukoSpeakingBot";

const NOTHING_LEFT: ReadonlyArray<string> = [];

export function useBotAsks(): ReadonlyMap<string, BotAsk> {
  const items = useSharedNeedsYou()?.items ?? [];
  const lost = useLostMachines();
  const asks = new Map<string, BotAsk>();
  for (const item of homeDecisions(items, NOTHING_LEFT)) {
    if (lost.has(item.bot.environmentId)) continue;
    const key = botKeyOf(item.bot);
    const ask = asks.get(key);
    asks.set(
      key,
      ask === undefined
        ? { first: item, more: item.moreQuestions ?? 0 }
        : { first: ask.first, more: ask.more + 1 + (item.moreQuestions ?? 0) },
    );
  }
  return asks;
}
