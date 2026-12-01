import { type RoutineRun, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { routinePanelRuns, routineRunStatus } from "./routines.ts";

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
  it("reads a skipped catch-up as skipped, with its reason", () => {
    expect(
      routineRunStatus(run({ state: "skipped", text: "The previous catch-up was still running." })),
    ).toMatchObject({
      status: "skipped",
      attention: false,
      summary: "The previous catch-up was still running.",
    });
  });

  it("reads a catch-up that reported it did not run as reported, not as needing Julio", () => {
    expect(
      routineRunStatus(
        run({
          resultKind: "attention",
          text: "The catch-up did not run, and nothing changed.",
          handled: false,
        }),
      ),
    ).toMatchObject({ status: "reported", attention: false });
  });

  it("reads a heartbeat progress note as reported", () => {
    expect(
      routineRunStatus(
        run({
          resultKind: "attention",
          text: "## Heartbeat\n- PR #131 is open and its checks are running.",
        }),
      ),
    ).toMatchObject({
      status: "reported",
      attention: false,
      summary: "PR #131 is open and its checks are running.",
    });
  });

  it("reads a NEEDS JULIO NOW result as needing Julio, summarised without the marker", () => {
    expect(
      routineRunStatus(
        run({
          resultKind: "attention",
          text: "NEEDS JULIO NOW\nThe release is waiting on your signing key.",
          handled: false,
        }),
      ),
    ).toEqual({
      status: "needsYou",
      needsYou: "result",
      handled: false,
      attention: true,
      summary: "The release is waiting on your signing key.",
    });
  });

  it("reads a failure as failed and in the warning color", () => {
    expect(
      routineRunStatus(run({ resultKind: "failed", text: "The run's turn failed." })),
    ).toMatchObject({ status: "failed", attention: true, summary: "The run's turn failed." });
  });

  it("reads a run waiting on Julio's answer as needing him", () => {
    expect(routineRunStatus(run({ state: "running" })).status).toBe("running");
    expect(routineRunStatus(run({ state: "running" }), { waitingOnAnswer: true })).toMatchObject({
      status: "needsYou",
      needsYou: "question",
      attention: true,
    });
  });

  it("stops asking for Julio once the Bot has handled the result", () => {
    expect(
      routineRunStatus(
        run({
          resultKind: "attention",
          text: "NEEDS JULIO NOW\nThe release is waiting on your signing key.",
          handled: true,
        }),
      ),
    ).toMatchObject({ status: "reported", attention: false });
    expect(
      routineRunStatus(
        run({ resultKind: "failed", text: "The run's turn failed.", handled: true }),
      ),
    ).toMatchObject({ status: "failed", attention: false, handled: true });
  });
});

describe("routinePanelRuns", () => {
  it("leads with a run waiting on Julio's answer, even after a later run was skipped for it", () => {
    const worker = ThreadId.make("thread-worker");
    const skipped = run({ state: "skipped", text: "The last run was still working." });
    const waiting = run({ state: "running", threadId: worker });
    expect(routinePanelRuns([skipped, waiting], worker)).toEqual({
      lead: waiting,
      leadWaitingOnAnswer: true,
      older: [skipped],
    });
    expect(routinePanelRuns([skipped, waiting], null)).toEqual({
      lead: skipped,
      leadWaitingOnAnswer: false,
      older: [waiting],
    });
  });
});
