import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type NukoRoster,
  type NukoRosterGroup,
  nukoArrangeRoster,
  nukoCreateSection,
  nukoDeleteSection,
  nukoEmptySidebarLayout,
  nukoMoveBot,
  nukoMoveSection,
  nukoNewestSidebarLayout,
  nukoRenameSection,
  nukoSectionName,
  nukoSetBotHidden,
  nukoSetSectionCollapsed,
} from "@t3tools/client-runtime/nuko/bot-roster";
import { nukoBotTreeOf } from "@t3tools/client-runtime/nuko/bot-chain";
import {
  nukoHomeOf,
  nukoMoveTeam,
  type NukoTeamRoster,
} from "@t3tools/client-runtime/nuko/bot-teams";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { compareNukoSidebarLayouts, type NukoSidebarLayout } from "@t3tools/contracts/nuko/botChat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react-native";
import { useContext, useEffect } from "react";

import * as Dialog from "../../../components/ui/Dialog";
import { useStableCallback } from "../../../lib/useStableCallback";
import { environmentCatalog } from "../../../connection/catalog";
import { environmentPresentations } from "../../../state/presentation";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { HomeBotRow } from "../../bots/homeBots";
import { useThreadListActions } from "../../home/useThreadListActions";
import { botChatEnvironment } from "../botChat/botChatState";
import { useNukoLayout } from "../layout/nukoLayout";
import {
  nukoLayoutStamp,
  nukoMoveBotToGroup,
  nukoMoveTeamToGroup,
  nukoPhoneTeams,
  nukoSectionOf,
  nukoShownLayout,
} from "./botRoster";

/** Each server's copy of the layout, for the machines in `key`, a JSON array of ids. */
const serverLayoutsAtom = Atom.family((key: string) => {
  const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
  return Atom.make((get) =>
    environmentIds.map((environmentId) =>
      AsyncResult.getOrElse(
        get(botChatEnvironment.sidebarLayout({ environmentId, input: {} })),
        () => null,
      ),
    ),
  ).pipe(Atom.withLabel(`mobile-nuko-sidebar-layouts:${key}`));
});

/** Each server's copy once it has answered; undefined while it has not or cannot (no layout RPC). */
const answeredCopiesAtom = Atom.family((key: string) => {
  const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
  return Atom.make((get) =>
    environmentIds.map((environmentId) => {
      const copy = get(botChatEnvironment.sidebarLayout({ environmentId, input: {} }));
      return AsyncResult.isSuccess(copy) ? copy.value : undefined;
    }),
  ).pipe(Atom.withLabel(`mobile-nuko-sidebar-answered:${key}`));
});

// Repairs in flight, so a server is not sent the same layout twice at once.
const healing = new Set<string>();

/** Whether every server has answered; an edit made before then would replace the owner's layout. */
const layoutsReadyAtom = Atom.family((key: string) => {
  const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
  return Atom.make(
    (get) =>
      // A machine on its first connect attempt is waited for; an offline one cannot answer.
      !environmentIds.some((environmentId) => {
        if (
          !AsyncResult.isInitial(
            get(botChatEnvironment.sidebarLayout({ environmentId, input: {} })),
          )
        ) {
          return false;
        }
        const phase = get(environmentPresentations.connectionPhaseAtom(environmentId));
        return phase === "connecting" || phase === "connected";
      }),
  ).pipe(Atom.withLabel(`mobile-nuko-sidebar-ready:${key}`));
});

/** The machines in `key` this client may write the layout to. */
const writableAtom = Atom.family((key: string) => {
  const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
  return Atom.make((get) =>
    environmentIds.filter((environmentId) =>
      get(botChatEnvironment.setSidebarLayout.permissionAtom(environmentId)),
    ),
  ).pipe(Atom.withLabel(`mobile-nuko-sidebar-writable:${key}`));
});

/** The last edit this phone sent, shown until a server holds it or something newer. */
const localLayoutAtom = Atom.make<NukoSidebarLayout | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-nuko-sidebar-local"),
);

