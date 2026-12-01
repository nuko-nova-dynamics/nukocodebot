import type { EnvironmentThreadShell } from "../state/models.ts";
import { type GroupableThread, workerStatus } from "../state/threadGrouping.ts";
import {
  type WorkLogPresentationEntry,
  workEntryDisplayIndicatesToolFailure,
} from "../work-log/presentation.ts";
import type { ScheduledTaskId } from "@t3tools/contracts";

/** One thing a running Bot did, for the step list under its working line. */
export interface NukoBotStep {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly state: "running" | "done" | "failed";
}

/**
 * A work entry of the Bot's running turn as a step: its tool calls and failures. Thoughts, wakes
 * and other notes are not steps. The caller leaves out the actions the chat draws as their own
 * lines.
 */
export function nukoBotStepOf(
  id: string,
  work: WorkLogPresentationEntry & { readonly sourceActivityKind?: string },
): NukoBotStep | null {
  // A provider failure projects as `info`; the chat shows the same entries as failures.
  const providerFailed =
    work.tone === "error" ||
    work.sourceActivityKind === "runtime.error" ||
    (work.itemType === "error" && work.toolLifecycleStatus === "failed");
  if (work.tone !== "tool" && !providerFailed) return null;
  // A command can complete with a nonzero exit, and a tool call with an error result.
  const failed =
    providerFailed ||
    work.toolLifecycleStatus === "failed" ||
    workEntryDisplayIndicatesToolFailure(work);
  const detail = (work.detail ?? work.command)?.trim();
  return {
    id,
    label: work.toolTitle ?? work.label,
    ...(detail ? { detail } : {}),
    state: failed ? "failed" : work.toolLifecycleStatus === "inProgress" ? "running" : "done",
  };
}

/** Whether two step lists draw the same, so a memoized working row can be kept. */
export function nukoSameBotSteps(
  left: ReadonlyArray<NukoBotStep> | undefined,
  right: ReadonlyArray<NukoBotStep> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((step, index) => {
    const other = right[index]!;
    return (
      step.id === other.id &&
      step.state === other.state &&
      step.label === other.label &&
      step.detail === other.detail
    );
  });
}

/** How a worker the Bot started stands now, for the line that opens it. */
export type NukoWorkerLineState = "working" | "needs-you" | "finished" | "failed" | "stopped";

/**
 * Where a worker stands, read from its shell: waiting on Julio, still running, or how its last run
 * ended. Null when this client has not loaded the worker, or it has not run yet.
 */
export function nukoWorkerLineState(
  worker: (GroupableThread & Pick<EnvironmentThreadShell, "latestRun">) | null | undefined,
): NukoWorkerLineState | null {
  if (worker == null) return null;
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

/** One line in a Bot's chat for a routine that ran there, once or several times in a row. */
export interface NukoRoutineRun {
  readonly id: string;
  readonly createdAt: string;
  readonly taskId: ScheduledTaskId;
  readonly runs: number;
  readonly lastRunAt: string;
}

/**
 * The line for a routine run, given the chat's line before it: runs of the same routine with
 * nothing shown between them share one line, so an hourly routine reads as one line, not one per
 * hour. `merged` says the result replaces that previous line.
 */
export function nukoRoutineRunLine(
  previous: NukoRoutineRun | null,
  run: { readonly id: string; readonly createdAt: string; readonly taskId: ScheduledTaskId },
): { readonly line: NukoRoutineRun; readonly merged: boolean } {
  if (previous !== null && previous.taskId === run.taskId) {
    return {
      line: { ...previous, runs: previous.runs + 1, lastRunAt: run.createdAt },
      merged: true,
    };
  }
  return {
    line: {
      id: run.id,
      createdAt: run.createdAt,
      taskId: run.taskId,
      runs: 1,
      lastRunAt: run.createdAt,
    },
    merged: false,
  };
}
