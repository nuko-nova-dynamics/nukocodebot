import type { ScheduledTaskSchedule } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeTrigger,
  resultLabel,
  scheduleFromTrigger,
  triggerDraftFor,
} from "./routineTrigger";

const now = new Date("2026-11-28T10:20:00.000Z");

describe("triggerDraftFor", () => {
  it("starts a new routine at every hour", () => {
    const draft = triggerDraftFor(null, now);
    expect(draft).toMatchObject({ kind: "hours", every: "1" });
    expect(scheduleFromTrigger(draft)).toEqual({ type: "interval", everyMs: 3_600_000 });
  });

  it("reads whole hours as hours and anything else as minutes", () => {
    expect(triggerDraftFor({ type: "interval", everyMs: 7_200_000 }, now)).toMatchObject({
      kind: "hours",
      every: "2",
    });
    expect(triggerDraftFor({ type: "interval", everyMs: 5 * 60_000 }, now)).toMatchObject({
      kind: "minutes",
      every: "5",
    });
  });
});

describe("scheduleFromTrigger", () => {
  it("allows any whole number of minutes, faster than hourly", () => {
    const draft = { ...triggerDraftFor(null, now), kind: "minutes" as const, every: "5" };
    expect(scheduleFromTrigger(draft)).toEqual({ type: "interval", everyMs: 300_000 });
  });

  it("refuses a zero, fractional or empty interval", () => {
    for (const every of ["0", "1.5", "", "abc"]) {
      expect(scheduleFromTrigger({ ...triggerDraftFor(null, now), every })).toBeNull();
    }
  });

  it("keeps the weekdays and webhook settings this editor does not change", () => {
    const weekdays: ScheduledTaskSchedule = {
      type: "fixed_time",
      timeOfDay: "09:00",
      weekdays: [1, 2, 3],
    };
    expect(scheduleFromTrigger({ ...triggerDraftFor(weekdays, now), timeOfDay: "07:30" })).toEqual({
      type: "fixed_time",
      timeOfDay: "07:30",
      weekdays: [1, 2, 3],
    });
    const webhook: ScheduledTaskSchedule = {
      type: "webhook",
      signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
      filters: [{ path: "body.action", op: "equals", value: "opened" }],
    };
    expect(scheduleFromTrigger(triggerDraftFor(webhook, now))).toBe(webhook);
  });

  it("drops the old schedule's details when the kind changes", () => {
    const weekdays: ScheduledTaskSchedule = {
      type: "fixed_time",
      timeOfDay: "09:00",
      weekdays: [1],
    };
    expect(scheduleFromTrigger({ ...triggerDraftFor(weekdays, now), kind: "webhook" })).toEqual({
      type: "webhook",
    });
  });
});

describe("describeTrigger", () => {
  it("says the trigger in plain words", () => {
    expect(describeTrigger({ type: "interval", everyMs: 3_600_000 })).toBe("Every hour");
    expect(describeTrigger({ type: "interval", everyMs: 7_200_000 })).toBe("Every 2 hours");
    expect(describeTrigger({ type: "interval", everyMs: 900_000 })).toBe("Every 15 minutes");
    expect(describeTrigger({ type: "webhook", signature: null })).toBe("On webhook");
    expect(describeTrigger({ type: "fixed_time", timeOfDay: "09:00" })).toMatch(/^Every day at /u);
  });
});

describe("resultLabel", () => {
  it("names each result kind, and reads an unknown kind as finished", () => {
    expect(resultLabel("nothing")).toBe("Nothing to report");
    expect(resultLabel("attention")).toBe("Needs attention");
    expect(resultLabel("failed")).toBe("Failed");
    expect(resultLabel("later-kind")).toBe("Finished");
  });
});