export interface NukoRosterSectionChoice {
  readonly id: string;
  readonly name: string;
}

/** What a Bot's long-press menu can do to where it sits. */
export interface NukoRosterMenu {
  /** the owner's sections, offered as places to move a Bot; empty when this phone cannot write. */
  readonly sections: ReadonlyArray<NukoRosterSectionChoice>;
  readonly sectionOf: (row: HomeBotRow) => string | null;
  readonly pin: (row: HomeBotRow) => void;
  /** Whether this phone may change the layout now. */
  readonly canEdit: boolean;
  readonly isHidden: (row: HomeBotRow) => boolean;
  /** Folds a Bot into Hidden Bots on every device. */
  readonly hide: (row: HomeBotRow) => void;
  /** Shows a Bot hidden on another device in the roster again. */
  readonly unhide: (row: HomeBotRow) => void;
  readonly unpin: (row: HomeBotRow) => void;
  readonly move: (row: HomeBotRow, to: NukoRosterGroup) => void;
  /** Makes a section named `name` with the Bot in it, in one save. */
  readonly moveToNewSection: (row: HomeBotRow, name: string) => void;
}

/** What a section header's long-press menu can do; null when this phone cannot write. */
export interface NukoSectionMenu {
  readonly rename: (sectionId: string, name: string) => void;
  /** Moves a section to the other side of `besideId`, the section shown next to it. */
  readonly move: (sectionId: string, besideId: string) => void;
  /** Its Bots go back to the list outside any section. */
  readonly remove: (sectionId: string) => void;
  readonly create: (name: string) => void;
}

export interface NukoBotRosterView {
  readonly roster: NukoRoster<HomeBotRow>;
  readonly teams: NukoTeamRoster<HomeBotRow> | null;
  readonly lead: HomeBotRow | null;
  readonly menu: NukoRosterMenu;
  readonly setCollapsed: ((sectionId: string, collapsed: boolean) => void) | null;
  readonly sectionMenu: NukoSectionMenu | null;
}

const newSectionId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const sortPinnedRows = (rows: ReadonlyArray<HomeBotRow>) => {
  const byBot = new Map(rows.map((row) => [row.bot, row]));
  return sortPinnedThreadsByOrderKey(rows.map((row) => row.bot)).flatMap((bot) => {
    const row = byBot.get(bot);
    return row === undefined ? [] : [row];
  });
};

function useShownLayout() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const environmentsKey = JSON.stringify([...enabledEnvironmentIds(catalog)].sort());
  const servers = useAtomValue(serverLayoutsAtom(environmentsKey));
  const local = useAtomValue(localLayoutAtom);
  return { environmentsKey, layout: nukoShownLayout(nukoNewestSidebarLayout(servers), local) };
}

export function useNukoBotOrder(
  bots: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<string> {
  const { layout } = useShownLayout();
  const keyOf = (bot: EnvironmentThreadShell) =>
    scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id));
  const { lead, teams } = nukoPhoneTeams({
    tree: nukoBotTreeOf(bots),
    layout,
    keyOf,
    isChief: (bot) => bot.botConfig?.chief === true,
    isPinned: (bot) => bot.pinnedAt != null,
    sortPinned: sortPinnedThreadsByOrderKey,
  });
  return [
    ...(lead === null ? [] : [keyOf(lead)]),
    ...[
      ...teams.pinned,
      ...teams.sections.flatMap((section) => section.entries),
      ...teams.unassigned,
      ...teams.hidden,
    ].map((entry) => entry.key),
  ];
}

const NOBODY: ReadonlySet<string> = new Set();

/**
 * The Bot roster as the owner arranged it on any of his machines, and the edits a long press makes.
 * Every machine keeps a copy of the layout, so an edit goes to each of them.
 */
