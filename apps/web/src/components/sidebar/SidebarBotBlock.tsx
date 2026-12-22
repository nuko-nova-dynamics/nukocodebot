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
// nuko: the Conversations layout's Chats: the chief first, flat rows, counts of what needs the owner.
import { useNukoConversations } from "~/nuko/layout/nukoLayout";
import { chatsLeadBot, isPinnedBot, sortChatsPinned } from "~/nuko/layout/navModel.logic";
import { botKeyOf, useSharedNeedsYou } from "~/nuko/layout/useNeedsYou";
import { homeDecisions, nukoHandledApproval } from "@t3tools/client-runtime/nuko/home-brief"; // nuko:
import { nukoSpeakingFirst } from "@t3tools/client-runtime/nuko/speaking-first"; // nuko:
import { type BotAsk, NukoAskingBot, NukoStoppedBot } from "~/nuko/botUi/NukoSpeakingBot"; // nuko:
import { useSteadyBotOrder } from "~/nuko/botUi/useSteadyBotOrder"; // nuko:

type ThreadContextMenuHandler = (
  threadRef: ScopedThreadRef,
  position: { x: number; y: number },
  source: ContextMenuSource,
) => void;

const NO_KEYS: ReadonlyArray<string> = []; // nuko:
const SPEAKING_AVATAR_PX = 44; // nuko:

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
  handling?: string | null; // nuko: the worker whose approval the Bot is dealing with itself
  needsYouCount?: number | undefined; // nuko: Conversations counts what needs the owner
  ask?: BotAsk | undefined; // nuko: a Bot that needs the owner says what it wants
  arriving?: boolean | undefined; // nuko: it began to ask while the pointer was on the list, so its row keeps its height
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
  const contact = props.needsYouCount !== undefined; // nuko:
  const stopped = contact && props.ask === undefined && status.state === "blocked"; // nuko:
  const speaks = props.ask !== undefined || stopped; // nuko:
  const avatarPx = speaks ? SPEAKING_AVATAR_PX : NukoBotRow.nukoBotAvatarSize(props.tile, contact); // nuko:
  const guides = <NukoTreeGuides guide={props.guide} avatarPx={avatarPx} />; // nuko:
  const avatar = nukoTreeIndent(
    props.depth, // nuko:
    <BotAvatar
      threadId={props.bot.id}
      choice={props.bot.botConfig?.avatar}
      state={reaction.pose}
      mood={status.mood}
      size={avatarPx} // nuko:
      live={hovered || reaction.reacting || speaks} // nuko:
      act={hovered ? "greet" : fidgeting ? "idle" : null}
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
        NukoBotRow.nukoBotRowClass(props.tile, contact), // nuko:
        "relative", // nuko: for the tree lines
        speaks && "py-1",
        props.isActive
          ? "bg-sidebar-row-active text-sidebar-foreground"
          : "text-sidebar-foreground hover:bg-sidebar-row-hover",
      )}
    >
      {guides}
      {
        // nuko: avatar and name with the time and the start of the last message, or a tile.
        props.ask !== undefined ? (
          <NukoAskingBot
            bot={props.bot}
            avatar={avatar}
            ask={props.ask}
            arriving={props.arriving}
          />
        ) : stopped ? (
          <NukoStoppedBot bot={props.bot} avatar={avatar} arriving={props.arriving} />
        ) : (
          <Body
            bot={props.bot}
            threadRef={threadRef}
            avatar={avatar}
            status={status}
            handling={props.handling}
            {...(props.needsYouCount === undefined ? {} : { needsYouCount: props.needsYouCount })}
          />
        )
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
 * Bots sit above the thread list: pinned ones as tiles, then the owner's sections and the rest. Their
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
  // nuko: the arrangement the owner made, kept on every machine with a Bot.
  const { layout, canEdit } = useNukoSidebarLayout();
  // nuko: in Conversations an unpinned chief still heads Chats, as a still tile; only real pins
  // reorder, and the list no longer steps reports in.
  const conversations = useNukoConversations();
  const needsYou = useSharedNeedsYou(); // null in Classic: it counts nothing here
  const hiddenKeys = new Set(layout?.hidden ?? []);
  const lead = conversations ? chatsLeadBot(bots, (bot) => hiddenKeys.has(botKeyOf(bot))) : null;
  // nuko: in Bots first, what each Bot wants from the owner, and the Bots that ask first.
  const asks = new Map<string, BotAsk>();
  for (const item of conversations ? homeDecisions(needsYou?.items ?? [], NO_KEYS) : []) {
    const key = botKeyOf(item.bot);
    const ask = asks.get(key);
    asks.set(
      key,
      ask === undefined ? { first: item, more: 0 } : { first: ask.first, more: ask.more + 1 },
    );
  }
  const stopped = conversations
    ? bots
        .filter((bot) => {
          const key = botKeyOf(bot);
          const board = botWorkersBoard(props.botGroups, key);
          return !asks.has(key) && resolveBotStatus(bot, board).state === "blocked";
        })
        .map(botKeyOf)
    : [];
  const { order: speaking, listProps } = useSteadyBotOrder([...asks.keys(), ...stopped]);
  const arranged = nukoArrangeRoster({
    tree: nukoSidebarBotTree(bots).filter((entry) => entry.bot !== lead),
    layout,
    keyOf: (bot) => scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id)),
    isPinned: isPinnedBot,
    sortPinned: conversations
      ? (pinned) => sortChatsPinned(pinned, sortPinnedThreadsByOrderKey)
      : sortPinnedThreadsByOrderKey,
  });
  // nuko: Bots first is one list: Bots that ask, the chief and the pinned Bots, then the rest.
  const leadEntry = lead === null ? [] : [{ bot: lead, key: botKeyOf(lead), depth: 0 }];
  const list = nukoSpeakingFirst(
    { ...arranged, pinned: [...leadEntry, ...arranged.pinned] },
    conversations ? speaking : NO_KEYS,
  );
  const still = new Set([...speaking, ...leadEntry.map((entry) => entry.key)]);
  const leading = list.top.filter((entry) => still.has(entry.key));
  const roster = conversations
    ? { ...list, pinned: list.top.filter((entry) => !still.has(entry.key)) }
    : arranged;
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
    const row = (
      <BotRow
        bot={entry.bot}
        board={board}
        depth={conversations ? 0 : entry.depth}
        guide={tile || conversations ? undefined : guideOf.get(entry.key)}
        tile={tile}
        needsYouCount={conversations ? (needsYou?.countByBot.get(entry.key) ?? 0) : undefined}
        ask={asks.get(entry.key)} // nuko:
        arriving={conversations && !speaking.includes(entry.key)} // nuko:
        handling={conversations ? nukoHandledApproval(board) : null} // nuko:
        isActive={isActive}
        rename={props.rename}
        onNavigate={props.onNavigate}
        onContextMenu={props.onContextMenu}
      />
    );
    return conversations ? <div data-nuko-bot-key={entry.key}>{row}</div> : row; // nuko:
  };
  const block = (
    <NukoBotRoster
      roster={roster}
      canEdit={canEdit}
      oneList={conversations} // nuko:
      {...(leading.length === 0
        ? {}
        : {
            pinnedLead: leading.map((entry) => <li key={entry.key}>{renderBot(entry, false)}</li>),
          })}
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
  return conversations ? <div {...listProps}>{block}</div> : block; // nuko:
}
