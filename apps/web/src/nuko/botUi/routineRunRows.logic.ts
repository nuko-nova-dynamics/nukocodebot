import { nukoRoutineRunLine } from "@t3tools/client-runtime/nuko/bot-transcript";
import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";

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
  const { line, merged } = nukoRoutineRunLine(last?.kind === "nuko-routine-run" ? last : null, {
    id,
    createdAt,
    taskId,
  });
  const row = { kind: "nuko-routine-run" as const, ...line };
  if (merged) rows[rows.length - 1] = row;
  else rows.push(row);
}
