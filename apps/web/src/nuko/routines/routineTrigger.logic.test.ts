import { describe, expect, it } from "vite-plus/test";

import { intervalLabel, scheduleFromTrigger, triggerDraftFor } from "./routineTrigger.logic";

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
    expect(intervalLabel(3_600_000)).toBe("Every hour");
    expect(intervalLabel(900_000)).toBe("Every 15 minutes");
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
