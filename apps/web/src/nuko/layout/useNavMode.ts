import { useSyncExternalStore } from "react";

import {
  NAV_MODE_LAST_ROUTES_STORAGE_KEY,
  type NavLastRoutes,
  type NavMode,
  type NavReturnTarget,
  type NavTarget,
  parseNavLastRoutes,
  sameNavTarget,
} from "./navModel.logic";

/**
 * The layout's mode and where each mode was last. One copy per window: the mode follows the page,
 * so it starts on Bots and is not saved; the last routes are saved per device so the switch
 * returns to them after a restart. Where a thread's back pill returns is not kept here: it rides
 * on the navigation that opened the thread (see navReturn.ts).
 */
export interface NavModeState {
  readonly mode: NavMode;
  readonly last: NavLastRoutes;
}

function readLastRoutes(): NavLastRoutes {
  try {
    return parseNavLastRoutes(localStorage.getItem(NAV_MODE_LAST_ROUTES_STORAGE_KEY));
  } catch {
    return parseNavLastRoutes(null);
  }
}

function writeLastRoutes(last: NavLastRoutes): void {
  try {
    localStorage.setItem(NAV_MODE_LAST_ROUTES_STORAGE_KEY, JSON.stringify(last));
  } catch {}
}

let state: NavModeState | null = null;
const listeners = new Set<() => void>();

function getSnapshot(): NavModeState {
  state ??= { mode: "bots", last: readLastRoutes() };
  return state;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function update(next: NavModeState): void {
  const current = getSnapshot();
  if (next === current) return;
  if (next.last !== current.last) writeLastRoutes(next.last);
  state = next;
  for (const listener of listeners) listener();
}

/**
 * Records that the page is now one of a mode's. A page with no target of its own (a new-thread
 * link) only shows the mode.
 */
export function enterNavRoute(mode: "bots", target: NavReturnTarget): void;
export function enterNavRoute(mode: "threads", target: NavTarget | null): void;
export function enterNavRoute(mode: NavMode, target: NavTarget | null): void {
  const current = getSnapshot();
  const remembered = current.last[mode];
  const last: NavLastRoutes =
    target === null || sameNavTarget(remembered, target)
      ? current.last
      : { ...current.last, [mode]: target };
  if (current.mode === mode && current.last === last) return;
  update({ mode, last });
}

/** Shows a mode without a page of its own to open: the sidebar switches, the page stays. */
export function showNavMode(mode: NavMode): void {
  const current = getSnapshot();
  if (current.mode === mode) return;
  update({ ...current, mode });
}

/** Forgets a remembered route that no longer opens (its thread or draft is gone). */
export function forgetNavRoute(mode: NavMode): void {
  const current = getSnapshot();
  if (current.last[mode] === null) return;
  update({ ...current, last: { ...current.last, [mode]: null } });
}

export function useNavMode(): NavModeState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function readNavMode(): NavModeState {
  return getSnapshot();
}

/** Starts the window over on Bots, for tests that open the app more than once. */
export function resetNavModeForTests(): void {
  state = null;
  for (const listener of listeners) listener();
}
