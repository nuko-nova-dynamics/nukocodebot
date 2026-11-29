import type { ScheduledTaskSchedule, ScheduledTaskUpsertSchedule } from "@t3tools/contracts";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../../i18n/messages";
import { formatScheduledTaskInterval } from "../../settings/scheduledTaskPresentation";

export type TriggerKind = "hours" | "minutes" | "daily" | "once" | "webhook";

/** The trigger as the routine editor edits it. */
export interface TriggerDraft {
  readonly kind: TriggerKind;
  /** Whole hours or minutes between runs, as typed. */
  readonly every: string;
  /** HH:MM in the environment's time zone. */
  readonly timeOfDay: string;
  /** ISO time of a one-time run. */
  readonly runAt: string;
  /** The saved schedule, so a save that keeps the kind keeps what this editor does not edit. */
  readonly original: ScheduledTaskSchedule | null;
}

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

function defaultRunAt(now: Date): string {
  return new Date(Math.ceil(now.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS).toISOString();
}

export function triggerDraftFor(schedule: ScheduledTaskSchedule | null, now: Date): TriggerDraft {
  const base = { every: "1", timeOfDay: "09:00", runAt: defaultRunAt(now), original: schedule };
  if (schedule === null) return { ...base, kind: "hours" };
  switch (schedule.type) {
    case "interval":
      return schedule.everyMs % HOUR_MS === 0
        ? { ...base, kind: "hours", every: String(schedule.everyMs / HOUR_MS) }
        : {
            ...base,
            kind: "minutes",
            every: String(Math.max(1, Math.round(schedule.everyMs / MINUTE_MS))),
          };
    case "fixed_time":
      return { ...base, kind: "daily", timeOfDay: schedule.timeOfDay };
    case "once":
      return { ...base, kind: "once", runAt: schedule.runAt };
    case "webhook":
      return { ...base, kind: "webhook" };
  }
}

/** The schedule to save, or null when a field is not valid. */
export function scheduleFromTrigger(draft: TriggerDraft): ScheduledTaskUpsertSchedule | null {
  const { original } = draft;
  switch (draft.kind) {
    case "hours":
    case "minutes": {
      const text = draft.every.trim();
      const every = Number(text);
      if (!/^\d+$/u.test(text) || every < 1) return null;
      const everyMs = every * (draft.kind === "hours" ? HOUR_MS : MINUTE_MS);
      return Number.isSafeInteger(everyMs) ? { type: "interval", everyMs } : null;
    }
    case "daily":
      if (!/^([01]?\d|2[0-3]):[0-5]\d$/u.test(draft.timeOfDay)) return null;
      return {
        type: "fixed_time",
        timeOfDay: draft.timeOfDay,
        // Weekdays set elsewhere stay; this editor changes only the time.
        ...(original?.type === "fixed_time" && original.weekdays !== undefined
          ? { weekdays: original.weekdays }
          : {}),
      };
    case "once": {
      const at = new Date(draft.runAt);
      return Number.isNaN(at.getTime()) ? null : { type: "once", runAt: at.toISOString() };
    }
    case "webhook":
      // A saved webhook keeps its signature check, filters and secret.
      return original?.type === "webhook" ? original : { type: "webhook" };
  }
}

/** A one-time schedule set in the past would never run. */
export function isPastOnce(schedule: ScheduledTaskUpsertSchedule, now = Date.now()): boolean {
  return schedule.type === "once" && Date.parse(schedule.runAt) <= now;
}

export const TRIGGER_KIND_LABELS: Record<TriggerKind, string> = {
  hours: msg("Every few hours"),
  minutes: msg("Every few minutes"),
  daily: msg("Every day at a time"),
  once: msg("Once", { $context: "one-time routine trigger" }),
  webhook: msg("On webhook"),
};

function formatTimeOfDay(value: string): string {
  const [hours, minutes] = value.split(":").map(Number);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return value;
  const time = new Date();
  time.setHours(hours ?? 9, minutes ?? 0, 0, 0);
  return time.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function weekdayNames(weekdays: ReadonlyArray<number>, locale: string): string {
  // 2024-01-07 was a Sunday, so day index 0 to 6 maps onto Sunday to Saturday.
  const format = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  return [1, 2, 3, 4, 5, 6, 0]
    .filter((day) => weekdays.includes(day))
    .map((day) => format.format(Date.UTC(2024, 0, 7 + day)))
    .join(", ");
}

/** The trigger in plain words, such as "Every 2 hours" or "Every day at 9:00 AM". */
export function describeTrigger(
  schedule: ScheduledTaskSchedule | ScheduledTaskUpsertSchedule,
  options: {
    readonly timeZone?: string | undefined;
    readonly nextRunAt?: string | null;
    readonly locale?: string;
  } = {},
  resolve: MessageResolver = m,
): string {
  switch (schedule.type) {
    case "interval":
      return formatScheduledTaskInterval(schedule.everyMs, resolve);
    case "webhook":
      return resolve(msg("On webhook"));
    case "once": {
      const runAt = new Date(schedule.runAt);
      return resolve(
        msg("Once, {date} at {time}", {
          date: runAt.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }),
          time: runAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
        }),
      );
    }
    case "fixed_time": {
      const time = formatTimeOfDay(schedule.timeOfDay);
      const zone = scheduleTimeZoneLabel(options.timeZone, options.nextRunAt);
      const weekdays = new Set(schedule.weekdays ?? []);
      if (weekdays.size === 0 || weekdays.size === 7) {
        return zone === undefined
          ? resolve(msg("Every day at {time}", { time }))
          : resolve(msg("Every day at {time} {zone}", { time, zone }));
      }
      const days = weekdayNames([...weekdays], options.locale ?? "en");
      return zone === undefined
        ? resolve(msg("{days} at {time}", { days, time }))
        : resolve(msg("{days} at {time} {zone}", { days, time, zone }));
    }
  }
}

/** A run's result kind as a short label. Kinds this client does not know read as finished. */
/** A run's status in a routine's run list: a result, or why it did not run or finish. */
export function runStatusLabel(status: string, resolve: MessageResolver = m): string {
  if (status === "running") return resolve(msg("Running", { $context: "routine run state" }));
  if (status === "skipped") return resolve(msg("Skipped", { $context: "routine run state" }));
  if (status === "abandoned") {
    return resolve(msg("Did not finish", { $context: "routine run state" }));
  }
  return resultLabel(status, resolve);
}

export function resultLabel(kind: string, resolve: MessageResolver = m): string {
  if (kind === "nothing") return resolve(msg("Nothing to report"));
  if (kind === "attention") return resolve(msg("Needs attention"));
  if (kind === "failed") return resolve(msg("Failed", { $context: "routine run result" }));
  return resolve(msg("Finished", { $context: "routine run result" }));
}
