import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type BotWorkersBoard,
  type BotGroups,
  botWorkersBoard,
} from "@t3tools/client-runtime/state/thread-grouping";
import type { ContextMenuSource, ScopedThreadRef } from "@t3tools/contracts";
import { T } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { useScratchProject } from "~/hooks/useScratchProject";
import { cn } from "~/lib/utils";
import { botFilesEnvironment } from "~/state/botFiles";
import { BotAvatar } from "../bot/BotAvatar";
import { resolveBotStatus } from "../bot/botStatus";
import { useBotFidget } from "../bot/useBotFidget";
import { useBotAvatarReaction } from "../bot/useBotAvatarReaction";
import { openNewBotDialog } from "../chat/NewBotDialog";
import { ThreadRenameInput } from "./SidebarThreadRow";
import { NukoStandbyOnlyRows } from "~/nuko/standby/NukoStandbyChat"; // nuko:
import * as NukoBotRow from "~/nuko/botUi/NukoSidebarBotRow"; // nuko: roster rows with a message line and its time
import { nukoSidebarBotTree } from "~/nuko/botUi/sidebarBotTree.logic"; // nuko:
import { NukoBotRoster } from "~/nuko/botUi/NukoBotRoster"; // nuko: pinned tiles, sections, drag and drop
import { useNukoSidebarLayout } from "~/nuko/botUi/sidebarLayout"; // nuko:
import { nukoArrangeRoster, type NukoRosterEntry } from "@t3tools/client-runtime/nuko/bot-roster"; // nuko:
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort"; // nuko:
import { chatsLeadBot, isPinnedBot, sortChatsPinned } from "../nav/navModel.logic";
import { botKeyOf, useNeedsYou } from "../nav/useNeedsYou";

type ThreadContextMenuHandler = (
  threadRef: ScopedThreadRef,
  position: { x: number; y: number },
  source: ContextMenuSource,
) => void;

const ROW_CLASS =
  "flex w-full min-w-0 items-center gap-3 rounded-(--nk-radius-control) px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--nk-accent)";

/** The sidebar's one inline rename, shared with thread rows. */
export interface SidebarRename {
  readonly threadKey: string | null;
  readonly title: string;
  readonly onTitleChange: (title: string) => void;
  readonly onCommit: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onCancel: () => void;
}

function BotRow(props: {
  bot: EnvironmentThreadShell;
  board: BotWorkersBoard<EnvironmentThreadShell>;
  tile?: boolean; // nuko: a pinned Bot shows as a tile
  needsYouCount: number;
  isActive: boolean;
  rename: SidebarRename;
  onNavigate: (threadRef: ScopedThreadRef) => void;
  onContextMenu: ThreadContextMenuHandler;
}) {
  const threadRef = scopeThreadRef(props.bot.environmentId, props.bot.id);
  const status = resolveBotStatus(props.bot, props.board);
  const [hovered, setHovered] = useState(false);
  const reaction = useBotAvatarReaction(scopedThreadKey(threadRef), status.state); // nuko: a finished Bot celebrates once
  // nuko: now and then the avatar plays one of its acts, and greets the pointer.
  const fidgeting = useBotFidget(status.state !== "thinking" && status.state !== "blocked");
  const avatarPx = NukoBotRow.nukoBotAvatarSize(props.tile); // nuko:
  const avatar = (
    <BotAvatar
      threadId={props.bot.id}
      choice={props.bot.botConfig?.avatar}
      state={reaction.pose}
      mood={status.mood}
      size={avatarPx} // nuko:
      live={hovered || reaction.reacting}
      act={hovered ? "greet" : fidgeting ? "idle" : null}
    />
  );
  // An input cannot sit inside the row's button, so renaming swaps the row for a plain one.
  if (props.rename.threadKey === scopedThreadKey(threadRef)) {
    return (
      <div className={cn(ROW_CLASS, "relative py-2.5 bg-(--nk-selected) text-(--nk-ink)")}>
        {avatar}
        <ThreadRenameInput
          title={props.rename.title}
          onTitleChange={props.rename.onTitleChange}
          onCommit={() => props.rename.onCommit(threadRef, props.rename.title)}
          onCancel={props.rename.onCancel}
        />
      </div>
    );
  }
  const Body = props.tile ? NukoBotRow.NukoSidebarBotTileBody : NukoBotRow.NukoSidebarBotRowBody; // nuko:
  return (
    <button
      type="button"
      aria-current={props.isActive ? "page" : undefined}
      onClick={() => props.onNavigate(threadRef)}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onContextMenu={(event) => {
        event.preventDefault();
        props.onContextMenu(
          threadRef,
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        );
      }}
      className={cn(
        NukoBotRow.nukoBotRowClass(props.tile), // nuko:
        "relative",
        props.isActive
          ? "bg-(--nk-selected) text-(--nk-ink)"
          : "text-(--nk-ink) hover:bg-(--nk-hover)",
      )}
    >
      {
        // nuko: avatar and name with the time and the start of the last message, or a tile.
        <Body
          bot={props.bot}
          threadRef={threadRef}
          avatar={avatar}
          status={status}
          needsYouCount={props.needsYouCount}
        />
      }
    </button>
  );
}

