import { nukoBotTreeOf } from "@t3tools/client-runtime/nuko/bot-chain";
import { nukoEndedWorkers } from "@t3tools/client-runtime/nuko/worker-outcome";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { type BotGroups, botWorkersBoard } from "@t3tools/client-runtime/state/thread-grouping";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";

export interface NukoHomeBotInfo {
  /** Its depth in the reporting tree. */
  readonly depth: number;
  readonly failedWorkers: number;
}

/** Bots in reporting-tree order, and each one's depth. */
export function nukoHomeBots(groups: BotGroups<EnvironmentThreadShell>) {
  const tree = nukoBotTreeOf(groups.bots);
  const depthOf = new Map(tree.map((entry) => [entry.bot, entry.depth] as const));
  return {
    bots: tree.map((entry) => entry.bot),
    info: (bot: EnvironmentThreadShell): NukoHomeBotInfo => ({
      depth: depthOf.get(bot) ?? 0,
      failedWorkers: nukoEndedWorkers(
        botWorkersBoard(groups, scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id))).done,
      ).failed.length,
    }),
  };
}
