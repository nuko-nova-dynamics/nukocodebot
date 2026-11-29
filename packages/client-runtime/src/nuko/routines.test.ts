import type { RoutineRun } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { routineRunStatus } from "./routines.ts";

const run = (fields: Partial<RoutineRun>): RoutineRun => ({
  startedAt: "2026-11-29T06:00:00.000Z",
  settledAt: null,
  state: "settled",
  resultKind: null,
  text: "",
  threadId: null,
  ...fields,
});

describe("routineRunStatus", () => {
  it("says why a run failed or never ran, and gives no reason for a result", () => {
    expect(routineRunStatus(run({ resultKind: "failed", text: "The run's turn failed." }))).toEqual(
      {
        status: "failed",
        reason: "The run's turn failed.",
      },
    );
    expect(routineRunStatus(run({ state: "skipped", text: "Its Bot is archived." }))).toEqual({
      status: "skipped",
      reason: "Its Bot is archived.",
    });
    expect(routineRunStatus(run({ resultKind: "attention", text: "CI is red." }))).toEqual({
      status: "attention",
      reason: null,
    });
    expect(routineRunStatus(run({ state: "running" })).status).toBe("running");
  });
});
