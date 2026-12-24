import { nukoArrangeRoster } from "@t3tools/client-runtime/nuko/bot-roster";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort";

import { isPinnedBot } from "~/nuko/layout/navModel.logic";
import { useNukoConversations } from "~/nuko/layout/nukoLayout";
import { botKeyOf } from "~/nuko/layout/useNeedsYou";

import { arrangeBotTeams } from "./botTeamRoster";
import { nukoSidebarBotTree } from "./sidebarBotTree.logic";
import { useNukoSidebarLayout } from "./sidebarLayout";

export function useBotList(bots: ReadonlyArray<EnvironmentThreadShell>) {
  const { layout, canEdit } = useNukoSidebarLayout();
  const { lead, teams } = useNukoConversations()
    ? arrangeBotTeams(bots, layout)
    : { lead: null, teams: null };
  const arranged =
    teams ??
    nukoArrangeRoster({
      tree: nukoSidebarBotTree(bots),
      layout,
      keyOf: botKeyOf,
      isPinned: isPinnedBot,
      sortPinned: sortPinnedThreadsByOrderKey,
    });
  const order = [
    ...(lead === null ? [] : [botKeyOf(lead)]),
    ...[
      ...arranged.pinned,
      ...arranged.sections.flatMap((section) => section.entries),
      ...arranged.unassigned,
      ...arranged.hidden,
    ].map((entry) => entry.key),
  ];
  return { canEdit, lead, teams, arranged, order };
}
