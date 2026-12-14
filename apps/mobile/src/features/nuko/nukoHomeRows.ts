import { nukoBotTreeOf } from "@t3tools/client-runtime/nuko/bot-chain";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { BotGroups } from "@t3tools/client-runtime/state/thread-grouping";

export interface NukoHomeBotInfo {
  /** Its depth in the reporting tree. */
  readonly depth: number;
}

/** Bots in reporting-tree order, and each one's depth. */
export function nukoHomeBots(groups: BotGroups<EnvironmentThreadShell>) {
  const tree = nukoBotTreeOf(groups.bots);
  const depthOf = new Map(tree.map((entry) => [entry.bot, entry.depth] as const));
  return {
    bots: tree.map((entry) => entry.bot),
    info: (bot: EnvironmentThreadShell): NukoHomeBotInfo => ({ depth: depthOf.get(bot) ?? 0 }),
  };
}
