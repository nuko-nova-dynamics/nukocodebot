import {
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  type DragOverEvent,
  DragOverlay,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  rectSortingStrategy,
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  nukoDeleteSection,
  nukoMoveBot,
  type NukoRoster,
  type NukoRosterEntry,
  nukoRenameSection,
  nukoSectionName,
  nukoSetSectionCollapsed,
} from "@t3tools/client-runtime/nuko/bot-roster";
import {
  nukoMoveTeam,
  type NukoTeam,
  type NukoTeamEntry,
  type NukoTeamRoster,
  nukoTeams,
} from "@t3tools/client-runtime/nuko/bot-teams";
import { planPinnedReorder } from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { NUKO_SIDEBAR_SECTION_NAME_MAX } from "@t3tools/contracts/nuko/botChat";
import { T, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { SidebarPointerSensor } from "~/components/Sidebar.pointer";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag,
} from "~/components/chat/threadContextDrag";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { botKeyOf } from "~/nuko/layout/useNeedsYou";
import { readLocalApi } from "~/localApi";
import { readEnvironmentScope } from "~/state/session";
import { nukoMoveBotThenUnpin } from "./botMenu";
import { nukoStartSectionRename, useNukoRenamingSection } from "./sectionRename";
import { nukoCreateSectionAndRename, nukoEditSidebarLayout } from "./sidebarLayout";
import { NukoTeamBranch, NukoTeamReports } from "./NukoTeamRow";

type Bot = EnvironmentThreadShell;
type Entry = NukoRosterEntry<Bot>;

const PINNED = "pinned";
const UNASSIGNED = "unassigned";
const CONTAINER_PREFIX = "container:";
const sectionContainer = (id: string) => `section:${id}`;

export interface NukoRosterRender {
  /** A Bot as a row or, pinned, as a tile; its own button, without the list item. */
  readonly bot: (entry: Entry, tile: boolean, place?: NukoTeamPlace) => ReactNode;
  /** The Bot under the pointer while it is dragged. */
  readonly dragged: (bot: Bot, team: ReadonlyArray<Bot>) => ReactNode;
}

export interface NukoTeamPlace {
  readonly team: NukoTeam<Bot>;
  readonly nested: boolean;
}

interface Teams {
  readonly roster: NukoTeamRoster<Bot>;
  readonly folded: ReadonlySet<string>;
}

const NOBODY: ReadonlySet<string> = new Set();

/** A Bot, in a list or the pinned row, that can be dragged to another place or into a chat. */
function SortableBot(props: {
  id: string;
  container: string;
  tile: boolean;
  dropBefore: boolean;
  reduceMotion: boolean;
  contextDrag: boolean;
  className?: string;
  children: ReactNode;
}) {
  const { setNodeRef, transform, transition, isDragging, attributes, listeners } = useSortable({
    id: props.id,
    data: { container: props.container },
    ...(props.reduceMotion ? { transition: null } : {}),
  });
  return (
    <li
      ref={setNodeRef}
      style={
        props.contextDrag ? undefined : { transform: CSS.Translate.toString(transform), transition }
      }
      className={cn(
        "relative",
        props.className,
        isDragging && !props.contextDrag && "opacity-40",
        !props.contextDrag &&
          props.dropBefore &&
          (props.tile
            ? "before:absolute before:inset-y-2 before:-left-0.5 before:w-0.5 before:rounded-full before:bg-primary"
            : "before:absolute before:inset-x-2 before:-top-px before:h-0.5 before:rounded-full before:bg-primary"),
      )}
      {...attributes}
      // The row's own button takes focus and clicks; the item only listens for a drag.
      tabIndex={-1}
      role={undefined}
      {...listeners}
    >
      {props.children}
    </li>
  );
}

/** A hidden Bot row: drags out as chat context without participating in roster sorting. */
function DraggableBot(props: { id: string; className?: string; children: ReactNode }) {
  const { setNodeRef, attributes, listeners } = useDraggable({ id: props.id });
  return (
    <li
      ref={setNodeRef}
      className={props.className}
      {...attributes}
      tabIndex={-1}
      role={undefined}
      {...listeners}
    >
      {props.children}
    </li>
  );
}

