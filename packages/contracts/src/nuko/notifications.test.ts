import { describe, expect, it } from "@effect/vitest";

import {
  NUKO_BOT_APPROVAL_GRACE_MS,
  nukoAlertInterruption,
  nukoApprovalSurfacesAt,
  nukoBotMessageListOnly,
  nukoBotMessageUrgent,
  nukoInQuietHours,
  nukoNotificationsRefusal,
  nukoNotifyDecision,
  nukoNotifyLevel,
} from "./notifications.ts";

const lateEvening = Date.parse("2026-11-29T04:30:00.000Z"); // 23:30 America/New_York
const noon = Date.parse("2026-11-28T17:00:00.000Z");
const overnight = { start: "22:00", end: "07:00", timeZone: "America/New_York" } as const;

describe("Nuko notification settings", () => {
  it.each([
    ["default message", { settings: undefined, kind: "message" as const, now: noon }, "notify"],
    ["default routine", { settings: undefined, kind: "routine" as const, now: noon }, "list"],
    [
      "quiet hours downgrades message",
      { settings: { quietHours: overnight }, kind: "message" as const, now: lateEvening },
      "list",
    ],
    [
      "outside quiet hours notifies",
      { settings: { quietHours: overnight }, kind: "message" as const, now: noon },
      "notify",
    ],
    [
      "quiet hours keeps off",
      {
        settings: { quietHours: overnight, message: "off" as const },
        kind: "message" as const,
        now: lateEvening,
      },
      "off",
    ],
    [
      "listOnly downgrades to list",
      { settings: undefined, kind: "message" as const, now: noon, listOnly: true },
      "list",
    ],
    [
      "listOnly keeps off",
      {
        settings: { message: "off" as const },
        kind: "message" as const,
        now: noon,
        listOnly: true,
      },
      "off",
    ],
    [
      "failedNight breaks quiet hours",
      { settings: { quietHours: overnight }, kind: "failedNight" as const, now: lateEvening },
      "notify",
    ],
    [
      "urgent message breaks quiet hours",
      {
        settings: { quietHours: overnight },
        kind: "message" as const,
        now: lateEvening,
        urgent: true,
      },
      "notify",
    ],
    [
      "approval held in quiet hours",
      { settings: { quietHours: overnight }, kind: "approval" as const, now: lateEvening },
      "list",
    ],
    [
      "urgent:false holds failedNight in quiet hours",
      {
        settings: { quietHours: overnight, urgent: false },
        kind: "failedNight" as const,
        now: lateEvening,
      },
      "list",
    ],
    [
      "urgent never raises above list",
      {
        settings: { quietHours: overnight, message: "list" as const },
        kind: "message" as const,
        now: noon,
        urgent: true,
      },
      "list",
    ],
  ])("nukoNotifyDecision: %s", (_label, input, expected) => {
    expect(nukoNotifyDecision(input)).toBe(expected);
  });

  it("enforces floors, quiet-hours validation, listOnly/urgent flags, and approval grace", () => {
    const stored = { question: "off", approval: "off", routine: "off" } as never;
    expect([
      nukoNotifyLevel(stored, "question"),
      nukoNotifyLevel(stored, "approval"),
      nukoNotifyLevel(stored, "routine"),
      nukoNotifyLevel({ message: "off" }, "message"),
    ]).toEqual(["list", "list", "list", "off"]);

    expect(nukoInQuietHours({ ...overnight, start: "09:00", end: "17:00" }, noon)).toBe(true);
    expect(nukoInQuietHours({ ...overnight, timeZone: "Asia/Tokyo" }, lateEvening)).toBe(false);
    expect(nukoNotificationsRefusal({ quietHours: overnight })).toBeNull();
    expect(
      nukoNotificationsRefusal({ quietHours: { ...overnight, timeZone: "Mars/Olympus" } }),
    ).not.toBeNull();
    expect(
      nukoNotificationsRefusal({ quietHours: { ...overnight, end: overnight.start } }),
    ).not.toBeNull();

    expect(nukoBotMessageListOnly({ messagedListOnly: true })).toBe(true);
    expect(
      nukoBotMessageListOnly({ chief: true, messagedKind: "failedNight", messagedListOnly: true }),
    ).toBe(false);
    const urgent = { messagedListOnly: true, messagedPriority: "urgent" } as const;
    expect([nukoBotMessageListOnly(urgent), nukoBotMessageUrgent(urgent)]).toEqual([false, true]);
    const urgentOff = { ...urgent, notifications: { urgent: false } };
    expect([nukoBotMessageListOnly(urgentOff), nukoBotMessageUrgent(urgentOff)]).toEqual([
      true,
      false,
    ]);

    const waiting = nukoApprovalSurfacesAt({ asked: false, forPerson: false, createdAt: noon });
    expect(
      nukoNotifyDecision({
        settings: {},
        kind: "approval",
        now: noon + 60_000,
        surfacesAt: waiting,
      }),
    ).toBe("off");
    expect(
      nukoNotifyDecision({
        settings: {},
        kind: "approval",
        now: noon + NUKO_BOT_APPROVAL_GRACE_MS,
        surfacesAt: waiting,
      }),
    ).toBe("notify");
    expect(
      nukoNotifyDecision({
        settings: { approval: "list" },
        kind: "approval",
        now: noon + NUKO_BOT_APPROVAL_GRACE_MS,
        surfacesAt: waiting,
      }),
    ).toBe("list");
    expect(
      nukoNotifyDecision({
        settings: {},
        kind: "approval",
        now: noon,
        surfacesAt: nukoApprovalSurfacesAt({ asked: true, forPerson: false, createdAt: noon }),
      }),
    ).toBe("notify");
    expect(
      nukoNotifyDecision({
        settings: {},
        kind: "approval",
        now: noon,
        surfacesAt: nukoApprovalSurfacesAt({ asked: false, forPerson: true, createdAt: noon }),
      }),
    ).toBe("notify");
  });

  it.each([
    [{ kind: "message" as const }, undefined, "active"],
    [{ kind: "routine" as const }, undefined, "active"],
    [{ kind: "message" as const, priority: "reply" as const }, undefined, "active"],
    [{ kind: "message" as const, priority: "urgent" as const }, undefined, "time-sensitive"],
    [{ kind: "question" as const }, undefined, "time-sensitive"],
    [{ kind: "approval" as const }, undefined, "time-sensitive"],
    [{ kind: "failedNight" as const }, undefined, "time-sensitive"],
    [{ kind: "message" as const, priority: "urgent" as const }, { urgent: false }, "active"],
    [{ kind: "question" as const }, { urgent: false }, "active"],
    [{ kind: "approval" as const }, { urgent: false }, "active"],
    [{ kind: "failedNight" as const }, { urgent: false }, "active"],
  ])("nukoAlertInterruption %o", (input, settings, expected) => {
    expect(nukoAlertInterruption({ settings, ...input }).level).toBe(expected);
  });
});
