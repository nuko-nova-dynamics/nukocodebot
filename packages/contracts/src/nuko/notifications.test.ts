import { describe, expect, it } from "@effect/vitest";

import {
  applyNukoBotNotificationsChange,
  NUKO_BOT_APPROVAL_GRACE_MS,
  nukoApprovalSurfacesAt,
  nukoBotMessageKind,
  nukoBotMessageListOnly,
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
