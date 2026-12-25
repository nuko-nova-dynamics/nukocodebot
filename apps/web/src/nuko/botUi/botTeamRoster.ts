import { nukoArrangeTeams, type NukoTeamRoster } from "@t3tools/client-runtime/nuko/bot-teams";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort";
import type { NukoSidebarLayout } from "@t3tools/contracts/nuko/botChat";

import { chatsLeadBot, isPinnedBot, sortChatsPinned } from "~/nuko/layout/navModel.logic";
import { botKeyOf } from "~/nuko/layout/useNeedsYou";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";

import { nukoSidebarBotTree } from "./sidebarBotTree.logic";
import { nukoCurrentSidebarLayout } from "./sidebarLayout";

export function arrangeBotTeams(
  bots: ReadonlyArray<EnvironmentThreadShell>,
  layout: NukoSidebarLayout | null,
): {
  readonly lead: EnvironmentThreadShell | null;
  readonly teams: NukoTeamRoster<EnvironmentThreadShell>;
} {
  const lead = chatsLeadBot(bots, (bot) => layout?.hidden.includes(botKeyOf(bot)) === true);
  return {
    lead,
    teams: nukoArrangeTeams({
      tree: nukoSidebarBotTree(bots).filter((entry) => entry.bot !== lead),
      layout,
      keyOf: botKeyOf,
      isPinned: isPinnedBot,
      sortPinned: (pinned) => sortChatsPinned(pinned, sortPinnedThreadsByOrderKey),
    }),
  };
}

export function currentBotTeams(): NukoTeamRoster<EnvironmentThreadShell> {
  const { bots } = groupBots(appAtomRegistry.get(environmentThreadShells.quietThreadShellsAtom));
  return arrangeBotTeams(bots, nukoCurrentSidebarLayout()).teams;
}
