import { useAtomMount } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { environmentThreads } from "../../../state/threads";
import { botChatEnvironment } from "../botChat/botChatState";

export function useReadyChat(bot: Pick<EnvironmentThreadShell, "environmentId" | "id">): void {
  useAtomMount(environmentThreads.stateAtom(bot.environmentId, bot.id));
  useAtomMount(
    botChatEnvironment.live({ environmentId: bot.environmentId, input: { threadId: bot.id } }),
  );
}
