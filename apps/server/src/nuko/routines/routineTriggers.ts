import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ROUTINE_UNAPPROVED_MIN_INTERVAL_MS } from "@t3tools/contracts/nuko/routines";
import type {
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts/scheduledTask";

import type * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import { routineRunText } from "./routineRunText.ts";

type AnySchedule = ScheduledTaskSchedule | ScheduledTaskUpsertSchedule;

export const isFasterThanHourly = (schedule: AnySchedule) =>
  schedule.type === "interval" && schedule.everyMs < ROUTINE_UNAPPROVED_MIN_INTERVAL_MS;

/**
 * What a user's approval covers, stored instead of the schedule: a schedule can carry a webhook
 * secret. Null when the trigger needs no approval. A webhook without `webhookEveryMs` has no
 * limit (`webhook`); with it, it starts at most once per that many ms (`webhook:<ms>`).
 */
export const approvalKey = (schedule: AnySchedule, webhookEveryMs?: number): string | null =>
  isFasterThanHourly(schedule) && schedule.type === "interval"
    ? `interval:${schedule.everyMs}`
    : schedule.type === "webhook"
      ? webhookEveryMs === undefined
        ? "webhook"
        : webhookEveryMs < ROUTINE_UNAPPROVED_MIN_INTERVAL_MS
          ? `webhook:${webhookEveryMs}`
          : null
      : null;

/** The user approved this interval, or a faster one. */
export const intervalApproved = (approved: string | null, schedule: AnySchedule) => {
  if (schedule.type !== "interval" || approved === null || !approved.startsWith("interval:")) {
    return false;
  }
  return Number(approved.slice("interval:".length)) <= schedule.everyMs;
};

/** How soon after its last start a webhook routine may start again; 0 is no limit. */
export const webhookEveryMs = (approved: string | null): number => {
  if (approved === "webhook") return 0;
  if (approved?.startsWith("webhook:") === true) {
    const ms = Number(approved.slice("webhook:".length));
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
  return ROUTINE_UNAPPROVED_MIN_INTERVAL_MS;
};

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
    readonly checklistParts?: ReadonlyArray<string> | undefined;
    readonly modelFallback?: string | undefined;
    readonly structuredJsonOnly?: boolean | undefined;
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
      checklistParts: routine.checklistParts,
      modelFallback: routine.modelFallback,
      structuredJsonOnly: routine.structuredJsonOnly,
    }),
  },
});
