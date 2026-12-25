import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useSyncExternalStore } from "react";

import { useRightPanelStore } from "~/rightPanelStore";

/** A routine a row in a Bot's chat asked its panel to show, until the panel shows it. */
interface Focus {
  readonly botKey: string;
  readonly routineId: ScheduledTaskId;
  readonly at: number;
}

let focus: Focus | null = null;
let focusSeq = 0;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * Opens the Bot's panel on its Activity tab at one routine. Both panel forms are opened, since the
 * chat row cannot tell whether the window shows the panel inline or as a popover.
 */
export function nukoShowRoutine(botRef: ScopedThreadRef, routineId: ScheduledTaskId): void {
  focus = { botKey: scopedThreadKey(botRef), routineId, at: ++focusSeq };
  for (const listener of listeners) listener();
  const store = useRightPanelStore.getState();
  store.setThreadPanelOpen(botRef, "inline", true);
  store.setThreadPanelOpen(botRef, "popover", true);
}

/** Clears a focus request once the panel has handled it, so reopening the panel stays compact. */
export function nukoConsumeRoutineFocus(at: number): void {
  if (focus?.at !== at) return;
  focus = null;
  for (const listener of listeners) listener();
}

/** The routine this Bot's panel was asked to show, or null. */
export function useNukoRoutineFocus(botRef: ScopedThreadRef): Focus | null {
  const key = scopedThreadKey(botRef);
  const current = useSyncExternalStore(
    subscribe,
    () => focus,
    () => null,
  );
  return current?.botKey === key ? current : null;
}
