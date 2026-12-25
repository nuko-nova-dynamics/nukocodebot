import { useAtomValue } from "@effect/atom-react";
import {
  nukoCreateSection,
  nukoEmptySidebarLayout,
  nukoNewestSidebarLayout,
} from "@t3tools/client-runtime/nuko/bot-roster";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { compareNukoSidebarLayouts, type NukoSidebarLayout } from "@t3tools/contracts/nuko/botChat";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";

import { toastManager } from "~/components/ui/toast";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { readLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { environmentPresentations } from "~/state/presentation";
import { environmentCatalog } from "~/connection/catalog";
import { nukoConversationsNow } from "~/nuko/layout/nukoLayout";
import { nukoStartSectionRename } from "./sectionRename";
import { botChatEnvironment } from "./state";

/**
 * Every machine this client uses keeps a copy of the layout, not only those whose Bots have
 * loaded: a machine still listing its Bots may hold the newest copy.
 */
const layoutEnvironmentsKeyAtom = Atom.make((get) =>
  environmentIdsKey(
    [...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))].toSorted(),
  ),
);

const copiesAtom = environmentAtomList("web-nuko-sidebar-layout", (environmentId) =>
  botChatEnvironment.sidebarLayout({ environmentId, input: {} }),
);

const editableAtom = environmentAtomList("web-nuko-sidebar-layout-editable", (environmentId) =>
  botChatEnvironment.setSidebarLayout.permissionAtom(environmentId),
);

// the owner's latest edit shows at once and stays until a server copy at least as new arrives.
const pendingAtom = Atom.make<NukoSidebarLayout | null>(null).pipe(Atom.keepAlive);

const layoutAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    nukoNewestSidebarLayout([
      ...get(copiesAtom(key)).map((copy) => AsyncResult.getOrElse(copy, () => null)),
      get(pendingAtom),
    ]),
  ),
);

// An edit made before every reachable server answered would start from nothing and replace
// the owner's layout there. A machine still on its first connect attempt is waited for; one that is
// offline or failing cannot answer, so it does not hold edits back.
const readyAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    get(copiesAtom(key)).every((copy, index) => {
      if (!AsyncResult.isInitial(copy)) return true;
      const phase = get(
        environmentPresentations.connectionPhaseAtom(key.split("\n")[index] as EnvironmentId),
      );
      return phase !== "connecting" && phase !== "connected";
    }),
  ),
);

export function useNukoSidebarLayout(): {
  readonly layout: NukoSidebarLayout | null;
  readonly canEdit: boolean;
} {
  const key = useAtomValue(layoutEnvironmentsKeyAtom);
  const permitted = useAtomValue(editableAtom(key));
  const editable = permitted.some(Boolean);
  const ready = useAtomValue(readyAtom(key));
  const copies = useAtomValue(copiesAtom(key));
  // A server that was away while the owner rearranged gets the newest layout when it is back. Each
  // copy a server sends is checked again, so a failed repair is retried on its next copy.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- copies the newest layout to servers that missed an edit while away
  useEffect(() => {
    if (key === "") return;
    const layouts = copies.map((copy) => AsyncResult.getOrElse(copy, () => null));
    const newest = nukoNewestSidebarLayout(layouts);
    if (newest === null) return;
    key.split("\n").forEach((environmentId, index) => {
      const copy = copies[index];
      if (permitted[index] !== true || copy === undefined || !AsyncResult.isSuccess(copy)) return;
      if (copy.value !== null && compareNukoSidebarLayouts(copy.value, newest) >= 0) return;
      const attempt = `${environmentId}@${newest.updatedAt}`;
      if (healing.has(attempt)) return;
      healing.add(attempt);
      void runAtomCommand(
        appAtomRegistry,
        botChatEnvironment.setSidebarLayout,
        { environmentId: environmentId as EnvironmentId, input: newest },
        { label: "copy sidebar layout", reportFailure: false },
      ).then(() => healing.delete(attempt));
    });
  }, [copies, permitted, key]);
  return { layout: useAtomValue(layoutAtom(key)), canEdit: editable && ready };
}

const healing = new Set<string>();

const layoutEnvironmentsKey = () => appAtomRegistry.get(layoutEnvironmentsKeyAtom);
const layoutEnvironmentIds = (key: string) =>
  key === "" ? [] : (key.split("\n") as EnvironmentId[]);

/** The layout the roster shows now, read outside React (menus). */
export function nukoCurrentSidebarLayout(): NukoSidebarLayout | null {
  return appAtomRegistry.get(layoutAtom(layoutEnvironmentsKey()));
}

