import { useAtomValue } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "~/connection/catalog";

const lostMachinesAtom = Atom.make((get): ReadonlyMap<EnvironmentId, string> => {
  const lost = new Map<EnvironmentId, string>();
  for (const [id, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    const state = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(id)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    const starting = state.phase === "connecting" && state.lastFailure === null;
    if (state.phase !== "connected" && !starting) lost.set(id, entry.target.label);
  }
  return lost;
}).pipe(Atom.withLabel("nuko-lost-machines"));

export const useLostMachines = () => useAtomValue(lostMachinesAtom);
