import { isRoutineRunThread } from "@t3tools/client-runtime/nuko/routines";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { routineEnvironment } from "./state";

const mountedByRegistry = new WeakMap<AtomRegistry.AtomRegistry, Set<EnvironmentId>>();

/**
 * Whether a thread is a routine's worker, which never raises a thread-finished notification: only
 * its Bot tells the user about a routine. Workers are grouped under their Bot, so only an
 * environment with a grouped thread subscribes to its routines, and stays subscribed.
 */
export function isQuietRoutineRun(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  thread: Pick<OrchestrationV2ThreadShell, "id" | "groupedUnderThreadId">,
): boolean {
  if (thread.groupedUnderThreadId == null) return false;
  const atom = routineEnvironment.live({ environmentId, input: {} });
  let mounted = mountedByRegistry.get(registry);
  if (mounted === undefined) {
    mounted = new Set();
    mountedByRegistry.set(registry, mounted);
  }
  if (!mounted.has(environmentId)) {
    mounted.add(environmentId);
    registry.mount(atom);
  }
  return isRoutineRunThread(
    AsyncResult.getOrElse(registry.get(atom), () => null),
    thread.id,
  );
}
