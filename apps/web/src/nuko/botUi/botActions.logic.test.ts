import { describe, expect, it } from "vite-plus/test";

import { nukoWorkerLineState } from "./botActions.logic";

const worker = (fields: {
  running?: boolean;
  asks?: boolean;
  latest?: "completed" | "failed" | "interrupted" | "running";
}) =>
  ({
    hasPendingApprovals: false,
    hasPendingUserInput: fields.asks === true,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: fields.running ? { status: "running", activeRunId: "run-1" } : null,
    latestRun: fields.latest === undefined ? null : { status: fields.latest },
  }) as never;

describe("nukoWorkerLineState", () => {
  it("says a worker waits on Julio before anything else, then that it runs", () => {
    expect(nukoWorkerLineState(worker({ asks: true, running: true }))).toBe("needs-you");
    expect(nukoWorkerLineState(worker({ running: true, latest: "running" }))).toBe("working");
  });

  it("says how a settled worker's last run ended", () => {
    expect(nukoWorkerLineState(worker({ latest: "completed" }))).toBe("finished");
    expect(nukoWorkerLineState(worker({ latest: "failed" }))).toBe("failed");
    expect(nukoWorkerLineState(worker({ latest: "interrupted" }))).toBe("stopped");
  });

  it("says nothing for a worker this client has not loaded or that never ran", () => {
    expect(nukoWorkerLineState(null)).toBeNull();
    expect(nukoWorkerLineState(worker({}))).toBeNull();
  });
});
