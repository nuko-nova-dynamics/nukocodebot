import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createContext, use, useSyncExternalStore } from "react";

import {
  type DeskConfirmation,
  deskConfirmation,
  deskDecisionKey,
  type DeskItem,
  pruneDeskConfirmations,
} from "@t3tools/client-runtime/nuko/desk";

type Confirmations = ReadonlyMap<string, DeskConfirmation<EnvironmentThreadShell>>;

/**
 * The decisions taken on cards, shared by every surface that lists them (Bot home, the sidebar),
 * by the decision's own key (`deskDecisionKey`): the ones on their way to the server, and the
 * confirmations of the ones taken. A card answered in one place is busy, then folded, in all of
 * them, so the same answer cannot go twice.
 */
interface DeskDecisionsState {
  readonly pending: ReadonlySet<string>;
  readonly confirmations: Confirmations;
}

const EMPTY: DeskDecisionsState = { pending: new Set(), confirmations: new Map() };

let state = EMPTY;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function update(next: DeskDecisionsState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribeIdle(): () => void {
  return () => {};
}

function getConfirmations(): Confirmations {
  return state.confirmations;
}

function getEmptyConfirmations(): Confirmations {
  return EMPTY.confirmations;
}

/** The confirmations of decisions taken anywhere, as `pruneDeskConfirmations` reads them. */
export function useDeskConfirmations(enabled = true): Confirmations {
  return useSyncExternalStore(
    enabled ? subscribe : subscribeIdle,
    enabled ? getConfirmations : getEmptyConfirmations,
    enabled ? getConfirmations : getEmptyConfirmations,
  );
}

/**
 * Records a decision taken on `item`, for every surface. Confirmations a surface no longer shows
 * are dropped against `queue`, the list as the deciding surface last drew it.
 */
export function recordDeskConfirmation(
  item: DeskItem<EnvironmentThreadShell>,
  label: string,
  queue: ReadonlyArray<DeskItem<EnvironmentThreadShell>>,
): void {
  const now = Date.now();
  const kept = pruneDeskConfirmations(state.confirmations, queue, now);
  update({
    ...state,
    confirmations: new Map(kept).set(deskDecisionKey(item), deskConfirmation(item, label, now)),
  });
}

export function forgetDeskConfirmation(key: string): void {
  if (!state.confirmations.has(key)) return;
  const confirmations = new Map(state.confirmations);
  confirmations.delete(key);
  update({ ...state, confirmations });
}

/** The decision the card around it stands for; set by DeskCard. */
export const DeskDecisionContext = createContext<string | null>(null);

export interface DeskDecision {
  /** A call for this decision is on its way, from this card or another surface's. */
  readonly busy: boolean;
  /**
   * Makes the call unless one for the same decision is already on its way; null then. The
   * decision stays busy everywhere until the call settles.
   */
  readonly run: <A>(call: () => Promise<A>) => Promise<A> | null;
}

/** The busy state and the one way to answer the decision of the card this sits in. */
export function useDeskDecision(): DeskDecision {
  const key = use(DeskDecisionContext);
  const busy = useSyncExternalStore(
    subscribe,
    () => key !== null && state.pending.has(key),
    () => false,
  );
  return {
    busy,
    run: (call) => {
      if (key === null) return call();
      if (state.pending.has(key)) return null;
      update({ ...state, pending: new Set(state.pending).add(key) });
      return call().finally(() => {
        const pending = new Set(state.pending);
        pending.delete(key);
        update({ ...state, pending });
      });
    },
  };
}

/** Forgets every decision, for tests that open the app more than once. */
export function resetDeskDecisionsForTests(): void {
  update(EMPTY);
}