/** A place Bots can be dropped, even while it shows none. */
function DropList(props: {
  container: string;
  tile?: boolean;
  label: string;
  highlight: boolean;
  children: ReactNode;
}) {
  const { setNodeRef } = useDroppable({ id: CONTAINER_PREFIX + props.container });
  return (
    <ul
      ref={setNodeRef}
      aria-label={props.label}
      className={cn(
        "relative rounded-lg",
        props.tile ? "flex flex-wrap justify-center gap-0.5 pb-1" : "flex flex-col gap-px",
        props.highlight && "bg-sidebar-row-hover/60",
      )}
    >
      {props.children}
    </ul>
  );
}

function SectionName(props: {
  id: string;
  name: string;
  label: string;
  canEdit: boolean;
  onRename: (name: string) => void;
}) {
  const renaming = useNukoRenamingSection() === props.id;
  const [draft, setDraft] = useState<string | null>(null);
  if (!renaming || !props.canEdit) {
    return <span className="min-w-0 flex-1 truncate text-left">{props.name}</span>;
  }
  const value = draft ?? props.name;
  const finish = (save: boolean) => {
    const name = nukoSectionName(value);
    if (save && name !== null && name !== props.name) props.onRename(name);
    setDraft(null);
    nukoStartSectionRename(null);
  };
  return (
    <input
      autoFocus
      onFocus={(event) => event.currentTarget.select()}
      aria-label={props.label}
      maxLength={NUKO_SIDEBAR_SECTION_NAME_MAX}
      value={value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => finish(true)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") finish(true);
        if (event.key === "Escape") finish(false);
      }}
      className="h-5 min-w-0 flex-1 rounded-sm bg-sidebar-row-active px-1 text-2xs font-medium text-sidebar-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
    />
  );
}

/** A heading over a group of Bots; a section's heading folds it and has its own menu. */
function GroupHeading(props: {
  label: ReactNode;
  collapsed?: boolean;
  count?: number;
  onToggle?: () => void;
  onContextMenu?: (event: React.MouseEvent) => void;
}) {
  const content = (
    <>
      {props.onToggle === undefined ? null : (
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
            props.collapsed !== true && "rotate-90",
          )}
        />
      )}
      {props.label}
      {props.collapsed === true && props.count !== undefined && props.count > 0 ? (
        <span className="shrink-0 tabular-nums">{props.count}</span>
      ) : null}
    </>
  );
  const className =
    "flex h-6 w-full min-w-0 items-center gap-1 rounded-md px-2 text-2xs font-medium text-sidebar-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  return props.onToggle === undefined ? (
    <div className={className} onContextMenu={props.onContextMenu}>
      {content}
    </div>
  ) : (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={props.collapsed !== true}
      className={cn(className, "hover:text-sidebar-foreground")}
      onClick={props.onToggle}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          props.onToggle?.();
        }
      }}
      onContextMenu={props.onContextMenu}
    >
      {content}
    </div>
  );
}

function EmptyDrop() {
  return (
    <li className="px-2 py-1.5 text-2xs text-sidebar-muted-foreground/80">
      <T>Drag Bots here</T>
    </li>
  );
}

type Drop = { container: string; before: string | null } | null;

// Read when a drop lands, not while rendering, so it never subscribes a render to the registry.
const canChangeThreads = (bot: Bot | undefined) =>
  bot !== undefined && readEnvironmentScope(bot.environmentId, AuthOrchestrationOperateScope);

