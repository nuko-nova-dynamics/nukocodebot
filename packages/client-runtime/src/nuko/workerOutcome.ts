import type { EnvironmentThreadShell } from "../state/models.ts";
import { hasUnseenRunFailure } from "../state/threadSettled.ts";

export type NukoWorkerOutcome = "finished" | "failed" | "stopped";

type EndedWorker = Pick<EnvironmentThreadShell, "latestRun" | "runtime" | "lastVisitedAt">;

export function nukoWorkerOutcome(
  worker: Pick<EndedWorker, "latestRun" | "runtime">,
): NukoWorkerOutcome {
  const status = worker.latestRun?.status;
  if (status === "failed" || worker.runtime?.status === "failed") return "failed";
  return status === "interrupted" || status === "cancelled" ? "stopped" : "finished";
}

export function nukoWorkerFailureReason(
  worker: Pick<EndedWorker, "latestRun" | "runtime">,
): string | null {
  if (nukoWorkerOutcome(worker) !== "failed") return null;
  const reason = (worker.runtime?.lastError ?? "").replace(/\s+/g, " ").trim();
  return reason === "" ? null : reason;
}

export function nukoEndedWorkers<T extends EndedWorker>(
  ended: ReadonlyArray<T>,
): { readonly failed: ReadonlyArray<T>; readonly rest: ReadonlyArray<T> } {
  const failed: Array<T> = [];
  const rest: Array<T> = [];
  for (const worker of ended) {
    const unseen =
      nukoWorkerOutcome(worker) === "failed" &&
      (worker.latestRun?.status !== "failed" || hasUnseenRunFailure(worker));
    (unseen ? failed : rest).push(worker);
  }
  return { failed, rest };
}