/** The layout the roster shows, for code outside React that follows its changes. */
export const nukoSidebarLayoutAtom = Atom.make((get) =>
  get(layoutAtom(get(layoutEnvironmentsKeyAtom))),
);

/** Whether this client may change the layout now: a server it can write has answered. */
export function nukoCanEditSidebarLayout(): boolean {
  const key = layoutEnvironmentsKey();
  return (
    appAtomRegistry.get(readyAtom(key)) && appAtomRegistry.get(editableAtom(key)).some(Boolean)
  );
}

/** A later time than the layout's, even when this device's clock runs behind the last editor's. */
function nextUpdatedAt(layout: NukoSidebarLayout | null): string {
  const now = Date.now();
  const last = layout === null ? Number.NaN : Date.parse(layout.updatedAt);
  return new Date(Number.isNaN(last) || now > last ? now : last + 1).toISOString();
}

/**
 * Applies an edit to the current layout and saves it on every machine with a Bot that this client
 * may change. The edit shows at once; if no machine takes it, it is dropped and the owner is told.
 * Resolves to whether a machine kept it.
 */
export function nukoEditSidebarLayout(
  edit: (layout: NukoSidebarLayout, now: string) => NukoSidebarLayout,
): Promise<boolean> {
  const key = layoutEnvironmentsKey();
  const environmentIds = layoutEnvironmentIds(key);
  if (!appAtomRegistry.get(readyAtom(key))) {
    void getMessages().then((m) =>
      toastManager.add({ type: "error", title: m(msg("The Bot sidebar is still loading")) }),
    );
    return Promise.resolve(false);
  }
  const current = appAtomRegistry.get(layoutAtom(key));
  const now = nextUpdatedAt(current);
  const next = edit(current ?? nukoEmptySidebarLayout(now), now);
  const editable = appAtomRegistry.get(editableAtom(key));
  const targets = environmentIds.filter((_, index) => editable[index] === true);
  appAtomRegistry.set(pendingAtom, next);
  return Promise.all(
    targets.map((environmentId) =>
      runAtomCommand(
        appAtomRegistry,
        botChatEnvironment.setSidebarLayout,
        { environmentId, input: next },
        { label: "save sidebar layout", reportFailure: false },
      ),
    ),
  ).then(async (results) => {
    // A newer layout from another device wins on the server; this edit did not land then.
    if (
      results.some((r) => r._tag === "Success" && compareNukoSidebarLayouts(r.value, next) === 0)
    ) {
      return true;
    }
    if (appAtomRegistry.get(pendingAtom) === next) appAtomRegistry.set(pendingAtom, null);
    const m = await getMessages();
    toastManager.add({ type: "error", title: m(msg("Could not save the Bot sidebar")) });
    return false;
  });
}

/** Right-click on blank sidebar space: make a section, named as the owner types it. */
export async function nukoSidebarBlankContextMenu(event: React.MouseEvent): Promise<void> {
  // A row, heading or control already handled it, or owns the click.
  if (event.defaultPrevented) return;
  if (
    event.target instanceof Element &&
    event.target.closest("button, a, input, textarea, [role=button]")
  ) {
    return;
  }
  if (!nukoCanEditSidebarLayout()) return;
  event.preventDefault();
  const api = readLocalApi();
  if (!api) return;
  const m = await getMessages();
  const groups = nukoConversationsNow();
  const picked = await api.contextMenu.show(
    [
      {
        id: "create-section",
        label: groups ? m(msg("New group")) : m(msg("Create section")),
        icon: "folder-plus",
      },
    ],
    { x: event.clientX, y: event.clientY },
    contextMenuSourceOf(event),
  );
  if (picked === "create-section") {
    void nukoCreateSectionAndRename(groups ? m(msg("New group")) : m(msg("New section")));
  }
}

/** Ids only need to differ between the owner's sections; a remote browser may lack crypto.randomUUID. */
export function nukoNewSectionId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Adds an empty section at the end and opens its name for typing. Resolves to its id. */
export async function nukoCreateSectionAndRename(name: string): Promise<string | null> {
  const id = nukoNewSectionId();
  const saved = await nukoEditSidebarLayout((current, now) =>
    nukoCreateSection(current, { id, name }, now),
  );
  // The pending copy shows the section at once; rename it while the save completes.
  nukoStartSectionRename(saved ? id : null);
  return saved ? id : null;
}
