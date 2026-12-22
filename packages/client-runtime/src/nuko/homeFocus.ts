export interface HomeFocus {
  readonly chosen: string | null;
  readonly skipped: ReadonlyArray<string>;
}

let state: HomeFocus = { chosen: null, skipped: [] };
const listeners = new Set<() => void>();

function update(next: HomeFocus): void {
  state = next;
  for (const listener of listeners) listener();
}

export const getHomeFocus = (): HomeFocus => state;

export const subscribeHomeFocus = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const openHomeDecision = (decision: string): void =>
  update({
    chosen: decision,
    skipped: state.skipped.filter((key) => key !== decision),
  });

export const skipHomeDecision = (decision: string): void =>
  update({
    chosen: null,
    skipped: [...state.skipped.filter((key) => key !== decision), decision],
  });

export const HOME_TAP_GUARD_MS = 400;
