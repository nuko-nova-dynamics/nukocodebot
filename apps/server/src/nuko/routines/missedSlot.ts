import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ScheduledTaskSchedule,
} from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { nextScheduledRunAt } from "../../scheduledTasks/Schedule.ts";
import { isCatchUpPrompt } from "../catchUpRoutinePrompt.ts";

const LATE_AFTER_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;

const decodeSchedule = Schema.decodeUnknownOption(Schema.fromJsonString(ScheduledTaskSchedule));
const msOf = DateTime.toEpochMillis;

export const isLate = (dueAt: string, now: DateTime.DateTime) =>
  msOf(now) - Date.parse(dueAt) > LATE_AFTER_MS;

export const triesAgainWithinTheHour = (schedule: ScheduledTaskSchedule) =>
  schedule.type === "webhook" || (schedule.type === "interval" && schedule.everyMs <= HOUR_MS);

const newestSlot = (
  schedule: ScheduledTaskSchedule,
  storedDueAt: DateTime.DateTime,
  now: DateTime.Zoned,
): DateTime.DateTime => {
  if (schedule.type === "interval") {
    const everyMs = Math.max(schedule.everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS);
    return DateTime.makeUnsafe(msOf(now) - ((msOf(now) - msOf(storedDueAt)) % everyMs));
  }
  let slot: DateTime.DateTime = DateTime.setZone(storedDueAt, now.zone);
  for (;;) {
    const next = nextScheduledRunAt(schedule, slot);
    if (next === null || msOf(next) > msOf(now)) return slot;
    slot = next;
  }
};

export const nukoOwedRoutineSlot = Effect.fn("RoutineMissedSlot.owed")(function* (
  sql: SqlClient.SqlClient,
  task: {
    readonly id: ScheduledTaskId;
    readonly schedule: ScheduledTaskSchedule;
    readonly nextRunAt: string | null;
  },
  now: DateTime.Zoned,
) {
  if (task.schedule.type !== "fixed_time") return null;
  const dueAt = task.nextRunAt === null ? Option.none() : DateTime.make(task.nextRunAt);
  if (Option.isNone(dueAt) || msOf(dueAt.value) > msOf(now)) return null;
  const tables = yield* sql`SELECT 1 FROM sqlite_master WHERE name = 'nuko_routines'`;
  if (tables.length === 0) return null;
  const owners = yield* sql`SELECT 1 FROM nuko_routines WHERE task_id = ${task.id}`;
  return owners.length === 0 ? null : newestSlot(task.schedule, dueAt.value, now);
});

export const lateRoutineSlot = Effect.fn("RoutineMissedSlot.late")(function* (
  sql: SqlClient.SqlClient,
  taskId: ScheduledTaskId,
  at: DateTime.DateTime,
) {
  const [row] = yield* sql<{
    schedule_json: string;
    next_run_at: string | null;
    prompt: string;
  }>`
    SELECT schedule_json, next_run_at, prompt FROM scheduled_tasks WHERE task_id = ${taskId}
  `;
  const stored = row?.next_run_at == null ? Option.none() : DateTime.make(row.next_run_at);
  const schedule = decodeSchedule(row?.schedule_json);
  if (row === undefined || Option.isNone(stored) || Option.isNone(schedule)) return null;
  const now = DateTime.setZone(at, DateTime.zoneMakeLocal());
  if (msOf(stored.value) > msOf(now)) return null;
  const slot = newestSlot(schedule.value, stored.value, now);
  const dueAt = DateTime.formatIso(slot);
  if (!isLate(dueAt, now)) return null;
  const next = nextScheduledRunAt(schedule.value, now, stored.value);
  const nextIsCloser = next !== null && msOf(next) - msOf(now) < msOf(now) - msOf(slot);
  return {
    dueAt,
    nextAt: next === null ? null : DateTime.formatIso(next),
    notMadeUp: isCatchUpPrompt(row.prompt)
      ? ("night only" as const)
      : nextIsCloser
        ? ("next is closer" as const)
        : null,
    quiet: triesAgainWithinTheHour(schedule.value),
  };
});

export const routineSchedule = (sql: SqlClient.SqlClient, taskId: string) =>
  sql<{ schedule_json: string }>`
    SELECT schedule_json FROM scheduled_tasks WHERE task_id = ${taskId}
  `.pipe(Effect.map(([row]) => Option.getOrNull(decodeSchedule(row?.schedule_json))));
