import { describe, expect, it } from "vite-plus/test";
import { nukoUpdateOutcome } from "./serverUpdate.ts";

describe("Nuko maintenance results", () => {
  const id = "nuko-00000000-0000-4000-8000-000000000001";
  const installed = "a".repeat(40);
  const target = "b".repeat(40);

  it("confirms success only when the requested build is running", () => {
    const result = { status: "ok", commit: target, reason: null, step: null } as const;
    expect(nukoUpdateOutcome(id, target, installed, result)).toBeUndefined();
    expect(nukoUpdateOutcome(id, target, target, result)).toMatchObject({
      id,
      status: "committed",
      targetVersion: target,
    });
  });

  it("reports a refused switch and a failed launch without waiting for a restart", () => {
    expect(
      nukoUpdateOutcome(id, target, installed, {
        status: "skipped",
        commit: target,
        reason: "A thread is running.",
        step: "Check idle",
      }),
    ).toMatchObject({ status: "skipped", reason: "Update skipped. A thread is running." });
    expect(
      nukoUpdateOutcome(id, target, installed, {
        status: "failed",
        commit: null,
        reason: "The scheduler refused the update.",
        step: null,
      }),
    ).toMatchObject({ status: "failed", reason: "The scheduler refused the update." });
  });
});
