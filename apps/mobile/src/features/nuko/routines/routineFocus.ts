import type { EnvironmentId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { nukoIsBot, type NukoBotCandidate } from "@t3tools/contracts/nuko";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useEffect, useEffectEvent, useSyncExternalStore } from "react";
import type { ScrollViewInstance } from "react-native";

/** A routine a row in a Bot's chat asked the Bot's page to show. */
interface Focus {
  readonly botKey: string;
  readonly routineId: ScheduledTaskId | null;
  readonly at: number;
}

let focus: Focus | null = null;
// The request the Bot's page last scrolled to, so reopening the page later does not scroll again.
let scrolledAt: number | null = null;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Opens the Bot's page at one routine, expanded. */
export function nukoShowRoutine(botRef: ScopedThreadRef, routineId: ScheduledTaskId | null): void {
  focus = { botKey: scopedThreadKey(botRef), routineId, at: Date.now() };
  for (const listener of listeners) listener();
}

/** Whether the Bot's page still has to scroll to the routine this request asked for. */
export function nukoRoutineScrollPending(at: number): boolean {
  return scrolledAt !== at;
}

export function nukoRoutineScrolled(at: number): void {
  scrolledAt = at;
}

/** Ends a request once the Bot's page that showed it closes, so its mark does not linger. */
export function nukoClearRoutineFocus(at: number): void {
  if (focus?.at !== at) return;
  focus = null;
  for (const listener of listeners) listener();
}

// Each open Bot page's scroll view, so its routines section can scroll it to one routine.
const scrollViews = new Map<string, ScrollViewInstance>();
const scrollRefs = new Map<string, (view: ScrollViewInstance | null) => void>();

/** The ref the Bot's page puts on its scroll view; one stable function per Bot. */
export function nukoBotPageScrollRef(
  botRef: ScopedThreadRef,
): (view: ScrollViewInstance | null) => void {
  const key = scopedThreadKey(botRef);
  let ref = scrollRefs.get(key);
  if (ref === undefined) {
    ref = (view) => {
      if (view === null) scrollViews.delete(key);
      else scrollViews.set(key, view);
    };
    scrollRefs.set(key, ref);
  }
  return ref;
}

/** The Bot page's scroll view, while the page is open. */
export function nukoBotPageScrollView(botRef: ScopedThreadRef): ScrollViewInstance | null {
  return scrollViews.get(scopedThreadKey(botRef)) ?? null;
}

/** The routine this Bot's page was last asked to show, or null. */
export function useNukoRoutineFocus(botRef: ScopedThreadRef | null): Focus | null {
  const current = useSyncExternalStore(
    subscribe,
    () => focus,
    () => null,
  );
  return botRef !== null && current?.botKey === scopedThreadKey(botRef) ? current : null;
}

/** Opens the open thread's Bot page when a row in its chat asks for one of the Bot's routines. */
export function useNukoOpenBotPageOnRoutine(
  thread:
    | (NukoBotCandidate & {
        readonly environmentId: EnvironmentId;
        readonly id: ThreadId;
      })
    | null,
  openBotPage: () => void,
): void {
  const botRef = !nukoIsBot(thread) ? null : scopeThreadRef(thread.environmentId, thread.id);
  const asked = useNukoRoutineFocus(botRef)?.at ?? null;
  const open = useEffectEvent(openBotPage);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the request comes from a chat row outside this screen's state
  useEffect(() => {
    if (asked !== null && Date.now() - asked < 2_000) open();
  }, [asked]);
}
