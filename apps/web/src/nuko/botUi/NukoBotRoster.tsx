import {
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  type DragOverEvent,
  DragOverlay,
  PointerSensor,
  pointerWithin,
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
import { planPinnedReorder } from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  NUKO_SIDEBAR_SECTION_NAME_MAX,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { nukoMoveBotThenUnpin } from "./botMenu";
import { nukoStartSectionRename, useNukoRenamingSection } from "./sectionRename";
import { nukoCreateSectionAndRename, nukoEditSidebarLayout } from "./sidebarLayout";

type Bot = EnvironmentThreadShell;
type Entry = NukoRosterEntry<Bot>;

const PINNED = "pinned";
const UNASSIGNED = "unassigned";
const CONTAINER_PREFIX = "container:";
const sectionContainer = (id: string) => `section:${id}`;

export interface NukoRosterRender {
  /** A Bot as a row or, pinned, as a tile; its own button, without the list item. */
  readonly bot: (entry: Entry, tile: boolean) => ReactNode;
  /** The Bot under the pointer while it is dragged. */
  readonly dragged: (bot: Bot) => ReactNode;
}

/** A Bot, in a list or the pinned row, that can be dragged to another place. */
function SortableBot(props: {
  id: string;
  environmentId: EnvironmentId;
  container: string;
  tile: boolean;
  dropBefore: boolean;
  reduceMotion: boolean;
  disabled: boolean;
  children: ReactNode;
}) {
  // Moving a Bot can pin or unpin it, which its own machine must allow.
  const canChangeThreads = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const { setNodeRef, transform, transition, isDragging, attributes, listeners } = useSortable({
    id: props.id,
    data: { container: props.container },
    disabled: props.disabled || !canChangeThreads,
    ...(props.reduceMotion ? { transition: null } : {}),
  });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "relative",
        isDragging && "opacity-40",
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
        "rounded-lg",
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
  canEdit: boolean;
  onRename: (name: string) => void;
}) {
  const gt = useGT();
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
      aria-label={gt("Section name")}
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
 * The Bot roster as Julio arranged it: pinned Bots as tiles, his sections, the rest, and the Bots
 * he hid. Bots are dragged between and within them; a right-click on empty space makes a section.
 */
export function NukoBotRoster(props: {
  roster: NukoRoster<Bot>;
  canEdit: boolean;
  render: NukoRosterRender;
  /** Rows after the list (standby copies, New Bot). */
  footer: ReactNode;
}) {
  const gt = useGT();
  const { roster, canEdit } = props;
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const { pinThread, reorderPinnedThread } = useThreadActions();
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [drop, setDrop] = useState<Drop>(null);
  const [showHidden, setShowHidden] = useState(false);
  const renamingId = useNukoRenamingSection();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const containers = new Map<string, ReadonlyArray<Entry>>([
    [PINNED, roster.pinned],
    ...roster.sections.map((section) => [sectionContainer(section.id), section.entries] as const),
    [UNASSIGNED, roster.unassigned],
  ]);
  const containerOf = new Map<string, string>();
  for (const [container, entries] of containers) {
    for (const entry of entries) containerOf.set(entry.key, container);
  }
  const entryOf = (key: string) =>
    [...containers.values()].flat().find((entry) => entry.key === key);
  const activeEntry = activeKey === null ? undefined : entryOf(activeKey);
  const activeContainer = activeKey === null ? undefined : containerOf.get(activeKey);

  const rosterRef = useRef<HTMLDivElement>(null);
  // Found once per drag; the pointer moves many times.
  const viewportRef = useRef<HTMLElement | null>(null);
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
    return bots.length > 0 ? bots : hits;
  };

  const target = (overId: string): Drop => {
    if (overId.startsWith(CONTAINER_PREFIX)) {
      return { container: overId.slice(CONTAINER_PREFIX.length), before: null };
    }
    const container = containerOf.get(overId);
    return container === undefined ? null : { container, before: overId };
  };

  const onDragOver = (event: DragOverEvent) =>
    setDrop(event.over === null ? null : target(String(event.over.id)));

  const commit = (key: string, to: string, index: number) => {
    const entry = entryOf(key);
    const from = containerOf.get(key);
    if (entry === undefined || from === undefined) return;
    if (to === PINNED) {
      const pinned = roster.pinned.map((item) => item.key).filter((k) => k !== key);
      const ordered = [...pinned.slice(0, index), key, ...pinned.slice(index)];
      const keysById = new Map<string, string | null>(
        roster.pinned.map((item) => [item.key, item.bot.pinOrderKey ?? null]),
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
    setActiveKey(null);
    setDrop(null);
    const key = String(event.active.id);
    const from = containerOf.get(key);
    const to = event.over === null ? null : target(String(event.over.id));
    if (from === undefined || to === null) return;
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
      { id: "rename", label: gt("Rename section"), icon: "pencil" },
      { id: "create", label: gt("Create section"), icon: "folder-plus" },
      {
        id: "delete",
        label: gt("Delete section"),
        icon: "trash",
        destructive: true,
        separatorBefore: true,
      },
    ]);
    if (picked === "rename") nukoStartSectionRename(sectionId);
    if (picked === "create") void nukoCreateSectionAndRename(gt("New section"));
    if (picked === "delete") {
      void nukoEditSidebarLayout((current, now) => nukoDeleteSection(current, sectionId, now));
    }
  };

  const crossDrop = (container: string) =>
    activeKey !== null && drop?.container === container && activeContainer !== container;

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
          environmentId={entry.bot.environmentId}
          disabled={!canEdit}
        >
          {props.render.bot(entry, tile)}
        </SortableBot>
      ))}
    </SortableContext>
  );

  const hasSections = roster.sections.length > 0;
  const nameOf = (id: string | number) => entryOf(String(id))?.bot.title ?? "";
  const placeOf = (id: string | number) => {
    const drop = target(String(id));
    if (drop === null) return "";
    if (drop.container === PINNED) return gt("Pinned Bots");
    if (drop.container === UNASSIGNED) return gt("Unassigned", { $context: "Bots in no section" });
    return (
      roster.sections.find((section) => sectionContainer(section.id) === drop.container)?.name ?? ""
    );
  };
  // Screen readers hear the Bot's name and where it goes, not its internal id.
  const announcements = {
    onDragStart: ({ active }: { active: { id: string | number } }) =>
      gt("Picked up {name}", { name: nameOf(active.id) }),
    onDragOver: ({
      active,
      over,
    }: {
      active: { id: string | number };
      over: { id: string | number } | null;
    }) =>
      over === null
        ? undefined
        : gt("{name} is over {place}", { name: nameOf(active.id), place: placeOf(over.id) }),
    onDragEnd: ({
      active,
      over,
    }: {
      active: { id: string | number };
      over: { id: string | number } | null;
    }) =>
      over === null
        ? gt("{name} was dropped where it started", { name: nameOf(active.id) })
        : gt("{name} was moved to {place}", { name: nameOf(active.id), place: placeOf(over.id) }),
    onDragCancel: ({ active }: { active: { id: string | number } }) =>
      gt("Moving {name} was cancelled", { name: nameOf(active.id) }),
  };
  return (
    <div
      ref={rosterRef}
      // Tree lines follow the saved order, so they hide while a drag previews another.
      data-dragging-bot={activeKey === null ? undefined : ""}
      className="mb-2 flex flex-col gap-1 pb-2"
    >
      <DndContext
        sensors={sensors}
        collisionDetection={collision}
        accessibility={{ announcements }}
        onDragStart={(event) => {
          viewportRef.current = scrollViewportOf(rosterRef.current);
          setActiveKey(String(event.active.id));
        }}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
        onDragCancel={() => {
          setActiveKey(null);
          setDrop(null);
        }}
      >
        {roster.pinned.length > 0 || activeKey !== null ? (
          <DropList container={PINNED} tile label={gt("Pinned Bots")} highlight={crossDrop(PINNED)}>
            {roster.pinned.length === 0 ? (
              <li className="w-full rounded-lg border border-dashed border-sidebar-border px-2 py-3 text-center text-2xs text-sidebar-muted-foreground">
                <T>Drop here to pin</T>
              </li>
            ) : (
              list(PINNED, roster.pinned, true)
            )}
          </DropList>
        ) : null}
        {roster.sections.map((section) => {
          const container = sectionContainer(section.id);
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
                {canEdit && section.collapsed ? null : section.entries.length === 0 ? (
                  <EmptyDrop />
                ) : (
                  list(container, section.entries)
                )}
              </DropList>
            </section>
          );
        })}
        <section aria-label={gt("Bots")}>
          {hasSections ? (
            <GroupHeading
              label={
                <span className="truncate">
                  {gt("Unassigned", { $context: "Bots in no section" })}
                </span>
              }
            />
          ) : null}
          <DropList container={UNASSIGNED} label={gt("Bots")} highlight={crossDrop(UNASSIGNED)}>
            {hasSections && roster.unassigned.length === 0 ? <EmptyDrop /> : null}
            {list(UNASSIGNED, roster.unassigned)}
            {props.footer}
          </DropList>
        </section>
        <DragOverlay dropAnimation={reduceMotion ? null : undefined}>
          {activeEntry === undefined ? null : props.render.dragged(activeEntry.bot)}
        </DragOverlay>
      </DndContext>
      {roster.hidden.length === 0 ? null : (
        <section aria-label={gt("Hidden Bots")}>
          <GroupHeading
            label={<span className="truncate">{gt("Hidden Bots")}</span>}
            collapsed={!showHidden}
            count={roster.hidden.length}
            onToggle={() => setShowHidden(!showHidden)}
          />
          {showHidden ? (
            <ul className="flex flex-col gap-px opacity-70">
              {roster.hidden.map((entry) => (
                <li key={entry.key}>{props.render.bot(entry, false)}</li>
              ))}
            </ul>
          ) : null}
        </section>
      )}
    </div>
  );
}
