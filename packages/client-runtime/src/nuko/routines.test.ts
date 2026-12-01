import { type Routine, type RoutineRun, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { routineApprovalCardState, routinePanelRuns, routineRunStatus } from "./routines.ts";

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
      superseded: false,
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
    const withWorker = routinePanelRuns([skipped, waiting], worker);
    expect(withWorker.lead).toMatchObject({ run: waiting, view: { needsYou: "question" } });
    expect(withWorker.older.map((entry) => entry.run)).toEqual([skipped]);
    const withoutWorker = routinePanelRuns([skipped, waiting], null);
    expect(withoutWorker.lead).toMatchObject({ run: skipped, view: { status: "skipped" } });
    expect(withoutWorker.older).toMatchObject([{ run: waiting, view: { status: "running" } }]);
  });

  it("clears a failure once a later run did its job, but keeps a NEEDS JULIO NOW result", () => {
    const at = (hour: number) => `2026-12-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
    const views = (runs: ReadonlyArray<RoutineRun>) => {
      const { lead, older } = routinePanelRuns(runs, null);
      return [lead, ...older].map((entry) => entry?.view);
    };
    const failed = run({ startedAt: at(4), resultKind: "failed", text: "Verify failed." });
    const alarm = run({
      startedAt: at(5),
      resultKind: "attention",
      text: "NEEDS JULIO NOW\nThe release is waiting on your signing key.",
    });
    const quiet = run({ startedAt: at(6), resultKind: "nothing" });
    expect(views([quiet, alarm, failed])).toMatchObject([
      { status: "nothing" },
      { status: "needsYou", attention: true },
      { status: "failed", attention: false, superseded: true },
    ]);
    expect(views([quiet, failed])[1]).toMatchObject({ attention: false, superseded: true });
    const reported = run({ startedAt: at(6), resultKind: "attention", text: "Brief sent." });
    expect(views([reported, failed])[1]).toMatchObject({ attention: false, superseded: true });
    // A later failure or skip does not clear an earlier one.
    const skipped = run({ startedAt: at(6), state: "skipped", text: "Paused." });
    expect(views([skipped, failed])[1]).toMatchObject({ attention: true, superseded: false });
  });
});

describe("routineApprovalCardState", () => {
  const asked = "2026-12-01T10:00:00.000Z";
  const routine = (fields: Partial<Routine>): Routine =>
    ({ pendingChange: null, approval: null, ...fields }) as Routine;
  const pending = (requestId: string) =>
    ({ title: "Mail", requestedAt: asked, requestId }) as NonNullable<Routine["pendingChange"]>;
  const card = { requestId: "request-1", requestedAt: asked };

  it("offers Allow and Not now only while its own request waits", () => {
    expect(
      routineApprovalCardState(routine({ pendingChange: pending("request-1") }), card).kind,
    ).toBe("open");
    // Same millisecond, different request: the card does not answer it.
    expect(
      routineApprovalCardState(routine({ pendingChange: pending("request-2") }), card).kind,
    ).toBe("replaced");
    expect(
      routineApprovalCardState(
        routine({ approval: { by: "card", at: "2026-12-01T10:05:00.000Z", messageId: null } }),
        card,
      ).kind,
    ).toBe("allowed");
    expect(routineApprovalCardState(routine({}), card).kind).toBe("notNow");
    expect(routineApprovalCardState(undefined, card).kind).toBe("gone");
  });
});
