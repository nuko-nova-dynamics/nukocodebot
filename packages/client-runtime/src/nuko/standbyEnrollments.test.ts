import { EnvironmentId, ThreadId, type StandbyEnrollment } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  enrollmentActions,
  enrollmentDecision,
  enrollmentStatusLabel,
  sortEnrollments,
} from "./standbyEnrollments.ts";

const enrollment = (
  name: string,
  status: StandbyEnrollment["status"],
  enrollmentId = name,
): StandbyEnrollment => ({
  homeEnvironmentId: EnvironmentId.make("env-home"),
  botThreadId: ThreadId.make("bot-1"),
  enrollmentId,
  name,
  homeLabel: "Mac",
  status,
});

describe("standby enrollments", () => {
  it("offers approve and decline while pending, revoke once approved, approve again once declined", () => {
    expect(enrollmentActions("pending")).toEqual(["approve", "decline"]);
    expect(enrollmentActions("approved")).toEqual(["revoke"]);
    expect(enrollmentActions("declined")).toEqual(["approve"]);
  });

  it("sends approved: true only for an approval", () => {
    const entry = enrollment("Ana", "approved", "enr-1");
    expect(enrollmentDecision(entry, "approve")).toEqual({
      homeEnvironmentId: "env-home",
      botThreadId: "bot-1",
      enrollmentId: "enr-1",
      approved: true,
    });
    expect(enrollmentDecision(entry, "revoke").approved).toBe(false);
    expect(enrollmentDecision(entry, "decline").approved).toBe(false);
  });

  it("lists pending requests first, then approved, then declined, each by name", () => {
    const sorted = sortEnrollments([
      enrollment("Zed", "declined"),
      enrollment("Bea", "approved"),
      enrollment("Cy", "pending"),
      enrollment("Al", "approved"),
    ]);
    expect(sorted.map((entry) => entry.name)).toEqual(["Cy", "Al", "Bea", "Zed"]);
  });

  it("names each status in English without a resolver", () => {
    expect(enrollmentStatusLabel("pending")).toBe("Waiting for your approval");
    expect(enrollmentStatusLabel("approved")).toBe("Approved");
    expect(enrollmentStatusLabel("declined")).toBe("Declined");
  });
});
