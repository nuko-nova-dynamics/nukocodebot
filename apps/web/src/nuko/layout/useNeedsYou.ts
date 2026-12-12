import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createContext, use } from "react";

import type { DeskItem } from "~/nuko/desk/desk.logic";

export const botKeyOf = (bot: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id));

export interface NeedsYouSummary {
  readonly total: number;
  /** How many things need the user, by the Bot's scoped thread key. */
  readonly countByBot: ReadonlyMap<string, number>;
}

/** What waits on the user, worked out once for the rail, the tab bar, Chats and the Desk. */
export interface SharedNeedsYou extends NeedsYouSummary {
  /** Every needs-you item, proposals and suggestions included, newest first. */
  readonly items: ReadonlyArray<DeskItem<EnvironmentThreadShell>>;
}

/** Set by NukoNeedsYouScope while Conversations is on; null in Classic. */
export const NeedsYouContext = createContext<SharedNeedsYou | null>(null);

const NOTHING: NeedsYouSummary = { total: 0, countByBot: new Map() };

/** The shared needs-you list; null in Classic, which keeps its own Needs you section. */
export function useSharedNeedsYou(): SharedNeedsYou | null {
  return use(NeedsYouContext);
}

/** How much waits on the user, in all and per Bot: the Desk's queue, counted. */
export function useNeedsYouCounts(): NeedsYouSummary {
  return use(NeedsYouContext) ?? NOTHING;
}
