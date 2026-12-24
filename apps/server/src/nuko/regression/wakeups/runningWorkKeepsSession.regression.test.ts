import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import { leadId, withWorkServer } from "../../lostWork.testkit.ts";

const withDatabase = <A, E>(body: (dbPath: string) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-lost-work-" });
    return yield* body(`${dir}/state.sqlite`);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

type Server = Parameters<Parameters<typeof withWorkServer>[1]>[0];

const workerLeavesRunning = (server: Server, commands: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* server.startLead;
    const task = yield* server.delegate;
    if (commands.length > 0) yield* server.leaveRunning(task.workerId, commands);
    yield* server.finishTurn(task.workerId);
    yield* server.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: server.commandId(),
      parentThreadId: leadId,
      taskId: task.taskId,
      observedByRunId: null,
    });
    yield* server.finishTurn(leadId);
    return task;
  });

// Regression for #329
it.effect("#329 a worker's running command outlives its turn, its report and idling", () =>
  withDatabase((dbPath) =>
    withWorkServer({ dbPath, restarted: false }, (server) =>
      Effect.gen(function* () {
        const { workerId, isOpen } = yield* workerLeavesRunning(server, ["sleep 300"]);
        assert.strictEqual(yield* server.autoSettle(workerId), "kept open");
        yield* TestClock.adjust("5 hours");
        assert.isTrue(yield* isOpen);
        assert.deepStrictEqual(yield* server.told(workerId), []);

        yield* server.leaveRunning(workerId, []);
        assert.strictEqual(yield* server.autoSettle(workerId), "settled");
        assert.isFalse(yield* isOpen);
        assert.deepStrictEqual(yield* server.told(workerId), []);
      }),
    ),
  ),
);

// Regression for #329
it.effect("#329 a command detached with & holds the session as a reported one does", () =>
  withDatabase((dbPath) => {
    const detached = new Map<ThreadId, string>();
    return withWorkServer({ dbPath, restarted: false, detached }, (server) =>
      Effect.gen(function* () {
        yield* server.startLead;
        const { workerId, isOpen } = yield* server.delegate;
        detached.set(workerId, "bash eval-run.sh");
        yield* server.finishTurn(workerId);
        assert.isTrue(yield* isOpen);
        assert.strictEqual(yield* server.autoSettle(workerId), "kept open");
        yield* TestClock.adjust("5 hours");
        assert.isTrue(yield* isOpen);

        detached.clear();
        yield* TestClock.adjust("10 minutes");
        assert.isFalse(yield* isOpen);
      }),
    );
  }),
);

// Regression for #329
it.effect.each([{ sharesProcess: false }, { sharesProcess: true }])(
  "#329 a person settling the worker ends its commands, and each thread hears once: %o",
  ({ sharesProcess }) =>
    withDatabase((dbPath) =>
      withWorkServer({ dbPath, restarted: false, sharesProcess }, (server) =>
        Effect.gen(function* () {
          const { workerId, isOpen } = yield* workerLeavesRunning(server, [
            "run evals",
            "count votes",
          ]);
          yield* server.dispatch({
            type: "thread.settle",
            commandId: server.commandId(),
            threadId: workerId,
          });
          yield* server.drain;
          assert.strictEqual(yield* isOpen, sharesProcess);
          for (const threadId of [workerId, leadId]) {
            const told = yield* server.told(threadId);
            assert.strictEqual(told.length, 1, threadId);
            assert.include(told[0], "run evals");
            assert.include(told[0], "count votes");
          }
        }),
      ),
    ),
);

// Regression for #329
it.effect("#329 a server stop tells each thread once, also after another restart", () =>
  withDatabase((dbPath) =>
    Effect.gen(function* () {
      const detached = new Map<ThreadId, string>();
      const { workerId } = yield* withWorkServer({ dbPath, restarted: false, detached }, (server) =>
        workerLeavesRunning(server, ["run evals"]).pipe(
          Effect.tap(({ workerId }) =>
            Effect.sync(() => detached.set(workerId, "bash eval-run.sh")),
          ),
        ),
      );
      for (const start of ["first", "second"]) {
        yield* withWorkServer({ dbPath, restarted: true }, (server) =>
          Effect.gen(function* () {
            yield* server.drain;
            for (const threadId of [workerId, leadId]) {
              const told = yield* server.told(threadId);
              assert.strictEqual(told.length, 1, `${start} start, ${threadId}`);
              assert.include(told[0], "run evals");
              assert.include(told[0], "bash eval-run.sh");
            }
          }),
        );
      }
    }),
  ),
);
