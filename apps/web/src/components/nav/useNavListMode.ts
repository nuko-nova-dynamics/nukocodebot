import { useSyncExternalStore } from "react";

import { NAV_LIST_MODE_STORAGE_KEY, type NavListMode, parseNavListMode } from "./navModel.logic";

function readStoredMode(): NavListMode {
  try {
    return parseNavListMode(localStorage.getItem(NAV_LIST_MODE_STORAGE_KEY));
  } catch {
    return parseNavListMode(null);
  }
}

// One mode per device, shared by the rail, the tab bar and the list column.
let mode: NavListMode | null = null;
const listeners = new Set<() => void>();

function getSnapshot(): NavListMode {
  mode ??= readStoredMode();
  return mode;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setNavListMode(next: NavListMode): void {
  if (next === getSnapshot()) return;
  mode = next;
  try {
    localStorage.setItem(NAV_LIST_MODE_STORAGE_KEY, next);
  } catch {}
  for (const listener of listeners) listener();
}

/** The list column's chosen mode, as stored on this device. */
export function useNavListMode(): NavListMode {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
