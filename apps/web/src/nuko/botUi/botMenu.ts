import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  nukoCreateSection,
  nukoMoveBot,
  nukoSetBotHidden,
} from "@t3tools/client-runtime/nuko/bot-roster";
import { nukoHomeOf, nukoMoveTeam } from "@t3tools/client-runtime/nuko/bot-teams";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import { getMessages, msg } from "gt-react";

import type { ThreadActionMenuId } from "~/components/threadActionMenu.logic";
import type { MessageResolver } from "~/i18n/messages";
import { nukoConversationsNow } from "~/nuko/layout/nukoLayout";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { threadEnvironment } from "~/state/threads";
import {
  isNukoBoxMenuId,
  type NukoBoxMenuId,
  nukoBoxMenuAction,
  nukoBoxMenuItems,
} from "../boxes/boxMenu";
import { currentBotTeams } from "./botTeamRoster";
import { nukoStartSectionRename } from "./sectionRename";
import {
  nukoCanEditSidebarLayout,
  nukoCurrentSidebarLayout,
  nukoEditSidebarLayout,
  nukoNewSectionId,
} from "./sidebarLayout";

export type NukoBotMenuId =
  | NukoBoxMenuId
  | "nuko-bot:move"
  | "nuko-bot:hide"
  | "nuko-bot:show"
  | "nuko-bot:section-new"
  | "nuko-bot:section-none"
  | `nuko-bot:section:${string}`;

export { nukoSidebarBlankContextMenu } from "./sidebarLayout";

export function isNukoBotMenuId(id: string): id is NukoBotMenuId {
  return id.startsWith("nuko-bot:") || isNukoBoxMenuId(id);
}

interface BotShell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly pinnedAt?: string | null | undefined;
  readonly botConfig?: { readonly messagedAt?: string | undefined } | null | undefined;
  readonly lineage: { readonly parentThreadId: ThreadId | null };
}

