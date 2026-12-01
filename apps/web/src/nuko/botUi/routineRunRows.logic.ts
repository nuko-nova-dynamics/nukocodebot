import type { ScheduledTaskId } from "@t3tools/contracts";

import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";

/**
 * Adds one run of a routine to a Bot's chat rows. Runs of the same routine with nothing shown
 * between them share one line, so an hourly routine reads as one line, not one per hour.
 */
export function nukoAddRoutineRun(
  rows: MessagesTimelineRow[],
  id: string,
  createdAt: string,
  taskId: ScheduledTaskId,
): void {
  const last = rows.at(-1);
  if (last?.kind === "nuko-routine-run" && last.taskId === taskId) {
    rows[rows.length - 1] = { ...last, runs: last.runs + 1, lastRunAt: createdAt };
    return;
  }
  rows.push({ kind: "nuko-routine-run", id, createdAt, taskId, runs: 1, lastRunAt: createdAt });
}
