import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { BotGroups } from "@t3tools/client-runtime/state/thread-grouping";

import { useNukoNeedsYouItemsUnsorted } from "~/nuko/NukoSidebar";
import { countNeedsYouByBot } from "./navModel.logic";

export const botKeyOf = (bot: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id));

export interface NeedsYouSummary {
  readonly total: number;
  /** How many things need the user, by the Bot's scoped thread key. */
  readonly countByBot: ReadonlyMap<string, number>;
}

/** How much waits on the user, in all and per Bot: the Desk's queue, counted. */
export function useNeedsYou(botGroups: BotGroups<EnvironmentThreadShell>): NeedsYouSummary {
  const items = useNukoNeedsYouItemsUnsorted(botGroups);
  return { total: items.length, countByBot: countNeedsYouByBot(items, botKeyOf) };
}
