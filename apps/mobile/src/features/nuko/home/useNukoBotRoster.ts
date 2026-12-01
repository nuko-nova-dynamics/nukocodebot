import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type NukoRoster,
  type NukoRosterGroup,
  nukoArrangeRoster,
  nukoEmptySidebarLayout,
  nukoNewestSidebarLayout,
  nukoSetBotHidden,
  nukoSetSectionCollapsed,
} from "@t3tools/client-runtime/nuko/bot-roster";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort";
import {
  compareNukoSidebarLayouts,
  type EnvironmentId,
  type NukoSidebarLayout,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react-native";
import { useContext, useEffect } from "react";

import * as Dialog from "../../../components/ui/Dialog";
import { m } from "../../../i18n/messages";
import { useStableCallback } from "../../../lib/useStableCallback";
import { environmentCatalog } from "../../../connection/catalog";
import { environmentPresentations } from "../../../state/presentation";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { HomeBotRow } from "../../bots/homeBots";
import { useThreadListActions } from "../../home/useThreadListActions";
import { botChatEnvironment } from "../botChat/botChatState";
import { nukoLayoutStamp, nukoMoveBotToGroup, nukoSectionOf, nukoShownLayout } from "./botRoster";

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

/** Whether every server has answered; an edit made before then would replace Julio's layout. */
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
  /** Julio's sections, offered as places to move a Bot; empty when this phone cannot write. */
  readonly sections: ReadonlyArray<NukoRosterSectionChoice>;
  readonly sectionOf: (row: HomeBotRow) => string | null;
  readonly pin: (row: HomeBotRow) => void;
  /** Whether this phone may change the layout now. */
  readonly canEdit: boolean;
  readonly isHidden: (row: HomeBotRow) => boolean;
  /** Shows a Bot hidden on another device in the roster again. */
  readonly unhide: (row: HomeBotRow) => void;
  readonly unpin: (row: HomeBotRow) => void;
  readonly move: (row: HomeBotRow, to: NukoRosterGroup) => void;
}

export interface NukoBotRosterView {
  readonly roster: NukoRoster<HomeBotRow>;
  readonly menu: NukoRosterMenu;
  readonly setCollapsed: ((sectionId: string, collapsed: boolean) => void) | null;
}

const sortPinnedRows = (rows: ReadonlyArray<HomeBotRow>) => {
  const byBot = new Map(rows.map((row) => [row.bot, row]));
  return sortPinnedThreadsByOrderKey(rows.map((row) => row.bot)).flatMap((bot) => {
    const row = byBot.get(bot);
    return row === undefined ? [] : [row];
  });
};

/**
 * The Bot roster as Julio arranged it on any of his machines, and the edits a long press makes.
 * Every machine keeps a copy of the layout, so an edit goes to each of them.
 */
export function useNukoBotRoster(rows: ReadonlyArray<HomeBotRow>): NukoBotRosterView {
  const registry = useContext(RegistryContext);
  // Every machine this phone uses keeps a copy; one still listing its Bots may hold the newest.
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const environmentsKey = JSON.stringify([...enabledEnvironmentIds(catalog)].sort());
  const servers = useAtomValue(serverLayoutsAtom(environmentsKey));
  const writable = useAtomValue(writableAtom(environmentsKey));
  const ready = useAtomValue(layoutsReadyAtom(environmentsKey));
  const local = useAtomValue(localLayoutAtom);
  const answered = useAtomValue(answeredCopiesAtom(environmentsKey));
  // A server that missed an edit while away gets the newest layout when it answers again, so a
  // client that reaches only that server sees Julio's arrangement too.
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
  const layout = nukoShownLayout(nukoNewestSidebarLayout(servers), local);
  const roster = nukoArrangeRoster({
    tree: rows.map((row) => ({ bot: row, depth: row.nuko?.depth ?? 0 })),
    layout,
    keyOf: (row) => row.key,
    isPinned: (row) => row.bot.pinnedAt != null,
    sortPinned: sortPinnedRows,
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
    const next = nukoMoveBotToGroup({ layout, roster, key: row.key, to, now: new Date() });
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

  const setCollapsed = useStableCallback((sectionId: string, collapsed: boolean) => {
    if (layout === null) return;
    const stamp = nukoLayoutStamp(new Date(), layout);
    void write(
      nukoSetSectionCollapsed(layout, sectionId, collapsed, stamp),
      m(msg("Could not change the section")),
    );
  });

  const canWrite = writable.length > 0 && ready;
  return {
    roster,
    menu: {
      sections: canWrite
        ? (layout?.sections ?? []).map((section) => ({ id: section.id, name: section.name }))
        : [],
      sectionOf: (row) => nukoSectionOf(layout, row.key),
      canEdit: canWrite,
      isHidden: (row) => layout?.hidden.includes(row.key) === true,
      unhide,
      pin: (row) => void pinThread(row.bot),
      unpin: (row) => void unpinThread(row.bot),
      move,
    },
    setCollapsed: canWrite ? setCollapsed : null,
  };
}
