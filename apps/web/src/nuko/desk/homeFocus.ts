import { useSyncExternalStore } from "react";

interface HomeFocus {
  readonly chosen: string | null;
  readonly skipped: ReadonlyArray<string>;
}

let state: HomeFocus = { chosen: null, skipped: [] };
const listeners = new Set<() => void>();

function update(next: HomeFocus): void {
  state = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useHomeFocus = (): HomeFocus =>
  useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );

export const openHomeDecision = (decision: string) =>
  update({
    chosen: decision,
    skipped: state.skipped.filter((key) => key !== decision),
  });

export const skipHomeDecision = (decision: string) =>
  update({
    chosen: null,
    skipped: [...state.skipped.filter((key) => key !== decision), decision],
  });
