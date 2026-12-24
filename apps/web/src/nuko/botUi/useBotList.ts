import { nukoArrangeRoster } from "@t3tools/client-runtime/nuko/bot-roster";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort";

import { isPinnedBot } from "~/nuko/layout/navModel.logic";
import { useNukoConversations } from "~/nuko/layout/nukoLayout";
import { botKeyOf } from "~/nuko/layout/useNeedsYou";

import { arrangeBotTeams } from "./botTeamRoster";
import type { BotAsk } from "./NukoSpeakingBot";
import { nukoSidebarBotTree } from "./sidebarBotTree.logic";
import { useNukoSidebarLayout } from "./sidebarLayout";

const NOBODY_ASKS: ReadonlyMap<string, BotAsk> = new Map();

export function useBotList(
  bots: ReadonlyArray<EnvironmentThreadShell>,
  asks: ReadonlyMap<string, BotAsk> = NOBODY_ASKS,
) {
  const { layout, canEdit } = useNukoSidebarLayout();
  const conversations = useNukoConversations();
  const { lead, teams } = conversations
    ? arrangeBotTeams(bots, layout)
    : { lead: null, teams: null };
  const waiting = conversations ? [] : [...asks.values()].map((ask) => ask.first.bot);
  const waitingKeys = new Set(waiting.map(botKeyOf));
  const arrange = (listed: ReadonlyArray<EnvironmentThreadShell>) =>
    nukoArrangeRoster({
      tree: nukoSidebarBotTree(listed),
      layout,
      keyOf: botKeyOf,
      isPinned: isPinnedBot,
      sortPinned: sortPinnedThreadsByOrderKey,
    });
  const whole = teams ?? arrange(bots);
  const arranged =
    waiting.length === 0 ? whole : arrange(bots.filter((bot) => !waitingKeys.has(botKeyOf(bot))));
  const leading = lead === null ? waiting : [lead];
  const order = [
    ...leading.map(botKeyOf),
    ...[
      ...arranged.pinned,
      ...arranged.sections.flatMap((section) => section.entries),
      ...arranged.unassigned,
      ...arranged.hidden,
    ].map((entry) => entry.key),
  ];
  return { canEdit, leading, teams, arranged, whole, order };
}