function NewBotRow() {
  const { scratchEnvironmentId } = useScratchProject();
  const environmentId = scratchEnvironmentId(null);
  const canCreate = useAtomValue(botFilesEnvironment.create.permissionAtom(environmentId));
  if (environmentId === null || !canCreate) return null;
  return (
    <li>
      <button
        type="button"
        onClick={() => openNewBotDialog(environmentId)}
        className={cn(
          ROW_CLASS,
          "h-10 text-sm text-(--nk-ink-2) hover:bg-(--nk-hover) hover:text-(--nk-ink)",
        )}
      >
        <PlusIcon aria-hidden className="mx-3 size-4 shrink-0" strokeWidth={1.75} />
        <T>New Bot</T>
      </button>
    </li>
  );
}

/**
 * The Chats list: the chief and the pinned Bots as tiles, then one row per Bot in Julio's sections
 * and the rest, flat. Their workers live on the Desk and the Bot's page.
 */
export function SidebarBotBlock(props: {
  botGroups: BotGroups<EnvironmentThreadShell>;
  routeThreadKey: string | null;
  rename: SidebarRename;
  onNavigate: (threadRef: ScopedThreadRef) => void;
  onContextMenu: ThreadContextMenuHandler;
}) {
  const bots = props.botGroups.bots;
  // nuko: the arrangement Julio made, kept on every machine with a Bot.
  const { layout, canEdit } = useNukoSidebarLayout();
  // An unpinned chief still heads Chats, as a still tile: only real pins reorder.
  const hiddenKeys = new Set(layout?.hidden ?? []);
  const lead = chatsLeadBot(bots, (bot) => hiddenKeys.has(botKeyOf(bot)));
  const roster = nukoArrangeRoster({
    // The reporting order still sets the order; the list no longer steps reports in.
    tree: nukoSidebarBotTree(bots).filter((entry) => entry.bot !== lead),
    layout,
    keyOf: botKeyOf,
    isPinned: isPinnedBot,
    sortPinned: (pinned) => sortChatsPinned(pinned, sortPinnedThreadsByOrderKey),
  });
  const needsYou = useNeedsYou(props.botGroups);
  const renderBot = (entry: NukoRosterEntry<EnvironmentThreadShell>, tile: boolean) => {
    const board = botWorkersBoard(props.botGroups, entry.key);
    const routeKey = props.routeThreadKey;
    // A worker thread opens inside its Bot, so the Bot's row stays current there.
    const isActive =
      routeKey !== null &&
      (routeKey === entry.key ||
        [...board.needsYou, ...board.working, ...board.done].some(
          (member) => scopedThreadKey(scopeThreadRef(member.environmentId, member.id)) === routeKey,
        ));
    return (
      <BotRow
        bot={entry.bot}
        board={board}
        tile={tile}
        needsYouCount={needsYou.countByBot.get(entry.key) ?? 0}
        isActive={isActive}
        rename={props.rename}
        onNavigate={props.onNavigate}
        onContextMenu={props.onContextMenu}
      />
    );
  };
  return (
    <NukoBotRoster
      roster={roster}
      canEdit={canEdit}
      {...(lead === null
        ? {}
        : { pinnedLead: <li>{renderBot({ bot: lead, key: botKeyOf(lead), depth: 0 }, true)}</li> })}
      render={{
        bot: renderBot,
        dragged: (bot) => (
          <div className="flex items-center gap-2 rounded-lg bg-popover px-2 py-1.5 text-sm text-popover-foreground shadow-lg">
            <BotAvatar
              threadId={bot.id}
              choice={bot.botConfig?.avatar}
              state="idle"
              mood="neutral"
              size={24}
            />
            <span className="max-w-40 truncate font-medium">{bot.title}</span>
          </div>
        ),
      }}
      footer={
        <>
          {
            // nuko: copies of bots whose home this client has not seen.
            <NukoStandbyOnlyRows
              bots={bots}
              routeThreadKey={props.routeThreadKey}
              onNavigate={props.onNavigate}
            />
          }
          <NewBotRow />
        </>
      }
    />
  );
}
