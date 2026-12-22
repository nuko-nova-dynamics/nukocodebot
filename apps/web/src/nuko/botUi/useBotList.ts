import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { nukoArrangeRoster } from "@t3tools/client-runtime/nuko/bot-roster";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort";

import { chatsLeadBot, isPinnedBot, sortChatsPinned } from "~/nuko/layout/navModel.logic";
import { useNukoConversations } from "~/nuko/layout/nukoLayout";
import { botKeyOf } from "~/nuko/layout/useNeedsYou";

import { nukoSidebarBotTree } from "./sidebarBotTree.logic";
import { useNukoSidebarLayout } from "./sidebarLayout";

export function useBotList(bots: ReadonlyArray<EnvironmentThreadShell>) {
  const { layout, canEdit } = useNukoSidebarLayout();
  const conversations = useNukoConversations();
  const hidden = new Set(layout?.hidden ?? []);
  const lead = conversations ? chatsLeadBot(bots, (bot) => hidden.has(botKeyOf(bot))) : null;
  const arranged = nukoArrangeRoster({
    tree: nukoSidebarBotTree(bots).filter((entry) => entry.bot !== lead),
    layout,
    keyOf: (bot) => scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id)),
    isPinned: isPinnedBot,
    sortPinned: conversations
      ? (pinned) => sortChatsPinned(pinned, sortPinnedThreadsByOrderKey)
      : sortPinnedThreadsByOrderKey,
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
  return { canEdit, lead, arranged, order };
}
