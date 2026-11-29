import { describe, it, expect } from "@effect/vitest";

import { applyProbe, canAnswerFromStandby, heardHome, initialContact } from "./homeContact.ts";

describe("standby chat admission", () => {
  it("requires a full timeout and a network failure", () => {
    const justRestarted = initialContact(1000);
    expect(canAnswerFromStandby(justRestarted, 35_000)).toBe(false);
    const silent = applyProbe(justRestarted, 0, { state: "unreachable" }, 6000);
    expect(canAnswerFromStandby(silent, 30_999)).toBe(false);
    expect(canAnswerFromStandby(silent, 31_000)).toBe(true);
  });

  it("yields immediately and ignores an older probe that fails later", () => {
    const silent = applyProbe(initialContact(0), 0, { state: "unreachable" }, 5000);
    const returned = heardHome(silent, 35_000);
    const stale = applyProbe(returned, 0, { state: "unreachable" }, 36_000);
    expect(stale).toBe(returned);
    expect(canAnswerFromStandby(stale, 100_000)).toBe(false);
  });

  it("does not treat a rejected credential as evidence that home is down", () => {
    const rejected = applyProbe(
      initialContact(0),
      0,
      { state: "rejected", reason: "expired" },
      35_000,
    );
    expect(canAnswerFromStandby(rejected, 100_000)).toBe(false);
  });
});