/** The nearest ancestor that scrolls the roster: what the user can see of it. */
function scrollViewportOf(element: HTMLElement | null): HTMLElement | null {
  for (let node = element?.parentElement ?? null; node !== null; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

/**
 * The Bot roster as the owner arranged it: pinned Bots as tiles, his sections, the rest, and the Bots
 * he hid. Bots are dragged between and within them; a right-click on empty space makes a section.
 */
export function NukoBotRoster(props: {
  roster: NukoRoster<Bot>;
  whole?: NukoRoster<Bot>;
  canEdit: boolean;
  render: NukoRosterRender;
  /** Rows after the list (standby copies, New Bot). */
  footer: ReactNode;
  /** The Bots ahead of the pinned ones, which never take part in pin reordering. */
  leading?: ReadonlyArray<Bot>;
  teams?: Teams | undefined;
  speaking?: ReadonlySet<string>;
}) {
  const gt = useGT();
  const { roster, whole = roster, canEdit, leading = [], teams, speaking = NOBODY } = props;
  const tiles = teams === undefined;
  const asking = (entries: ReadonlyArray<Entry>) =>
    entries.filter((entry) => speaking.has(entry.key));
  const hiddenAsking = asking(roster.hidden);
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const { pinThread, reorderPinnedThread } = useThreadActions();
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [drop, setDrop] = useState<Drop>(null);
  const [contextDrag, setContextDrag] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const renamingId = useNukoRenamingSection();
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const activeBotRef = useRef<Bot | null>(null);
  const activeCanReorderRef = useRef(false);

  const containers = new Map<string, ReadonlyArray<Entry>>([
    [PINNED, whole.pinned],
    ...whole.sections.map((section) => [sectionContainer(section.id), section.entries] as const),
    [UNASSIGNED, whole.unassigned],
  ]);
  const containerOf = new Map<string, string>();
  for (const [container, entries] of containers) {
    for (const entry of entries) containerOf.set(entry.key, container);
  }
  const ahead = leading.map((bot) => ({ bot, key: botKeyOf(bot), depth: 0 }));
  for (const { key } of ahead) containerOf.delete(key);
  const entryOf = (key: string) =>
    [...containers.values(), whole.hidden, ahead].flat().find((entry) => entry.key === key);
  const teamEntries: ReadonlyArray<NukoTeamEntry<Bot>> =
    teams === undefined
      ? []
      : [
          ...teams.roster.pinned,
          ...teams.roster.sections.flatMap((section) => section.entries),
          ...teams.roster.unassigned,
        ];
  const siblingsOf = (key: string): ReadonlyArray<string> => {
    const entry = teamEntries.find((candidate) => candidate.key === key);
    const container = containerOf.get(key);
    return teamEntries
      .filter(
        (other) =>
          containerOf.get(other.key) === container &&
          other.depth === entry?.depth &&
          (other.depth === 0 || other.manager?.key === entry.manager?.key),
      )
      .map((other) => other.key);
  };
  const isNested = (key: string) =>
    (teamEntries.find((entry) => entry.key === key)?.depth ?? 0) > 0;
  const managerPlaceIn = (key: string, container: string): string | undefined => {
    const manager = teamEntries.find((entry) => entry.key === key)?.manager;
    const place = teamEntries.find((entry) => entry.key === manager?.key);
    if (place === undefined || container === PINNED) return undefined;
    const home = place.home === null ? UNASSIGNED : sectionContainer(place.home);
    return home === container ? containerOf.get(place.key) : undefined;
  };
  const membersOf = (key: string): ReadonlyArray<Bot> => {
    const start = teamEntries.findIndex((entry) => entry.key === key);
    if (start === -1) return [];
    const depth = teamEntries[start]!.depth;
    const rest = teamEntries.slice(start + 1);
    const end = rest.findIndex(
      (entry) => entry.depth <= depth || containerOf.get(entry.key) !== containerOf.get(key),
    );
    return (end === -1 ? rest : rest.slice(0, end)).map((entry) => entry.bot);
  };
  const activeEntry = activeKey === null ? undefined : entryOf(activeKey);
  const activeContainer = activeKey === null ? undefined : containerOf.get(activeKey);

  const rosterRef = useRef<HTMLDivElement>(null);
  // Found once per drag; the pointer moves many times.
  const viewportRef = useRef<HTMLElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the document-level drag sensor if the roster unmounts mid-drag
  useEffect(() => () => dragSensorRef.current?.cancel(), []);
  const pointerOutsideRoster = (point: { x: number; y: number }) => {
    const bounds = rosterRef.current?.getBoundingClientRect();
    return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
  };
  const moveBotContextDrag = (point: { x: number; y: number }) => {
    const bot = activeBotRef.current;
    if (bot === null) return false;
    const asContext = !activeCanReorderRef.current || pointerOutsideRoster(point);
    setContextDrag((current) => (current === asContext ? current : asContext));
    if (!asContext) {
      endThreadContextDrag();
      return false;
    }
    setDrop(null);
    moveThreadContextDrag(point, { title: bot.title.trim() || gt`Thread`, count: 1 });
    return true;
  };
  const dropBotContextDrag = (point: { x: number; y: number }) => {
    const bot = activeBotRef.current;
    if (bot === null) return false;
    const outside = pointerOutsideRoster(point);
    if (activeCanReorderRef.current && !outside) return false;
    if (outside) {
      dropThreadContext(point, [scopeThreadRef(bot.environmentId, bot.id)]);
    }
    return true;
  };
  const sensors = useSensors(
    useSensor(SidebarPointerSensor, {
      distance: 6,
      onAttach: (sensor) => {
        dragSensorRef.current = sensor;
      },
      onFinish: (started) => {
        dragSensorRef.current = null;
        activeBotRef.current = null;
        activeCanReorderRef.current = false;
        endThreadContextDrag();
        if (started) {
          setActiveKey(null);
          setDrop(null);
          setContextDrag(false);
        }
      },
      onMove: moveBotContextDrag,
      onDrop: dropBotContextDrag,
      commitReleasePosition: true,
    }),
  );
  // The Bot under the pointer wins over the list around it; outside every list, nothing does.
  const collision: CollisionDetection = (args) => {
    // A row scrolled out of the sidebar keeps its box, so a pointer outside the visible list
    // (over the fixed header, say) hits nothing.
    const viewport = viewportRef.current?.getBoundingClientRect();
    const pointer = args.pointerCoordinates;
    if (
      viewport !== undefined &&
      pointer !== null &&
      (pointer.y < viewport.top || pointer.y > viewport.bottom)
    ) {
      return [];
    }
    const hits = pointerWithin(args);
    const bots = hits.filter((hit) => !String(hit.id).startsWith(CONTAINER_PREFIX));
    if (teams !== undefined) {
      const key = String(args.active.id);
      const from = containerOf.get(key);
      const siblings = siblingsOf(key);
      const beside = bots.filter((hit) => siblings.includes(String(hit.id)));
      if (beside.length > 0) return beside;
      const list = hits.find((hit) => String(hit.id).startsWith(CONTAINER_PREFIX));
      const container = String(list?.id ?? "").slice(CONTAINER_PREFIX.length);
      if (list !== undefined && container !== from && managerPlaceIn(key, container)) {
        return isNested(key) ? [] : [list];
      }
      const elsewhere = bots.filter(
        (hit) => containerOf.get(String(hit.id)) !== from && !isNested(String(hit.id)),
      );
      if (elsewhere.length > 0) return elsewhere;
      return hits.filter((hit) => {
        const container = String(hit.id).slice(CONTAINER_PREFIX.length);
        return (
          String(hit.id).startsWith(CONTAINER_PREFIX) && (container !== from || !isNested(key))
        );
      });
    }
    return bots.length > 0 ? bots : hits;
  };

  const target = (overId: string): Drop => {
    if (overId.startsWith(CONTAINER_PREFIX)) {
      return { container: overId.slice(CONTAINER_PREFIX.length), before: null };
    }
    const container = containerOf.get(overId);
    return container === undefined ? null : { container, before: overId };
  };

  const onDragOver = (event: DragOverEvent) => {
    const to = event.over === null ? null : target(String(event.over.id));
    const beside = to === null ? undefined : managerPlaceIn(String(event.active.id), to.container);
    setDrop(beside === undefined ? to : { container: beside, before: null });
  };

  const commitTeam = (key: string, from: string, to: NonNullable<Drop>) => {
    const entry = teamEntries.find((candidate) => candidate.key === key);
    if (teams === undefined || entry === undefined) return;
    const siblings = siblingsOf(key);
    const topPins = teams.roster.pinned.filter(({ depth }) => depth === 0).map((row) => row.key);
    if (to.container === PINNED && (from !== PINNED || entry.depth === 0)) {
      const at = to.before === null ? topPins.length : topPins.indexOf(to.before);
      if (to.before !== key) commit(key, PINNED, at);
      return;
    }
    if (to.container === from) {
      const fromIndex = siblings.indexOf(key);
      const toIndex = to.before === null ? siblings.length - 1 : siblings.indexOf(to.before);
      if (toIndex === -1 || toIndex === fromIndex) return;
      const beside = {
        key: siblings[toIndex]!,
        side: toIndex > fromIndex ? ("after" as const) : ("before" as const),
      };
      const home =
        entry.home === null
          ? ({ kind: "unassigned" } as const)
          : ({ kind: "section", id: entry.home } as const);
      void nukoEditSidebarLayout((current, now) =>
        nukoMoveTeam(current, teams.roster, { key, to: home, beside }, now),
      );
      return;
    }
    const target =
      to.container === UNASSIGNED
        ? ({ kind: "unassigned" } as const)
        : ({ kind: "section", id: to.container.slice("section:".length) } as const);
    const beside = to.before === null ? null : { key: to.before, side: "before" as const };
    void nukoMoveBotThenUnpin(entry.bot, (current, now) =>
      nukoMoveTeam(current, teams.roster, { key, to: target, beside }, now),
    );
  };

  const commit = (key: string, to: string, index: number) => {
    const entry = entryOf(key);
    const from = containerOf.get(key);
    if (entry === undefined || from === undefined) return;
    if (to === PINNED) {
      const row = whole.pinned.filter((item) => item.depth === 0);
      const pinned = row.map((item) => item.key).filter((k) => k !== key);
      const ordered = [...pinned.slice(0, index), key, ...pinned.slice(index)];
      const keysById = new Map<string, string | null>(
        row.map((item) => [item.key, item.bot.pinOrderKey ?? null]),
      );
      if (from !== PINNED) keysById.set(key, null);
      const writes = planPinnedReorder({ orderedIds: ordered, keysById, movedId: key });
      // A new order may rewrite other Bots' pins; it is all or nothing.
      if (writes.some((write) => !canChangeThreads(entryOf(write.id)?.bot))) return;
      for (const write of writes) {
        const bot = entryOf(write.id)?.bot;
        if (bot === undefined) continue;
        const writeRef = scopeThreadRef(bot.environmentId, bot.id);
        void (write.id === key && from !== PINNED
          ? pinThread(writeRef, { orderKey: write.orderKey })
          : reorderPinnedThread(writeRef, write.orderKey));
      }
      return;
    }
    const shown = (containers.get(to) ?? []).map((item) => item.key);
    void nukoMoveBotThenUnpin(entry.bot, (current, now) =>
      nukoMoveBot(
        current,
        {
          key,
          to:
            to === UNASSIGNED
              ? { kind: "unassigned" }
              : { kind: "section", id: to.slice("section:".length) },
          index,
          shown,
        },
        now,
      ),
    );
  };

  const onDragEnd = (event: DragEndEvent) => {
    const key = String(event.active.id);
    if (!canEdit || !canChangeThreads(entryOf(key)?.bot)) return;
    const from = containerOf.get(key);
    const to = event.over === null ? null : target(String(event.over.id));
    if (from === undefined || to === null) return;
    if (teams !== undefined) return commitTeam(key, from, to);
    const keys = (containers.get(to.container) ?? []).map((entry) => entry.key);
    if (to.container === from) {
      const fromIndex = keys.indexOf(key);
      const toIndex = to.before === null ? keys.length - 1 : keys.indexOf(to.before);
      if (toIndex === -1 || toIndex === fromIndex) return;
      const moved = arrayMove(keys, fromIndex, toIndex);
      commit(key, to.container, moved.indexOf(key));
      return;
    }
    commit(key, to.container, to.before === null ? keys.length : keys.indexOf(to.before));
  };

  const showMenu = async <Id extends string>(
    event: React.MouseEvent,
    items: ReadonlyArray<{
      id: Id;
      label: string;
      icon?: string;
      destructive?: boolean;
      separatorBefore?: boolean;
    }>,
  ): Promise<Id | null> => {
    event.preventDefault();
    const api = readLocalApi();
    if (api === undefined || api === null) return null;
    return api.contextMenu.show(
      items,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
  };

  const onSectionContextMenu = async (event: React.MouseEvent, sectionId: string) => {
    if (!canEdit) return;
    const picked = await showMenu(event, [
      { id: "rename", label: tiles ? gt`Rename section` : gt`Rename group`, icon: "pencil" },
      { id: "create", label: tiles ? gt`Create section` : gt`New group`, icon: "folder-plus" },
      {
        id: "delete",
        label: tiles ? gt`Delete section` : gt`Delete group`,
        icon: "trash",
        destructive: true,
        separatorBefore: true,
      },
    ]);
    if (picked === "rename") nukoStartSectionRename(sectionId);
    if (picked === "create") {
      void nukoCreateSectionAndRename(tiles ? gt`New section` : gt`New group`);
    }
    if (picked === "delete") {
      void nukoEditSidebarLayout((current, now) => nukoDeleteSection(current, sectionId, now));
    }
  };

  const crossDrop = (container: string) =>
    activeKey !== null &&
    !contextDrag &&
    drop?.container === container &&
    activeContainer !== container;

  const teamList = (
    container: string,
    shown: ReadonlyArray<NukoTeam<Bot>>,
    nested = false,
  ): ReactNode => (
    <SortableContext
      items={shown.map((team) => team.entry.key)}
      strategy={verticalListSortingStrategy}
    >
      {shown.map((team, index) => (
        <SortableBot
          key={team.entry.key}
          id={team.entry.key}
          container={container}
          tile={false}
          dropBefore={crossDrop(container) && drop?.before === team.entry.key}
          reduceMotion={reduceMotion}
          contextDrag={contextDrag}
          {...(nested ? { className: "ps-2" } : {})}
        >
          {nested ? <NukoTeamBranch last={index === shown.length - 1} /> : null}
          {props.render.bot(team.entry, false, { team, nested })}
          {team.reports.length === 0 ? null : (
            <NukoTeamReports nested={nested}>
              {teamList(container, team.reports, true)}
            </NukoTeamReports>
          )}
        </SortableBot>
      ))}
    </SortableContext>
  );

  const shownTeams = (entries: ReadonlyArray<NukoTeamEntry<Bot>>, closed = false) =>
    nukoTeams(entries, { folded: teams?.folded ?? NOBODY, speaking, closed });

  const list = (container: string, entries: ReadonlyArray<Entry>, tile = false) => (
    <SortableContext
      items={entries.map((entry) => entry.key)}
      strategy={tile ? rectSortingStrategy : verticalListSortingStrategy}
    >
      {entries.map((entry) => (
        <SortableBot
          key={entry.key}
          id={entry.key}
          container={container}
          tile={tile}
          dropBefore={crossDrop(container) && drop?.before === entry.key}
          reduceMotion={reduceMotion}
          contextDrag={contextDrag}
        >
          {props.render.bot(entry, tile)}
        </SortableBot>
      ))}
    </SortableContext>
  );

  const hasSections = roster.sections.length > 0;
  const ungrouped = tiles
    ? gt({ context: "Bots in no section" })`Unassigned`
    : gt({ context: "heading: the Bots that are in none of the user's groups" })`Other Bots`;
  const nameOf = (id: string | number) => entryOf(String(id))?.bot.title ?? "";
  const placeOf = (id: string | number) => {
    const drop = target(String(id));
    if (drop === null) return "";
    if (drop.container === PINNED) return gt`Pinned Bots`;
    if (drop.container === UNASSIGNED) return ungrouped;
    return (
      roster.sections.find((section) => sectionContainer(section.id) === drop.container)?.name ?? ""
    );
  };
  // Screen readers hear the Bot's name and where it goes, not its internal id.
  const announcements = {
    onDragStart: ({ active }: { active: { id: string | number } }) =>
      gt`Picked up ${{ name: nameOf(active.id) }}`,
    onDragOver: ({
      active,
      over,
    }: {
      active: { id: string | number };
      over: { id: string | number } | null;
    }) =>
      over === null
        ? undefined
        : gt`${{ name: nameOf(active.id) }} is over ${{ place: placeOf(over.id) }}`,
    onDragEnd: ({
      active,
      over,
    }: {
      active: { id: string | number };
      over: { id: string | number } | null;
    }) =>
      over === null
        ? gt`${{ name: nameOf(active.id) }} was dropped where it started`
        : gt`${{ name: nameOf(active.id) }} was moved to ${{ place: placeOf(over.id) }}`,
    onDragCancel: ({ active }: { active: { id: string | number } }) =>
      gt`Moving ${{ name: nameOf(active.id) }} was cancelled`,
  };
  return (
    <div
      ref={rosterRef}
      // Tree lines follow the saved order, so they hide while a drag previews another.
      data-dragging-bot={activeKey === null || contextDrag ? undefined : ""}
      className="mb-2 flex flex-col gap-1 pb-2"
    >
      <DndContext
        sensors={sensors}
        autoScroll={!contextDrag}
        collisionDetection={collision}
        accessibility={{ announcements }}
        onDragStart={(event) => {
          const key = String(event.active.id);
          const entry = entryOf(key);
          const canReorder = canEdit && containerOf.has(key) && canChangeThreads(entry?.bot);
          activeBotRef.current = entry?.bot ?? null;
          activeCanReorderRef.current = canReorder;
          viewportRef.current = scrollViewportOf(rosterRef.current);
          setActiveKey(key);
          setContextDrag(!canReorder);
        }}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
      >
        {roster.pinned.length > 0 || leading.length > 0 || (activeKey !== null && !contextDrag) ? (
          <DropList
            container={PINNED}
            tile={tiles}
            label={gt`Pinned Bots`}
            highlight={crossDrop(PINNED)}
          >
            {ahead.map((entry) => (
              <DraggableBot key={entry.key} id={entry.key} className="w-full">
                {props.render.bot(entry, false)}
              </DraggableBot>
            ))}
            {roster.pinned.length > 0 ? (
              teams === undefined ? (
                list(PINNED, roster.pinned, tiles)
              ) : (
                teamList(PINNED, shownTeams(teams.roster.pinned))
              )
            ) : activeKey !== null && !contextDrag ? (
              <li
                className={cn(
                  "w-full rounded-lg border border-dashed border-sidebar-border px-2 py-3 text-center text-2xs text-sidebar-muted-foreground",
                  !tiles &&
                    leading.length > 0 &&
                    "absolute inset-0 z-1 flex items-center justify-center bg-popover text-popover-foreground",
                )}
              >
                <T>Drop here to pin</T>
              </li>
            ) : null}
          </DropList>
        ) : null}
        {roster.sections.map((section, index) => {
          const container = sectionContainer(section.id);
          const team = teams?.roster.sections[index];
          const closed = canEdit && section.collapsed;
          const toggle = () =>
            void nukoEditSidebarLayout((current, now) =>
              nukoSetSectionCollapsed(current, section.id, !section.collapsed, now),
            );
          return (
            <section key={section.id} aria-label={section.name}>
              <GroupHeading
                label={
                  <SectionName
                    id={section.id}
                    name={section.name}
                    label={tiles ? gt`Section name` : gt`Group name`}
                    canEdit={canEdit}
                    onRename={(name) =>
                      void nukoEditSidebarLayout((current, now) =>
                        nukoRenameSection(current, section.id, name, now),
                      )
                    }
                  />
                }
                collapsed={canEdit && section.collapsed}
                count={section.entries.length}
                {...(canEdit && renamingId !== section.id ? { onToggle: toggle } : {})}
                onContextMenu={(event) => void onSectionContextMenu(event, section.id)}
              />
              <DropList container={container} label={section.name} highlight={crossDrop(container)}>
                {section.entries.length === 0 && !closed ? (
                  <EmptyDrop />
                ) : team !== undefined ? (
                  teamList(container, shownTeams(team.entries, closed))
                ) : closed ? (
                  list(container, asking(section.entries))
                ) : (
                  list(container, section.entries)
                )}
              </DropList>
            </section>
          );
        })}
        <section aria-label={gt`Bots`}>
          {hasSections ? (
            <GroupHeading label={<span className="truncate">{ungrouped}</span>} />
          ) : null}
          <DropList container={UNASSIGNED} label={gt`Bots`} highlight={crossDrop(UNASSIGNED)}>
            {hasSections && roster.unassigned.length === 0 ? <EmptyDrop /> : null}
            {teams === undefined
              ? list(UNASSIGNED, roster.unassigned)
              : teamList(UNASSIGNED, shownTeams(teams.roster.unassigned))}
            {props.footer}
          </DropList>
        </section>
        {roster.hidden.length === 0 ? null : (
          <section aria-label={gt`Hidden Bots`}>
            <GroupHeading
              label={<span className="truncate">{gt`Hidden Bots`}</span>}
              collapsed={!showHidden}
              count={roster.hidden.length}
              onToggle={() => setShowHidden(!showHidden)}
            />
            {showHidden || hiddenAsking.length > 0 ? (
              <ul className={cn("flex flex-col gap-px", showHidden && "opacity-70")}>
                {teams === undefined
                  ? (showHidden ? roster.hidden : hiddenAsking).map((entry) => (
                      <DraggableBot key={entry.key} id={entry.key}>
                        {props.render.bot(entry, false)}
                      </DraggableBot>
                    ))
                  : shownTeams(teams.roster.hidden, !showHidden).map((team) => (
                      <DraggableBot key={team.entry.key} id={team.entry.key}>
                        {props.render.bot(team.entry, false, { team, nested: false })}
                      </DraggableBot>
                    ))}
              </ul>
            ) : null}
          </section>
        )}
        <DragOverlay dropAnimation={reduceMotion ? null : undefined}>
          {activeEntry === undefined || contextDrag
            ? null
            : props.render.dragged(activeEntry.bot, membersOf(activeEntry.key))}
        </DragOverlay>
      </DndContext>
    </div>
  );
}
