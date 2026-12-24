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
import { type ReactNode, useState } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { useScratchProject } from "~/hooks/useScratchProject";
import { cn } from "~/lib/utils";
import { botFilesEnvironment } from "~/state/botFiles";
import { BotAvatar } from "../bot/BotAvatar";
import { type BotStatus, resolveBotStatus } from "../bot/botStatus";
import { useBotFidget } from "../bot/useBotFidget";
import { useBotAvatarReaction } from "../bot/useBotAvatarReaction";
import { openNewBotDialog } from "../chat/NewBotDialog";
import { ThreadRenameInput } from "./SidebarThreadRow";
import { NukoTreeGuides, nukoTreeIndent } from "~/nuko/NukoSidebar"; // nuko:
import { NukoStandbyOnlyRows } from "~/nuko/standby/NukoStandbyChat"; // nuko:
import * as NukoBotRow from "~/nuko/botUi/NukoSidebarBotRow"; // nuko: roster rows with a message line and its time
import { type NukoTreeGuide, nukoTreeGuides } from "~/nuko/botUi/sidebarBotTree.logic"; // nuko:
import { NukoBotRoster, type NukoTeamPlace } from "~/nuko/botUi/NukoBotRoster"; // nuko: pinned tiles, sections, drag and drop
import { useBotList } from "~/nuko/botUi/useBotList"; // nuko:
import { foldControlWidth, NewGroupButton, NukoTeamRow, teamFaces } from "~/nuko/botUi/NukoTeamRow"; // nuko:
import { useFoldedTeams } from "~/nuko/botUi/foldedTeams"; // nuko:
import type { NukoRosterEntry } from "@t3tools/client-runtime/nuko/bot-roster"; // nuko:
// nuko: the Conversations layout's Chats: the chief first, flat rows, counts of what needs the owner.
import { useNukoConversations } from "~/nuko/layout/nukoLayout";
import { botKeyOf, useSharedNeedsYou } from "~/nuko/layout/useNeedsYou";
import { nukoHandledApproval } from "@t3tools/client-runtime/nuko/home-brief"; // nuko:
import { useLostMachines } from "~/nuko/botUi/lostMachines"; // nuko:
import { type BotAsk, NukoAskingBot, NukoStoppedBot } from "~/nuko/botUi/NukoSpeakingBot"; // nuko:
import { useAskNudge } from "~/nuko/botUi/useAskNudge"; // nuko:
import { OutOfSight } from "~/nuko/botUi/OutOfSight"; // nuko:
import { useBotAsks } from "~/nuko/botUi/useBotAsks"; // nuko:

type ThreadContextMenuHandler = (
  threadRef: ScopedThreadRef,
  position: { x: number; y: number },
  source: ContextMenuSource,
) => void;

const SPEAKING_AVATAR_PX = 44; // nuko:
const SPEAKING_REPORT_PX = 34; // nuko:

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
  place?: NukoTeamPlace | undefined; // nuko: its team, and whether it hangs under its manager
  handling?: string | null; // nuko: the worker whose approval the Bot is dealing with itself
  needsYouCount?: number | undefined; // nuko: Conversations counts what needs the owner
  ask?: BotAsk | undefined; // nuko: a Bot that needs the owner says what it wants
  isActive: boolean;
  rename: SidebarRename;
  onNavigate: (threadRef: ScopedThreadRef) => void;
  onContextMenu: ThreadContextMenuHandler;
}) {
  const threadRef = scopeThreadRef(props.bot.environmentId, props.bot.id);
  const contact = props.needsYouCount !== undefined; // nuko:
  const lost = useLostMachines().has(props.bot.environmentId); // nuko:
  const known = resolveBotStatus(props.bot, props.board);
  // nuko: what an unreachable Bot last did is old news
  const status: BotStatus =
    contact && lost ? { ...known, state: "idle", mood: "neutral", needsYou: 0 } : known;
  const [hovered, setHovered] = useState(false);
  const reaction = useBotAvatarReaction(scopedThreadKey(threadRef), status.state); // nuko: a finished Bot celebrates once
  // nuko: now and then the avatar plays one of its acts, and greets the pointer.
  const fidgeting = useBotFidget(status.state !== "thinking" && status.state !== "blocked");
  const stopped = contact && props.ask === undefined && status.state === "blocked"; // nuko:
  const speaks = props.ask !== undefined || stopped; // nuko:
  const nudge = useAskNudge(speaks); // nuko: one small rise when it begins to ask, then still
  const nested = props.place?.nested === true; // nuko:
  // nuko:
  const avatarPx = speaks
    ? nested
      ? SPEAKING_REPORT_PX
      : SPEAKING_AVATAR_PX
    : NukoBotRow.nukoBotAvatarSize(props.tile, contact, nested);
  // nuko: a speaking row keeps its pin and its team's fold beside what it says.
  const controlsPx = speaks
    ? Math.max(
        foldControlWidth(props.place?.team),
        props.place !== undefined && props.bot.pinnedAt !== null ? 24 : 0,
      )
    : 0;
  const spokenAvatar = (icon: ReactNode) => <span ref={nudge}>{icon}</span>; // nuko:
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
  // nuko:
  const spoken = {
    bot: props.bot,
    avatar: spokenAvatar(avatar),
    nested,
    awayFrom: props.place?.team.awayFrom ?? null,
  };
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
        NukoBotRow.nukoBotRowClass(props.tile, contact, nested), // nuko:
        "relative", // nuko: for the tree lines
        speaks && "py-1",
        props.isActive
          ? "bg-sidebar-row-active text-sidebar-foreground"
          : "text-sidebar-foreground hover:bg-sidebar-row-hover",
      )}
      {...(controlsPx === 0 ? {} : { style: { paddingInlineEnd: controlsPx + 4 } })} // nuko:
    >
      {guides}
      {
        // nuko: avatar and name with the time and the start of the last message, or a tile.
        props.ask !== undefined ? (
          <NukoAskingBot {...spoken} ask={props.ask} />
        ) : stopped ? (
          <NukoStoppedBot {...spoken} />
        ) : (
          <Body
            bot={props.bot}
            threadRef={threadRef}
            avatar={avatar}
            status={status}
            handling={props.handling}
            team={props.place?.team} // nuko:
            {...(props.needsYouCount === undefined ? {} : { needsYouCount: props.needsYouCount })}
          />
        )
      }
    </button>
  );
}