export function useNukoBotRoster(
  rows: ReadonlyArray<HomeBotRow>,
  apart: ReadonlySet<string> = NOBODY,
): NukoBotRosterView {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  // Every machine this phone uses keeps a copy; one still listing its Bots may hold the newest.
  const { environmentsKey, layout } = useShownLayout();
  const writable = useAtomValue(writableAtom(environmentsKey));
  const ready = useAtomValue(layoutsReadyAtom(environmentsKey));
  const answered = useAtomValue(answeredCopiesAtom(environmentsKey));
  // A server that missed an edit while away gets the newest layout when it answers again, so a
  // client that reaches only that server sees the owner's arrangement too.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- copies the newest layout to servers that missed an edit while away
  useEffect(() => {
    const newest = nukoNewestSidebarLayout(answered.map((copy) => copy ?? null));
    if (newest === null) return;
    const environmentIds = JSON.parse(environmentsKey) as ReadonlyArray<EnvironmentId>;
    environmentIds.forEach((environmentId, index) => {
      const copy = answered[index];
      if (copy === undefined || !writable.includes(environmentId)) return;
      if (copy !== null && compareNukoSidebarLayouts(copy, newest) >= 0) return;
      const attempt = `${environmentId}@${newest.updatedAt}`;
      if (healing.has(attempt)) return;
      healing.add(attempt);
      void runAtomCommand(
        registry,
        botChatEnvironment.setSidebarLayout,
        { environmentId, input: newest },
        { label: "copy sidebar layout", reportFailure: false },
      ).then(() => healing.delete(attempt));
    });
  }, [answered, writable, environmentsKey, registry]);
  const groups = useNukoLayout().layout === "conversations";
  const arrangement = {
    tree: rows.map((row) => ({ bot: row, depth: row.nuko?.depth ?? 0 })),
    layout,
    keyOf: (row: HomeBotRow) => row.key,
    isPinned: (row: HomeBotRow) => row.bot.pinnedAt != null,
    sortPinned: sortPinnedRows,
  };
  const { lead, teams } = groups
    ? nukoPhoneTeams({ ...arrangement, isChief: (row) => row.bot.botConfig?.chief === true })
    : { lead: null, teams: null };
  const whole = teams ?? nukoArrangeRoster(arrangement);
  const roster =
    teams ??
    nukoArrangeRoster({
      ...arrangement,
      tree: arrangement.tree.filter(({ bot }) => !apart.has(bot.key)),
    });
  const setLayout = useAtomCommand(botChatEnvironment.setSidebarLayout, { reportFailure: false });
  const { pinThread, unpinThread } = useThreadListActions();

  const write = useStableCallback(async (next: NukoSidebarLayout, failure: string) => {
    registry.set(localLayoutAtom, next);
    const results = await Promise.all(
      writable.map((environmentId) => setLayout({ environmentId, input: next })),
    );
    // A server that holds a newer layout keeps it and returns it: this edit did not land there.
    if (
      results.some((r) => r._tag === "Success" && compareNukoSidebarLayouts(r.value, next) === 0)
    ) {
      return true;
    }
    if (registry.get(localLayoutAtom) === next) registry.set(localLayoutAtom, null);
    Dialog.alert(failure, m(msg("Try again in a moment.")));
    return false;
  });

  const move = useStableCallback((row: HomeBotRow, to: NukoRosterGroup) => {
    const place = { layout, key: row.key, to, now: new Date() };
    const next =
      teams === null
        ? nukoMoveBotToGroup({ ...place, roster: whole })
        : nukoMoveTeamToGroup({ ...place, teams });
    void write(next, m(msg("Could not move the Bot"))).then((moved) => {
      // A pinned Bot would stay in the pinned row, so moving it unpins it.
      if (moved && row.bot.pinnedAt != null) void unpinThread(row.bot);
    });
  });

  const unhide = useStableCallback((row: HomeBotRow) => {
    const stamp = nukoLayoutStamp(new Date(), layout);
    void write(
      nukoSetBotHidden(layout ?? nukoEmptySidebarLayout(stamp), row.key, false, stamp),
      m(msg("Could not show the Bot")),
    );
  });

  const hide = useStableCallback((row: HomeBotRow) => {
    const stamp = nukoLayoutStamp(new Date(), layout);
    void write(
      nukoSetBotHidden(layout ?? nukoEmptySidebarLayout(stamp), row.key, true, stamp),
      m(msg("Could not hide the Bot")),
    );
  });

  const moveToNewSection = useStableCallback((row: HomeBotRow, typed: string) => {
    const name = nukoSectionName(typed);
    if (name === null) return;
    const stamp = nukoLayoutStamp(new Date(), layout);
    const id = newSectionId();
    // One save makes the section with the Bot in it, so a failed save leaves no empty section.
    const made = nukoCreateSection(layout ?? nukoEmptySidebarLayout(stamp), { id, name }, stamp);
    const to = { kind: "section", id } as const;
    const next =
      teams === null
        ? nukoMoveBot(made, { key: row.key, to, index: 0, shown: [] }, stamp)
        : nukoMoveTeam(made, teams, { key: row.key, to, beside: null }, stamp);
    void write(next, m(msg("Could not move the Bot"))).then((moved) => {
      if (moved && row.bot.pinnedAt != null) void unpinThread(row.bot);
    });
  });

  const createSection = useStableCallback((typed: string) => {
    const name = nukoSectionName(typed);
    if (name === null) return;
    const stamp = nukoLayoutStamp(new Date(), layout);
    void write(
      nukoCreateSection(
        layout ?? nukoEmptySidebarLayout(stamp),
        { id: newSectionId(), name },
        stamp,
      ),
      m(msg("Could not make the group")),
    );
  });

  const renameSection = useStableCallback((sectionId: string, typed: string) => {
    const name = nukoSectionName(typed);
    if (layout === null || name === null) return;
    const stamp = nukoLayoutStamp(new Date(), layout);
    void write(
      nukoRenameSection(layout, sectionId, name, stamp),
      groups ? m(msg("Could not rename the group")) : m(msg("Could not rename the section")),
    );
  });

  const moveSection = useStableCallback((sectionId: string, besideId: string) => {
    if (layout === null) return;
    // Empty sections are not shown, so the neighbour on screen may be several slots away.
    const index = (id: string) => layout.sections.findIndex((section) => section.id === id);
    const stamp = nukoLayoutStamp(new Date(), layout);
    const next = nukoMoveSection(layout, sectionId, index(besideId) - index(sectionId), stamp);
    if (next !== layout) {
      void write(
        next,
        groups ? m(msg("Could not move the group")) : m(msg("Could not move the section")),
      );
    }
  });

  const removeSection = useStableCallback((sectionId: string) => {
    if (layout === null) return;
    const stamp = nukoLayoutStamp(new Date(), layout);
    void write(
      nukoDeleteSection(layout, sectionId, stamp),
      groups ? m(msg("Could not delete the group")) : m(msg("Could not delete the section")),
    );
  });

  const setCollapsed = useStableCallback((sectionId: string, collapsed: boolean) => {
    if (layout === null) return;
    const stamp = nukoLayoutStamp(new Date(), layout);
    void write(
      nukoSetSectionCollapsed(layout, sectionId, collapsed, stamp),
      groups ? m(msg("Could not change the group")) : m(msg("Could not change the section")),
    );
  });

  const canWrite = writable.length > 0 && ready;
  return {
    roster,
    teams,
    lead,
    menu: {
      sections: canWrite
        ? (layout?.sections ?? []).map((section) => ({ id: section.id, name: section.name }))
        : [],
      sectionOf: (row) =>
        teams === null ? nukoSectionOf(layout, row.key) : nukoHomeOf(teams, row.key),
      canEdit: canWrite,
      isHidden: (row) => layout?.hidden.includes(row.key) === true,
      hide,
      unhide,
      pin: (row) => void pinThread(row.bot),
      unpin: (row) => void unpinThread(row.bot),
      move,
      moveToNewSection,
    },
    setCollapsed: canWrite ? setCollapsed : null,
    sectionMenu: canWrite
      ? {
          rename: renameSection,
          move: moveSection,
          remove: removeSection,
          create: createSection,
        }
      : null,
  };
}
