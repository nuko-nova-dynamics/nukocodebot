import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type BotAvatarStatus,
  botHasUnseenMessage,
  resolveBotAvatarStatus,
} from "@t3tools/client-runtime/state/bot-avatar";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  type BotWorkersBoard,
  botWorkersBoard,
  groupBots,
  workerStatus,
} from "@t3tools/client-runtime/state/thread-grouping";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";

import { type NukoHomeBotInfo, nukoHomeBots } from "../nuko/nukoHomeRows"; // nuko:

export interface HomeBotRow {
  readonly key: string;
  readonly bot: EnvironmentThreadShell;
  readonly status: BotAvatarStatus;
  /** The Bot and its workers: opening any of them keeps the Bot's row current. */
  readonly memberKeys: ReadonlyArray<string>;
  readonly nuko?: NukoHomeBotInfo; // nuko:
}

export interface HomeBots {
  readonly rows: ReadonlyArray<HomeBotRow>;
  /** The threads the normal list shows: Bots and their workers live on the Bot's page. */
  readonly listedThreads: ReadonlyArray<EnvironmentThreadShell>;
}

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

export function resolveHomeBotStatus(
  bot: EnvironmentThreadShell,
  board: BotWorkersBoard<EnvironmentThreadShell>,
): BotAvatarStatus {
  const status = resolveThreadListRowStatus(bot);
  return resolveBotAvatarStatus({
    failed: status === "failed" || status === "limited",
    botNeedsInput: workerStatus(bot) === "needs-input",
    toolsNeedYou: bot.botConfig?.toolsNeedYou !== undefined,
    botRunning: threadRuntimeIsActive(bot.runtime),
    workersNeedingYou: board.needsYou.length,
    workersWorking: board.working.length,
    hasUnseenReply: botHasUnseenMessage(bot),
  });
}

/**
 * Bots sit above the thread list whatever the machine or project filter, which filters threads
 * only, like web's sidebar. A search lists every thread instead, so Bots and workers can be found
 * there.
 */
export function buildHomeBots(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  /** The list's machine filter. Bots ignore it (nuko): the filter is for the threads below. */
  readonly environmentId: EnvironmentId | null;
  readonly searching: boolean;
}): HomeBots {
  const groups = groupBots(input.threads);
  if (groups.bots.length === 0 || input.searching) {
    return { rows: [], listedThreads: input.threads };
  }
  const nuko = nukoHomeBots(groups); // nuko:
  const rows = nuko.bots // nuko:
    .map((bot): HomeBotRow => {
      const key = keyOf(bot);
      const board = botWorkersBoard(groups, key);
      return {
        key,
        bot,
        status: resolveHomeBotStatus(bot, board),
        memberKeys: [key, ...[...board.needsYou, ...board.working, ...board.done].map(keyOf)],
        nuko: nuko.info(bot), // nuko:
      };
    });
  return {
    rows,
    listedThreads: input.threads.filter((thread) => !groups.botAndWorkerKeys.has(keyOf(thread))),
  };
}