function NewBotRow(props: { group: ReactNode /* nuko: a new group beside it */ }) {
  const { scratchEnvironmentId } = useScratchProject();
  const environmentId = scratchEnvironmentId(null);
  const canCreate = useAtomValue(botFilesEnvironment.create.permissionAtom(environmentId));
  // nuko:
  if (environmentId === null || !canCreate)
    return props.group === null ? null : <li>{props.group}</li>;
  return (
    <li className={props.group === null ? undefined : "flex justify-between"} /* nuko: */>
      <button
        type="button"
        onClick={() => openNewBotDialog(environmentId)}
        className={cn(
          ROW_CLASS,
          "h-7 text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
          props.group !== null && "w-auto shrink-0 gap-1.5 pe-1",
        )} // nuko:
      >
        <PlusIcon aria-hidden className="mx-0.5 size-4 shrink-0" />
        <T>New Bot</T>
      </button>
      {props.group /* nuko: */}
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
  // nuko: what each Bot wants from the owner, said in its own row.
  const asks = useBotAsks();
  // nuko: the owner's arrangement, kept on every machine with a Bot. In Bots first the chief leads it;
  // in Classic the Bots that wait on the owner do.
  const { canEdit, leading, teams, arranged, whole, order } = useBotList(bots, asks);
  const { folded, toggleTeam } = useFoldedTeams(); // nuko:
  const conversations = useNukoConversations();
  const needsYou = useSharedNeedsYou(); // nuko:
  const lost = useLostMachines(); // nuko:
  const stopped = conversations
    ? bots.filter(
        (bot) =>
          !lost.has(bot.environmentId) &&
          resolveBotStatus(bot, botWorkersBoard(props.botGroups, botKeyOf(bot))).state ===
            "blocked",
      )
    : [];
  const speaking = new Set([...asks.keys(), ...stopped.map(botKeyOf)]); // nuko:
  // nuko: only the list in reporting order steps Bots in.
  const guides = nukoTreeGuides(arranged.unassigned.map((entry) => entry.depth));
  const guideOf = new Map(arranged.unassigned.map((entry, index) => [entry.key, guides[index]]));
  const renderBot = (
    entry: NukoRosterEntry<EnvironmentThreadShell>,
    tile: boolean,
    place?: NukoTeamPlace, // nuko:
  ) => {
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
        place={place} // nuko:
        needsYouCount={
          conversations && !lost.has(entry.bot.environmentId)
            ? (needsYou?.countByBot.get(entry.key) ?? 0)
            : conversations
              ? 0
              : undefined
        }
        ask={asks.get(entry.key)} // nuko:
        handling={conversations ? nukoHandledApproval(board) : null} // nuko:
        isActive={isActive}
        rename={props.rename}
        onNavigate={props.onNavigate}
        onContextMenu={props.onContextMenu}
      />
    );
    if (!conversations) return row; // nuko:
    // nuko:
    return (
      <NukoTeamRow
        botKey={entry.key}
        bot={entry.bot}
        team={place?.team}
        nested={place?.nested === true}
        onToggleTeam={toggleTeam}
      >
        {row}
      </NukoTeamRow>
    );
  };
  return (
    <NukoBotRoster
      roster={arranged}
      whole={whole} // nuko:
      canEdit={canEdit}
      teams={teams === null ? undefined : { roster: teams, folded }} // nuko:
      speaking={speaking} // nuko: these show even in a folded section
      {...(leading.length === 0
        ? {}
        : {
            pinnedLead: leading.map((bot) => {
              const key = botKeyOf(bot);
              return (
                <li key={key} className="w-full">
                  {renderBot({ bot, key, depth: 0 }, false)}
                </li>
              );
            }),
          })}
      render={{
        bot: renderBot,
        dragged: (bot, team) => (
          <div className="flex items-center gap-2 rounded-lg bg-popover px-2 py-1.5 text-sm text-popover-foreground shadow-lg">
            <BotAvatar
              threadId={bot.id}
              choice={bot.botConfig?.avatar}
              state="idle"
              mood="neutral"
              size={24}
            />
            <span className="max-w-40 truncate font-medium">{bot.title}</span>
            {team.length === 0 ? null : teamFaces(team)}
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
          <NewBotRow group={conversations && canEdit ? <NewGroupButton /> : null} />
          {
            // nuko: a Bot that asks beyond the visible part of the list looks over its edge.
            conversations ? (
              <OutOfSight
                asks={asks}
                stopped={stopped}
                order={order}
                onOpen={(bot) => props.onNavigate(scopeThreadRef(bot.environmentId, bot.id))}
              />
            ) : null
          }
        </>
      }
    />
  );
}