const keyOf = (thread: BotShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const sectionOf = (key: string): string | null =>
  nukoConversationsNow()
    ? nukoHomeOf(currentBotTeams(), key)
    : (nukoCurrentSidebarLayout()?.sections.find((section) => section.bots.includes(key))?.id ??
      null);

/**
 * A Bot's right-click menu: what the roster needs first (pin, unread, its section, hide, its id),
 * then what the thread menu already offers a Bot. Other threads keep their menu.
 */
export function nukoBotMenuItems(
  thread: BotShell,
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  options: {
    readonly isPinned: boolean;
    readonly canPin: boolean;
    /** Whether this session may set the thread's instabox switch, which ends every thread's menu. */
    readonly canSwitchBoxes?: boolean;
  },
  m: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId | NukoBotMenuId>> {
  return nukoBoxMenuItems(
    { environmentId: thread.environmentId, scope: "thread", id: thread.id },
    botMenuItems(thread, items, options, m),
    options.canSwitchBoxes === true,
    m,
  );
}

function botMenuItems(
  thread: BotShell,
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  options: { readonly isPinned: boolean; readonly canPin: boolean },
  m: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId | NukoBotMenuId>> {
  if (!nukoIsBot(thread)) return items;
  const key = keyOf(thread);
  const layout = nukoCurrentSidebarLayout();
  const groups = nukoConversationsNow();
  const hidden = layout?.hidden.includes(key) === true;
  const inSection = sectionOf(key);
  // Mark unread and the id move up; the rest of the thread menu follows unchanged.
  const rest = items
    .filter((item) => item.id !== "mark-unread")
    .map((item) =>
      item.children === undefined
        ? item
        : { ...item, children: item.children.filter((child) => child.id !== "copy-thread-id") },
    );
  const top: ReadonlyArray<ContextMenuItem<ThreadActionMenuId | NukoBotMenuId>> = [
    ...(options.canPin
      ? [
          options.isPinned
            ? {
                id: "unpin" as const,
                label: m(msg({ context: "unpin a Bot" })`Unpin`),
                icon: "pin-off",
              }
            : { id: "pin" as const, label: m(msg({ context: "pin a Bot" })`Pin`), icon: "pin" },
        ]
      : []),
    ...(thread.botConfig?.messagedAt === undefined
      ? []
      : [{ id: "mark-unread" as const, label: m(msg("Mark as unread")), icon: "mail-open" }]),
    // Only a client that can save the layout is offered changes to it.
    ...(nukoCanEditSidebarLayout()
      ? [
          // Moving a pinned Bot unpins it, so it needs the pin permission too.
          ...(options.isPinned && !options.canPin
            ? []
            : [
                {
                  id: "nuko-bot:move" as const,
                  label: groups ? m(msg("Move to group")) : m(msg("Move to section")),
                  icon: "folder",
                  children: [
                    ...(layout?.sections ?? []).map((section) => ({
                      id: `nuko-bot:section:${section.id}` as const,
                      label: section.name,
                      checked: inSection === section.id,
                    })),
                    {
                      id: "nuko-bot:section-none" as const,
                      label: groups
                        ? m(
                            msg({
                              context: "a Bot that is in none of the user's groups of Bots",
                            })`No group`,
                          )
                        : m(msg({ context: "Bots in no section" })`Unassigned`),
                      checked: inSection === null,
                      separatorBefore: (layout?.sections.length ?? 0) > 0,
                    },
                    {
                      id: "nuko-bot:section-new" as const,
                      label: groups ? m(msg("New group…")) : m(msg("New section…")),
                      icon: "folder-plus",
                    },
                  ],
                },
              ]),
          hidden
            ? { id: "nuko-bot:show" as const, label: m(msg("Show in sidebar")) }
            : { id: "nuko-bot:hide" as const, label: m(msg("Hide from sidebar")) },
        ]
      : []),
    { id: "copy-thread-id", label: m(msg("Copy conversation ID")), icon: "hash" },
  ];
  return [
    ...top,
    ...rest.map((item, index) => (index === 0 ? { ...item, separatorBefore: true } : item)),
  ];
}

/** Moves the Bot, then unpins it once the move is saved: a pinned Bot shows only in the pinned row. */
export async function nukoMoveBotThenUnpin(
  thread: {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly pinnedAt?: string | null | undefined;
  },
  edit: Parameters<typeof nukoEditSidebarLayout>[0],
): Promise<boolean> {
  const saved = await nukoEditSidebarLayout(edit);
  if (!saved || thread.pinnedAt == null) return saved;
  await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.unpin,
    { environmentId: thread.environmentId, input: { threadId: thread.id } },
    { label: "unpin Bot" },
  );
  return true;
}

function moveToSection(thread: BotShell, to: string | null) {
  const key = keyOf(thread);
  if (nukoConversationsNow()) {
    const teams = currentBotTeams();
    void nukoMoveBotThenUnpin(thread, (current, now) =>
      nukoMoveTeam(
        current,
        teams,
        {
          key,
          to: to === null ? { kind: "unassigned" } : { kind: "section", id: to },
          beside: null,
        },
        now,
      ),
    );
    return;
  }
  void nukoMoveBotThenUnpin(thread, (current, now) =>
    to === null
      ? {
          ...current,
          updatedAt: now,
          sections: current.sections.map((section) => ({
            ...section,
            bots: section.bots.filter((bot) => bot !== key),
          })),
        }
      : nukoMoveBot(
          current,
          {
            key,
            to: { kind: "section", id: to },
            // The end of the section, so every other Bot keeps its place.
            index: Number.MAX_SAFE_INTEGER,
            shown: current.sections.find((section) => section.id === to)?.bots ?? [],
          },
          now,
        ),
  );
}

export function nukoBotMenuAction(thread: BotShell, id: NukoBotMenuId): void {
  if (isNukoBoxMenuId(id)) {
    void nukoBoxMenuAction(
      { environmentId: thread.environmentId, scope: "thread", id: thread.id },
      id,
    );
    return;
  }
  const key = keyOf(thread);
  if (id === "nuko-bot:hide" || id === "nuko-bot:show") {
    void nukoEditSidebarLayout((current, now) =>
      nukoSetBotHidden(current, key, id === "nuko-bot:hide", now),
    );
    return;
  }
  if (id === "nuko-bot:move") return;
  if (id === "nuko-bot:section-none") {
    if (sectionOf(key) !== null || thread.pinnedAt != null) moveToSection(thread, null);
    return;
  }
  if (id === "nuko-bot:section-new") {
    // One write makes the section with the Bot in it, so a failed save leaves no empty section.
    const sectionId = nukoNewSectionId();
    const key = keyOf(thread);
    void getMessages()
      .then((m) =>
        nukoMoveBotThenUnpin(thread, (current, now) => {
          const to = { kind: "section", id: sectionId } as const;
          return nukoConversationsNow()
            ? nukoMoveTeam(
                nukoCreateSection(current, { id: sectionId, name: m(msg("New group")) }, now),
                currentBotTeams(),
                { key, to, beside: null },
                now,
              )
            : nukoMoveBot(
                nukoCreateSection(current, { id: sectionId, name: m(msg("New section")) }, now),
                { key, to, index: 0, shown: [] },
                now,
              );
        }),
      )
      .then((saved) => {
        if (saved) nukoStartSectionRename(sectionId);
      });
    return;
  }
  moveToSection(thread, id.slice("nuko-bot:section:".length));
}
