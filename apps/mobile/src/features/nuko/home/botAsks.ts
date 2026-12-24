import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

type Item = DeskItem<EnvironmentThreadShell>;

export interface BotAsk {
  readonly key: string;
  readonly first: Item;
  readonly more: number;
}

export function asksByBot(items: ReadonlyArray<Item>): ReadonlyArray<BotAsk> {
  const asks = new Map<string, BotAsk>();
  for (const item of items) {
    const key = scopedThreadKey(scopeThreadRef(item.bot.environmentId, item.bot.id));
    const ask = asks.get(key);
    asks.set(
      key,
      ask === undefined
        ? { key, first: item, more: item.moreQuestions ?? 0 }
        : { ...ask, more: ask.more + 1 + (item.moreQuestions ?? 0) },
    );
  }
  return [...asks.values()];
}
