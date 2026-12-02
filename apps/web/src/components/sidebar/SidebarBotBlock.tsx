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
import { useEffect, useState } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { useScratchProject } from "~/hooks/useScratchProject";
import { cn } from "~/lib/utils";
import { botFilesEnvironment } from "~/state/botFiles";
import { BotAvatar } from "../bot/BotAvatar";
import { botLiveMomentMs, resolveBotStatus } from "../bot/botStatus";
import { useBotAvatarReaction } from "../bot/useBotAvatarReaction";
import { openNewBotDialog } from "../chat/NewBotDialog";
import { ThreadRenameInput } from "./SidebarThreadRow";
import { NukoTreeGuides, nukoTreeIndent } from "~/nuko/NukoSidebar"; // nuko:
import { NukoStandbyOnlyRows } from "~/nuko/standby/NukoStandbyChat"; // nuko:
import * as NukoBotRow from "~/nuko/botUi/NukoSidebarBotRow"; // nuko: roster rows with a message line and its time
import {
  type NukoTreeGuide,
  nukoSidebarBotTree,
  nukoTreeGuides,
} from "~/nuko/botUi/sidebarBotTree.logic"; // nuko:
import { NukoBotRoster } from "~/nuko/botUi/NukoBotRoster"; // nuko: pinned tiles, sections, drag and drop
import { useNukoSidebarLayout } from "~/nuko/botUi/sidebarLayout"; // nuko:
import { nukoArrangeRoster, type NukoRosterEntry } from "@t3tools/client-runtime/nuko/bot-roster"; // nuko:
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort"; // nuko:

// Long enough for a state change to read as the Bot reacting, short enough not to keep painting.
// Now and then each avatar comes alive for a moment, then settles; never a running loop.
const FIDGET_EVERY_MS = 7000;
const FIDGET_SPREAD_MS = 4000;
const jitter = (maxMs: number) => Math.random() * maxMs;

type ThreadContextMenuHandler = (
  threadRef: ScopedThreadRef,
  position: { x: number; y: number },
  source: ContextMenuSource,
) => void;

const ROW_CLASS =
  "flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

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
  depth?: number; // nuko:
  guide?: NukoTreeGuide | undefined; // nuko: lines to its manager and reports
  tile?: boolean; // nuko: a pinned Bot shows as a tile
  isActive: boolean;
  rename: SidebarRename;
  onNavigate: (threadRef: ScopedThreadRef) => void;
  onContextMenu: ThreadContextMenuHandler;
}) {
  const threadRef = scopeThreadRef(props.bot.environmentId, props.bot.id);
  const status = resolveBotStatus(props.bot, props.board);
  const [hovered, setHovered] = useState(false);
  const reaction = useBotAvatarReaction(scopedThreadKey(threadRef), status.state); // nuko: a finished Bot celebrates once
  const [fidgeting, setFidgeting] = useState(false);
  const state = status.state;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer chain wakes the avatar briefly every few seconds
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const rest = () => {
      timer = setTimeout(wake, FIDGET_EVERY_MS + jitter(FIDGET_SPREAD_MS));
    };
    const wake = () => {
      if (document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) {
        rest();
        return;
      }
      setFidgeting(true);
      timer = setTimeout(() => {
        setFidgeting(false);
        rest();
      }, botLiveMomentMs(state));
    };
    // A random first wait spreads the Bots so they rarely move together.
    timer = setTimeout(wake, jitter(FIDGET_EVERY_MS + FIDGET_SPREAD_MS));
    return () => clearTimeout(timer);
  }, [state]);
  const avatarPx = NukoBotRow.nukoBotAvatarSize(props.tile); // nuko:
  const guides = <NukoTreeGuides guide={props.guide} avatarPx={avatarPx} />; // nuko:
  const avatar = nukoTreeIndent(
    props.depth, // nuko:
    <BotAvatar
      threadId={props.bot.id}
      choice={props.bot.botConfig?.avatar}
      state={reaction.pose}
      mood={status.mood}
      size={avatarPx} // nuko:
      live={hovered || reaction.reacting || fidgeting}
    />,
  );
  // An input cannot sit inside the row's button, so renaming swaps the row for a plain one.
  if (props.rename.threadKey === scopedThreadKey(threadRef)) {
    return (
      <div className={cn(ROW_CLASS, "relative bg-sidebar-row-active text-sidebar-foreground")}>
        {guides}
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
        "relative", // nuko: for the tree lines
        props.isActive
          ? "bg-sidebar-row-active text-sidebar-foreground"
          : "text-sidebar-foreground hover:bg-sidebar-row-hover",
      )}
    >
      {guides}
      {
        // nuko: avatar and name with the time and the start of the last message, or a tile.
        <Body bot={props.bot} threadRef={threadRef} avatar={avatar} status={status} />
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
          "h-7 text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        <PlusIcon aria-hidden className="mx-0.5 size-4 shrink-0" />
        <T>New Bot</T>
      </button>
    </li>
  );
}

/**
 * Bots sit above the thread list: pinned ones as tiles, then Julio's sections and the rest. Their
 * workers live on the Bot's page.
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
  const roster = nukoArrangeRoster({
    tree: nukoSidebarBotTree(bots),
    layout,
    keyOf: (bot) => scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id)),
    isPinned: (bot) => bot.pinnedAt !== null,
    sortPinned: sortPinnedThreadsByOrderKey,
  });
  // nuko: only the list in reporting order steps Bots in.
  const guides = nukoTreeGuides(roster.unassigned.map((entry) => entry.depth));
  const guideOf = new Map(roster.unassigned.map((entry, index) => [entry.key, guides[index]]));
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
        depth={entry.depth}
        guide={tile ? undefined : guideOf.get(entry.key)}
        tile={tile}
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
