import {
  createRoutineEnvironmentAtoms,
  isRoutineRunThread,
  routineApprovals,
} from "@t3tools/client-runtime/nuko/routines";
import type { EnvironmentId, RoutineListResult } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../../connection/runtime";

export const routineEnvironment = createRoutineEnvironmentAtoms(connectionAtomRuntime);

const liveRoutines = (
  get: Atom.AtomContext,
  environmentId: EnvironmentId,
): RoutineListResult | null =>
  AsyncResult.getOrElse(get(routineEnvironment.live({ environmentId, input: {} })), () => null);

/** Routine changes waiting for the user on the environments in `key`, a JSON array of their ids. */
export const routineApprovalsAtom = Atom.family((key: string) => {
  const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
  return Atom.make((get) =>
    environmentIds.flatMap((environmentId) =>
      routineApprovals(environmentId, liveRoutines(get, environmentId)),
    ),
  );
});

/** Whether the thread in `key`, a JSON `[environmentId, threadId]`, is a routine's run. */
export const routineRunThreadAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, string];
  return Atom.make((get) => isRoutineRunThread(liveRoutines(get, environmentId), threadId));
});
