/**
 * Protected regression tests: a linked worker that keeps working after its turn ends is not reported as finished.
 */
import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "../../owner.ts";
import { run, worker, following } from "../../linkedWorkerWatches.testkit.ts";

// These tests assert the text Julio's installs get.
beforeEach(() => setNukoOwner({ name: "Julio", pronouns: "he" }));

// Regression for #40: https://github.com/nuko-nova-dynamics/nuko/pull/40
it.effect("#40 keeps following a worker whose turn ended with background work open", () =>
  Effect.gen(function* () {
    const { wakes, ended, follow } = following();
    yield* follow(
      worker([run("run-1", 1, "completed")], {
        latestRunId: "run-1",
        activeRunId: null,
        pendingBackgroundTasks: [{ taskId: "agent-1", kind: "subagent" }],
      }),
    );
    // A finished background task starts a run by itself.
    yield* follow(
      worker([run("run-2", 2, "running"), run("run-1", 1, "completed")], {
        latestRunId: "run-2",
        activeRunId: "run-2",
        pendingBackgroundTasks: [],
      }),
    );
    expect(wakes).toEqual([]);
    expect(ended).toEqual([]);
  }),
);
