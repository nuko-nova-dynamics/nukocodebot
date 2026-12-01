import {
  ROUTINE_UNAPPROVED_MIN_INTERVAL_MS,
  type ScheduledTaskSchedule,
  type ScheduledTaskUpsertSchedule,
  type ThreadId,
} from "@t3tools/contracts";

import type * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import { routineRunText } from "./routineRunText.ts";

type AnySchedule = ScheduledTaskSchedule | ScheduledTaskUpsertSchedule;

export const isFasterThanHourly = (schedule: AnySchedule) =>
  schedule.type === "interval" && schedule.everyMs < ROUTINE_UNAPPROVED_MIN_INTERVAL_MS;

/**
 * What a user's approval covers, stored instead of the schedule: a schedule can carry a webhook
 * secret. Null when the trigger needs no approval.
 */
export const approvalKey = (schedule: AnySchedule): string | null =>
  isFasterThanHourly(schedule) && schedule.type === "interval"
    ? `interval:${schedule.everyMs}`
    : schedule.type === "webhook"
      ? "webhook"
      : null;

/** The user approved this interval, or a faster one. */
export const intervalApproved = (approved: string | null, schedule: AnySchedule) => {
  if (schedule.type !== "interval" || approved === null || !approved.startsWith("interval:")) {
    return false;
  }
  return Number(approved.slice("interval:".length)) <= schedule.everyMs;
};

/** The user let this routine's webhook start more often than hourly. */
export const webhookApproved = (approved: string | null) => approved === "webhook";

/** A routine's launch: a worker under its Bot, in the thread chosen for it, told how to report. */
export const routineLaunchInput = (
  input: ThreadLaunchService.ThreadLaunchInput & {
    readonly initialMessage: ThreadLaunchService.ThreadLaunchInitialMessage;
  },
  routine: {
    readonly threadId: ThreadId;
    readonly botThreadId: ThreadId;
    readonly botName: string;
    readonly builtIn?: string | undefined;
  },
): ThreadLaunchService.ThreadLaunchInput => ({
  ...input,
  threadId: routine.threadId,
  groupedUnderThreadId: routine.botThreadId,
  initialMessage: {
    ...input.initialMessage,
    text: routineRunText({
      botName: routine.botName,
      title: input.title,
      prompt: input.initialMessage.text,
      // Upstream fires a webhook run with command `scheduled-task:<task>:webhook:<delivery>`.
      outsideEvent: input.commandId.includes(":webhook:"),
      builtIn: routine.builtIn,
    }),
  },
});
