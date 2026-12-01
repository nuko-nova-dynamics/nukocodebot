import { describe, expect, it } from "vite-plus/test";

import {
  intervalLabel,
  pendingTriggerLabel,
  scheduleFromTrigger,
  triggerDraftFor,
  webhookRateLabel,
} from "./routineTrigger.logic";

const now = new Date("2026-11-28T12:00:00.000Z");

describe("routine trigger form", () => {
  it("starts hourly and reads saved intervals back in hours or minutes", () => {
    expect(scheduleFromTrigger(triggerDraftFor(null, now), now)).toEqual({
      schedule: { type: "interval", everyMs: 3_600_000 },
    });
    expect(triggerDraftFor({ type: "interval", everyMs: 7_200_000 }, now)).toMatchObject({
      kind: "hours",
      every: "2",
    });
    expect(triggerDraftFor({ type: "interval", everyMs: 900_000 }, now)).toMatchObject({
      kind: "minutes",
      every: "15",
    });
  });

  it("refuses an empty frequency, a bad time and a time already past", () => {
    const draft = triggerDraftFor(null, now);
    expect(scheduleFromTrigger({ ...draft, every: "0" }, now)).toEqual({ error: "every" });
    expect(scheduleFromTrigger({ ...draft, kind: "daily", timeOfDay: "25:00" }, now)).toEqual({
      error: "timeOfDay",
    });
    expect(scheduleFromTrigger({ ...draft, kind: "once", runAt: "2026-11-01T09:00" }, now)).toEqual(
      { error: "runAt" },
    );
  });

  it("keeps what Settings set and this form does not edit", () => {
    const webhook = {
      type: "webhook",
      signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
    } as const;
    expect(scheduleFromTrigger(triggerDraftFor(webhook, now), now)).toEqual({ schedule: webhook });
    const weekdays = { type: "fixed_time", timeOfDay: "08:30", weekdays: [1, 2, 3, 4, 5] } as const;
    expect(
      scheduleFromTrigger({ ...triggerDraftFor(weekdays, now), timeOfDay: "09:15" }, now),
    ).toEqual({ schedule: { type: "fixed_time", timeOfDay: "09:15", weekdays: [1, 2, 3, 4, 5] } });
  });
});

describe("pending trigger label", () => {
  it("names the unit of an interval, so a fast one reads as fast", () => {
    expect(intervalLabel(300_000)).toBe("Every 5 minutes");
    expect(intervalLabel(60_000)).toBe("Every minute");
    expect(intervalLabel(3_600_000)).toBe("Every hour");
    expect(intervalLabel(7_200_000)).toBe("Every 2 hours");
    expect(intervalLabel(90_000)).toBe("Every 90 seconds");
  });

  it("says how often a webhook routine may start", () => {
    expect(webhookRateLabel(3_600_000)).toBe("Starts at most once an hour");
    expect(webhookRateLabel(300_000)).toBe("Starts at most every 5 minutes");
    expect(webhookRateLabel(60_000)).toBe("Starts at most once a minute");
  });

  it("falls back to the schedule label for other triggers", () => {
    expect(pendingTriggerLabel({ type: "webhook" }, "24-hour", undefined)).toBe("On webhook");
    expect(pendingTriggerLabel({ type: "interval", everyMs: 900_000 }, "24-hour", undefined)).toBe(
      "Every 15 minutes",
    );
    expect(
      pendingTriggerLabel({ type: "fixed_time", timeOfDay: "09:00" }, "24-hour", undefined),
    ).toMatch(/^Daily at /u);
  });
});
