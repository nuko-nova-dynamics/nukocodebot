import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "../state/models.ts";
import { nukoEndedWorkers, nukoWorkerFailureReason, nukoWorkerOutcome } from "./workerOutcome.ts";

const worker = (
  id: string,
  status: string,
  options: { readonly error?: string; readonly visitedAt?: string } = {},
) =>
  ({
    id,
    latestRun: { status, completedAt: "2026-11-01T10:00:00.000Z" },
    runtime: { status, lastError: options.error ?? null },
    lastVisitedAt: options.visitedAt ?? null,
  }) as unknown as EnvironmentThreadShell;

describe("how a worker ended", () => {
  it("never calls a failed or stopped worker finished", () => {
    expect(nukoWorkerOutcome(worker("a", "completed"))).toBe("finished");
    expect(nukoWorkerOutcome(worker("a", "failed"))).toBe("failed");
    expect(nukoWorkerOutcome(worker("a", "interrupted"))).toBe("stopped");
    expect(nukoWorkerOutcome(worker("a", "cancelled"))).toBe("stopped");
  });

  it("gives a failure's reason on one line", () => {
    expect(nukoWorkerFailureReason(worker("a", "failed", { error: "Timed out\n  twice." }))).toBe(
      "Timed out twice.",
    );
    expect(nukoWorkerFailureReason(worker("a", "completed", { error: "old" }))).toBeNull();
  });

  it("keeps a failure in view until the user opens it", () => {
    const unseen = worker("unseen", "failed", { visitedAt: "2026-11-01T09:00:00.000Z" });
    const seen = worker("seen", "failed", { visitedAt: "2026-11-01T11:00:00.000Z" });
    const finished = worker("finished", "completed");
    expect(nukoEndedWorkers([finished, unseen, seen])).toEqual({
      failed: [unseen],
      rest: [finished, seen],
    });
  });
});
