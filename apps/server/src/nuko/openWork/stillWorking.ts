import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

type BackgroundTask = Parameters<typeof backgroundWorkHoldsCompletion>[0][number];

/**
 * A worker has stopped only when no run is active and no background work holds it, by the rule
 * the sidebar and auto-settle use. Undefined when the thread's server does not report background
 * work (a peer older than the field), so the caller keeps its old rule.
 */
export const workerStillWorking = (thread: {
  readonly activeRunId?: string | null | undefined;
  readonly pendingBackgroundTasks?: ReadonlyArray<BackgroundTask> | undefined;
}): boolean | undefined =>
  thread.pendingBackgroundTasks === undefined
    ? undefined
    : thread.activeRunId != null || backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks);
