import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";

interface Catalog<E> {
  readonly catalogValueAtom: Atom.Atom<{
    readonly entries: ReadonlyMap<EnvironmentId, { readonly target: { readonly label: string } }>;
  }>;
  readonly stateAtom: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
}

export const createNukoLostMachinesAtom = <E>(catalog: Catalog<E>) =>
  Atom.make((get): ReadonlyMap<EnvironmentId, string> => {
    const lost = new Map<EnvironmentId, string>();
    for (const [id, entry] of get(catalog.catalogValueAtom).entries) {
      const state = AsyncResult.getOrElse(
        get(catalog.stateAtom(id)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      const starting = state.phase === "connecting" && state.lastFailure === null;
      if (state.phase !== "connected" && !starting) lost.set(id, entry.target.label);
    }
    return lost;
  }).pipe(Atom.withLabel("nuko-lost-machines"));
