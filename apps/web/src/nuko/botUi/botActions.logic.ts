import { nukoBotActionOf, type NukoBotAction } from "@t3tools/shared/nuko/chatEvent";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { type GroupableThread, workerStatus } from "@t3tools/client-runtime/state/thread-grouping";

import type { TimelineEntry } from "../../session-logic";

export { nukoBotActionOf, type NukoBotAction };

/**
 * A Bot chat's work entry that is an action line, as the event row the timeline already draws;
 * the event row hands it to Nuko's renderer. Null for every other work entry.
 */
export function nukoBotActionEventRow(entry: Extract<TimelineEntry, { kind: "work" }>) {
  const projectedItem = entry.entry.projectedItem;
  if (projectedItem === undefined || nukoBotActionOf(projectedItem.item) === null) return null;
  return {
    kind: "event" as const,
    id: entry.id,
    createdAt: entry.createdAt,
    projectedItem,
  };
}

/** How a worker the Bot started stands now, for the line that opens it. */
export type NukoWorkerLineState = "working" | "needs-you" | "finished" | "failed" | "stopped";

/**
 * Where a worker stands, read from its shell: waiting on Julio, still running, or how its last run
 * ended. Null when this client has not loaded the worker, or it has not run yet.
 */
export function nukoWorkerLineState(
  worker: (GroupableThread & Pick<EnvironmentThreadShell, "latestRun">) | null,
): NukoWorkerLineState | null {
  if (worker === null) return null;
  const status = workerStatus(worker);
  if (status === "needs-input") return "needs-you";
  if (status === "working") return "working";
  switch (worker.latestRun?.status) {
    case "completed":
      return "finished";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "stopped";
    default:
      return null;
  }
}
