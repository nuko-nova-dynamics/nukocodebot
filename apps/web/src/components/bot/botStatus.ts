import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { type BotWorkersBoard, workerStatus } from "@t3tools/client-runtime/state/thread-grouping";
import {
  type BotAvatarStatus,
  botHasUnseenMessage,
  resolveBotAvatarStatus,
} from "@t3tools/client-runtime/state/bot-avatar";

import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";

export { botLiveMomentMs, type BotAvatarState } from "@t3tools/client-runtime/state/bot-avatar";

export type BotStatus = BotAvatarStatus;

export function resolveBotStatus(
  bot: EnvironmentThreadShell,
  board: BotWorkersBoard<EnvironmentThreadShell>,
): BotStatus {
  const botStatus = resolveThreadListRowStatus(bot);
  return resolveBotAvatarStatus({
    failed: botStatus === "failed" || botStatus === "limited",
    botNeedsInput: workerStatus(bot) === "needs-input",
    toolsNeedYou: bot.botConfig?.toolsNeedYou !== undefined,
    botRunning: threadRuntimeIsActive(bot.runtime),
    workersNeedingYou: board.needsYou.length,
    workersWorking: board.working.length,
    hasUnseenReply: botHasUnseenMessage(bot),
  });
}
