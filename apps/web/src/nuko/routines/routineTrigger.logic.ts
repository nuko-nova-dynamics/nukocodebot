import type {
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts/scheduledTask";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg, mSource, part, plural } from "gt-react";

import {
  scheduleLabel,
  toDateTimeLocalValue,
} from "~/components/settings/scheduledTasksSettings.logic";
import type { MessageResolver } from "~/i18n/messages";

export type TriggerKind = "hours" | "minutes" | "daily" | "once" | "webhook";

/** The trigger as the Routines form edits it, as text fields. */
export interface TriggerDraft {
  readonly kind: TriggerKind;
  readonly every: string;
  readonly timeOfDay: string;
  /** A `datetime-local` value in the browser's zone. */
  readonly runAt: string;
  /** The saved schedule, so a save that keeps the kind keeps what this form does not edit. */
  readonly original: ScheduledTaskSchedule | null;
}

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

export function triggerDraftFor(schedule: ScheduledTaskSchedule | null, now: Date): TriggerDraft {
  const base = {
    every: "1",
    timeOfDay: "09:00",
    runAt: toDateTimeLocalValue(new Date(now.getTime() + HOUR_MS)),
    original: schedule,
  };
  if (schedule === null) return { ...base, kind: "hours" };
  switch (schedule.type) {
    case "interval":
      return schedule.everyMs % HOUR_MS === 0
        ? { ...base, kind: "hours", every: String(schedule.everyMs / HOUR_MS) }
        : { ...base, kind: "minutes", every: String(Math.max(1, schedule.everyMs / MINUTE_MS)) };
    case "fixed_time":
      return { ...base, kind: "daily", timeOfDay: schedule.timeOfDay };
    case "once":
      return { ...base, kind: "once", runAt: toDateTimeLocalValue(new Date(schedule.runAt)) };
    case "webhook":
      return { ...base, kind: "webhook" };
  }
}

export type TriggerError = "every" | "timeOfDay" | "runAt";

/** The schedule to save, or which field is wrong. */
export function scheduleFromTrigger(
  draft: TriggerDraft,
  now: Date,
): { readonly schedule: ScheduledTaskUpsertSchedule } | { readonly error: TriggerError } {
  const { original } = draft;
  switch (draft.kind) {
    case "hours":
    case "minutes": {
      const every = Number(draft.every);
      if (!Number.isInteger(every) || every < 1) return { error: "every" };
      return {
        schedule: {
          type: "interval",
          everyMs: every * (draft.kind === "hours" ? HOUR_MS : MINUTE_MS),
        },
      };
    }
    case "daily":
      if (!/^([01]\d|2[0-3]):[0-5]\d$/u.test(draft.timeOfDay)) return { error: "timeOfDay" };
      return {
        schedule: {
          type: "fixed_time",
          timeOfDay: draft.timeOfDay,
          // Weekdays set in Settings stay; this form edits only the time.
          ...(original?.type === "fixed_time" && original.weekdays !== undefined
            ? { weekdays: original.weekdays }
            : {}),
        },
      };
    case "once": {
      const at = new Date(draft.runAt);
      if (Number.isNaN(at.getTime()) || at.getTime() <= now.getTime()) return { error: "runAt" };
      return { schedule: { type: "once", runAt: at.toISOString() } };
    }
    case "webhook":
      // A saved webhook keeps its signature check, filters and secret.
      return { schedule: original?.type === "webhook" ? original : { type: "webhook" } };
  }
}

/** How often an interval runs, in words: "Every 5 minutes", "Every hour". */
export function intervalLabel(everyMs: number, resolve: MessageResolver = mSource): string {
  if (everyMs % HOUR_MS === 0) {
    const count = everyMs / HOUR_MS;
    return resolve(
      msg`${plural({ count }, { "=1": part`Every hour`, other: part`Every ${{ count }} hours` })}`,
    );
  }
  if (everyMs % MINUTE_MS === 0) {
    const count = everyMs / MINUTE_MS;
    return resolve(
      msg`${plural({ count }, { "=1": part`Every minute`, other: part`Every ${{ count }} minutes` })}`,
    );
  }
  const count = Math.round(everyMs / 1000);
  return resolve(
    msg`${plural({ count }, { "=1": part`Every second`, other: part`Every ${{ count }} seconds` })}`,
  );
}

/** How often a webhook routine may start, from its limit in ms. */
export function webhookRateLabel(everyMs: number, resolve: MessageResolver = mSource): string {
  if (everyMs >= HOUR_MS) return resolve(msg("Starts at most once an hour"));
  const count = Math.max(1, Math.round(everyMs / MINUTE_MS));
  return resolve(
    msg`${plural({ count }, { "=1": part`Starts at most once a minute`, other: part`Starts at most every ${{ count }} minutes` })}`,
  );
}

/** A trigger a Bot asked for, in words; an interval says its unit, so a fast one is obvious. */
export function pendingTriggerLabel(
  schedule: ScheduledTaskUpsertSchedule,
  timestampFormat: TimestampFormat,
  timeZone: string | undefined,
  resolve: MessageResolver = mSource,
  webhookEveryMs?: number,
): string {
  if (schedule.type === "interval") return intervalLabel(schedule.everyMs, resolve);
  if (schedule.type === "webhook") {
    return webhookEveryMs === undefined
      ? resolve(msg("On webhook"))
      : webhookRateLabel(webhookEveryMs, resolve);
  }
  return scheduleLabel(schedule, timestampFormat, timeZone, null, resolve);
}
