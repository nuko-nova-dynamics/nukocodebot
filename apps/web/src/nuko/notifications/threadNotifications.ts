import type { EnvironmentId, OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as Option from "effect/Option";
import type { AtomRegistry } from "effect/reactivity";

import { environmentShell } from "~/state/shell";
import { nukoPresentsWith } from "./threadNotifications.logic";

/**
 * Whether a thread's notification reaches Julio after its Bot's notification settings
 * (`nukoPresentsWith`). A worker's approval never does here: `startNukoNeedsYouNotifications`
 * raises it from its needs-you row.
 */
export function nukoPresents(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
  notification: "input" | "completion",
  status: string,
): boolean {
  const findThread = (threadId: string) => {
    const shell = registry.get(environmentShell.stateValueAtom(environmentId));
    return Option.isSome(shell.snapshot)
      ? shell.snapshot.value.threads.find((candidate) => candidate.id === threadId)
      : undefined;
  };
  return nukoPresentsWith(thread, findThread, notification, status, Date.now());
}
