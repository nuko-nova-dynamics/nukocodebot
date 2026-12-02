import { describe, expect, it } from "vite-plus/test";
import { nukoUpdateOutcome, planNukoStart } from "./serverUpdate.ts";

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

  it("still confirms an update after a later update replaced its build", () => {
    const result = {
      status: "ok",
      commit: target,
      reason: null,
      step: null,
      at: "2026-12-02T05:00:00.000Z",
    } as const;
    const later = "c".repeat(40);
    expect(
      nukoUpdateOutcome(id, target, later, result, Date.parse("2026-12-02T05:30:00Z")),
    ).toMatchObject({
      status: "committed",
    });
    expect(
      nukoUpdateOutcome(id, target, installed, result, Date.parse("2026-12-02T04:00:00Z")),
    ).toBeUndefined();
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

describe("Nuko update start", () => {
  const installed = "a".repeat(40);
  const tip = "b".repeat(40);
  const moved = "c".repeat(40);

  it("answers up to date when an app sends its package version to a current server", () => {
    expect(planNukoStart("0.1.21", installed, installed, installed)).toEqual({ kind: "current" });
  });

  it("updates to its tip when an app sends its package version to a server behind main", () => {
    expect(planNukoStart("0.1.21", installed, tip, tip)).toEqual({ kind: "start", commit: tip });
  });

  it("updates to the new tip when main moved after the app read the old one", () => {
    expect(planNukoStart(tip, installed, tip, moved)).toEqual({ kind: "start", commit: moved });
    expect(planNukoStart("d".repeat(40), installed, tip, moved)).toEqual({ kind: "refuse" });
  });

  it("does not start from a cached tip when GitHub cannot be reached", () => {
    expect(planNukoStart("0.1.21", installed, tip, undefined)).toEqual({ kind: "unreachable" });
    expect(planNukoStart(tip, installed, tip, undefined)).toEqual({ kind: "unreachable" });
    expect(planNukoStart("0.1.21", installed, installed, undefined)).toEqual({
      kind: "unreachable",
    });
  });

  it("refuses a target that is neither a commit nor a package version", () => {
    expect(planNukoStart("latest", installed, tip, tip)).toEqual({ kind: "refuse" });
    expect(planNukoStart("main", installed, tip, tip)).toEqual({ kind: "refuse" });
    expect(planNukoStart("0.1.22-nightly.3", installed, tip, tip)).toEqual({
      kind: "start",
      commit: tip,
    });
  });
});
