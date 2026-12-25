import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type BotAvatarStatus,
  botHasUnseenMessage,
  resolveBotAvatarStatus,
} from "@t3tools/client-runtime/state/bot-avatar";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  botWorkersBoard,
  groupBots,
  workerStatus,
  type BotWorkersBoard,
} from "@t3tools/client-runtime/state/thread-grouping";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { environmentThreadShells } from "../../state/threads";

/** A Bot's workers by what each needs, from the quiet shells so streaming doesn't re-render. */
export function useBotBoard(botRef: ScopedThreadRef): BotWorkersBoard<EnvironmentThreadShell> {
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  return botWorkersBoard(groupBots(shells), scopedThreadKey(botRef));
}

export function resolveBotStatus(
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
