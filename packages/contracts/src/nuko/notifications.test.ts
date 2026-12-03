import { describe, expect, it } from "@effect/vitest";

import {
  applyNukoBotNotificationsChange,
  NUKO_BOT_APPROVAL_GRACE_MS,
  nukoAlertInterruption,
  nukoApprovalSurfacesAt,
  nukoBotMessageKind,
  nukoBotMessageListOnly,
  nukoBotMessageUrgent,
  nukoInQuietHours,
  nukoNotificationsRefusal,
  nukoNotifyDecision,
  nukoNotifyLevel,
} from "./notifications.ts";

// 23:30 in New York (UTC-5 on this date).
const lateEvening = Date.parse("2026-11-29T04:30:00.000Z");
const noon = Date.parse("2026-11-28T17:00:00.000Z");
const overnight = { start: "22:00", end: "07:00", timeZone: "America/New_York" } as const;

describe("Nuko notification settings", () => {
  it("does what a Bot did before the settings existed when nothing is stored", () => {
    for (const kind of ["message", "question", "approval", "failedNight"] as const)
      expect(nukoNotifyDecision({ settings: undefined, kind, now: noon })).toBe("notify");
    expect(nukoNotifyDecision({ settings: undefined, kind: "routine", now: noon })).toBe("list");
  });

  it("never hides what waits on Julio", () => {
    const stored = { question: "off", approval: "off", routine: "off" } as never;
    expect(nukoNotifyLevel(stored, "question")).toBe("list");
    expect(nukoNotifyLevel(stored, "approval")).toBe("list");
    expect(nukoNotifyLevel(stored, "routine")).toBe("list");
    expect(nukoNotifyLevel({ message: "off" }, "message")).toBe("off");
  });

  it("turns notify into list only inside quiet hours, in the stored time zone", () => {
    const settings = { quietHours: overnight };
    expect(nukoNotifyDecision({ settings, kind: "message", now: lateEvening })).toBe("list");
    expect(nukoNotifyDecision({ settings, kind: "message", now: noon })).toBe("notify");
    expect(
      nukoNotifyDecision({
        settings: { ...settings, message: "off" },
        kind: "message",
        now: lateEvening,
      }),
    ).toBe("off");
    expect(nukoInQuietHours({ ...overnight, start: "09:00", end: "17:00" }, noon)).toBe(true);
    expect(nukoInQuietHours({ ...overnight, timeZone: "Asia/Tokyo" }, lateEvening)).toBe(false);
  });

  it("refuses an unknown time zone and empty quiet hours", () => {
    expect(nukoNotificationsRefusal({ quietHours: overnight })).toBeNull();
    expect(
      nukoNotificationsRefusal({ quietHours: { ...overnight, timeZone: "Mars/Olympus" } }),
    ).not.toBeNull();
    expect(
      nukoNotificationsRefusal({ quietHours: { ...overnight, end: overnight.start } }),
    ).not.toBeNull();
  });

  it("changes one setting and resets one with null", () => {
    expect(applyNukoBotNotificationsChange({ approval: "list" }, { message: "list" })).toEqual({
      approval: "list",
      message: "list",
    });
    expect(applyNukoBotNotificationsChange({ quietHours: overnight }, { quietHours: null })).toBe(
      null,
    );
  });

  it("lists a heartbeat's message without a notification, and never raises one Julio turned off", () => {
    const fromHeartbeat = { messagedListOnly: true } as const;
    const listOnly = nukoBotMessageListOnly(fromHeartbeat);
    expect(listOnly).toBe(true);
    expect(nukoNotifyDecision({ settings: undefined, kind: "message", now: noon, listOnly })).toBe(
      "list",
    );
    expect(
      nukoNotifyDecision({ settings: { message: "off" }, kind: "message", now: noon, listOnly }),
    ).toBe("off");
    // A failed night the chief reports keeps its own setting.
    expect(
      nukoBotMessageListOnly({ chief: true, messagedKind: "failedNight", messagedListOnly: true }),
    ).toBe(false);
  });

  it("lets only failures and urgent messages through quiet hours, while urgent alerts are on", () => {
    const settings = { quietHours: overnight };
    const decide = (input: { kind: "message" | "failedNight" | "approval"; urgent?: boolean }) =>
      nukoNotifyDecision({ settings, now: lateEvening, ...input });
    expect(decide({ kind: "failedNight" })).toBe("notify");
    expect(decide({ kind: "message", urgent: true })).toBe("notify");
    expect(decide({ kind: "approval" })).toBe("list");
    const off = { ...settings, urgent: false };
    expect(nukoNotifyDecision({ settings: off, kind: "failedNight", now: lateEvening })).toBe(
      "list",
    );
    // Urgency never raises a kind above the level Julio chose.
    expect(
      nukoNotifyDecision({
        settings: { ...settings, message: "list" },
        kind: "message",
        now: noon,
        urgent: true,
      }),
    ).toBe("list");
  });

  it("notifies for a heartbeat's message the Bot flagged urgent, unless urgent alerts are off", () => {
    const urgent = { messagedListOnly: true, messagedPriority: "urgent" } as const;
    expect(nukoBotMessageListOnly(urgent)).toBe(false);
    expect(nukoBotMessageUrgent(urgent)).toBe(true);
    const off = { ...urgent, notifications: { urgent: false } };
    expect(nukoBotMessageListOnly(off)).toBe(true);
    expect(nukoBotMessageUrgent(off)).toBe(false);
  });

  it("makes an alert Time Sensitive only for what needs Julio now", () => {
    const level = (input: Omit<Parameters<typeof nukoAlertInterruption>[0], "settings">) =>
      nukoAlertInterruption({ settings: undefined, ...input }).level;
    expect(level({ kind: "message" })).toBe("active");
    expect(level({ kind: "routine" })).toBe("active");
    // An ordinary reply to Julio can wait: it notifies at once but does not break through Focus.
    expect(level({ kind: "message", priority: "reply" })).toBe("active");
    expect(level({ kind: "message", priority: "urgent" })).toBe("time-sensitive");
    expect(level({ kind: "question" })).toBe("time-sensitive");
    expect(level({ kind: "approval" })).toBe("time-sensitive");
    expect(level({ kind: "failedNight" })).toBe("time-sensitive");
    for (const input of [
      { kind: "message", priority: "urgent" },
      { kind: "question" },
      { kind: "approval" },
      { kind: "failedNight" },
    ] as const) {
      expect(nukoAlertInterruption({ settings: { urgent: false }, ...input }).level).toBe("active");
    }
  });

  it("counts a failed-night mark only on the chief", () => {
    expect(nukoBotMessageKind({ chief: true, messagedKind: "failedNight" })).toBe("failedNight");
    expect(nukoBotMessageKind({ messagedKind: "failedNight" })).toBe("message");
  });

  it("keeps a worker's approval from Julio until it is his, then follows the approval setting", () => {
    const createdAt = noon;
    const waiting = nukoApprovalSurfacesAt({ asked: false, forPerson: false, createdAt });
    const decide = (surfacesAt: number, now: number, settings = {}) =>
      nukoNotifyDecision({ settings, kind: "approval", now, surfacesAt });
    expect(decide(waiting, noon + 60_000)).toBe("off");
    expect(decide(waiting, noon + NUKO_BOT_APPROVAL_GRACE_MS)).toBe("notify");
    expect(decide(waiting, noon + NUKO_BOT_APPROVAL_GRACE_MS, { approval: "list" })).toBe("list");
    for (const surfaces of [
      nukoApprovalSurfacesAt({ asked: true, forPerson: false, createdAt }),
      nukoApprovalSurfacesAt({ asked: false, forPerson: true, createdAt }),
    ])
      expect(decide(surfaces, noon)).toBe("notify");
  });
});
