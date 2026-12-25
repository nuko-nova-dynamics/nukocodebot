import * as SlowClock from "../../../../testkit/slowClock.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import { DEV_SERVER, leadId, withWorkServer } from "../../lostWork.testkit.ts";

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
        yield* SlowClock.adjust("5 hours");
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
    const detached = new Map<ThreadId, ReadonlyArray<string>>();
    return withWorkServer({ dbPath, restarted: false, detached }, (server) =>
      Effect.gen(function* () {
        yield* server.startLead;
        const { workerId, isOpen } = yield* server.delegate;
        detached.set(workerId, ["bash eval-run.sh"]);
        yield* server.finishTurn(workerId);
        assert.isTrue(yield* isOpen);
        assert.strictEqual(yield* server.autoSettle(workerId), "kept open");
        yield* server.idleUntilListed(workerId);
        assert.deepStrictEqual(yield* server.listed(workerId), ["bash eval-run.sh"]);
        yield* SlowClock.adjust("1 hour");
        assert.isTrue(yield* isOpen);

        detached.clear();
        yield* server.idleUntilClosed(workerId);
        assert.isFalse(yield* isOpen);
        assert.deepStrictEqual(yield* server.listed(workerId), []);
        assert.deepStrictEqual(yield* server.told(workerId), []);
        assert.deepStrictEqual(yield* server.runStatuses(workerId), ["completed"]);
      }),
    );
  }),
);

// Regression for #329
it.effect.each([
  { left: [DEV_SERVER], heldFor: "9 minutes" },
  { left: ["bash test-run.sh"], heldFor: "115 minutes" },
  { left: [DEV_SERVER, "bash test-run.sh"], heldFor: "115 minutes" },
] as const)(
  "#329 a forgotten process does not keep a finished worker open for good: $left",
  ({ left, heldFor }) =>
    withDatabase((dbPath) => {
      const detached = new Map<ThreadId, ReadonlyArray<string>>();
      return withWorkServer({ dbPath, restarted: false, detached }, (server) =>
        Effect.gen(function* () {
          yield* server.startLead;
          const { workerId, isOpen } = yield* server.delegate;
          detached.set(workerId, left);
          yield* server.finishTurn(workerId);
          yield* server.finishTurn(leadId);
          assert.strictEqual(yield* server.autoSettle(workerId), "kept open");
          yield* SlowClock.adjust(heldFor);
          assert.strictEqual(yield* server.autoSettle(workerId), "kept open");

          assert.isAtMost(yield* server.sweepUntilSettled(workerId), 10);
          yield* server.drain;
          assert.isFalse(yield* isOpen);
          const told = yield* server.told(workerId);
          assert.strictEqual(told.length, 1);
          for (const command of left) assert.include(told[0], command);
          assert.deepStrictEqual(yield* server.told(leadId), []);
        }),
      );
    }),
);

// Regression for #329
it.effect.each(["finishTurn", "failTurn"] as const)(
  "#329 Stop ends a command detached with &, and each thread hears once: after %s",
  (end) =>
    withDatabase((dbPath) => {
      const detached = new Map<ThreadId, ReadonlyArray<string>>();
      return withWorkServer({ dbPath, restarted: false, detached }, (server) =>
        Effect.gen(function* () {
          yield* server.startLead;
          const { workerId, isOpen } = yield* server.delegate;
          detached.set(workerId, ["bash eval-run.sh"]);
          yield* server[end](workerId);
          yield* server.finishTurn(leadId);
          yield* server.idleUntilListed(workerId);
          yield* server.stop(workerId);
          assert.isFalse(yield* isOpen);
          for (const threadId of [workerId, leadId]) {
            const told = yield* server.told(threadId);
            assert.strictEqual(told.length, 1, threadId);
            assert.include(told[0], "bash eval-run.sh");
          }
        }),
      );
    }),
);

// Regression for #329
it.effect("#329 a crash of the agent takes its detached command, and each thread hears once", () =>
  withDatabase((dbPath) => {
    const detached = new Map<ThreadId, ReadonlyArray<string>>();
    const crashed = new Set<ThreadId>();
    return withWorkServer({ dbPath, restarted: false, detached, crashed }, (server) =>
      Effect.gen(function* () {
        yield* server.startLead;
        const { workerId } = yield* server.delegate;
        detached.set(workerId, ["bash eval-run.sh"]);
        yield* server.finishTurn(workerId);
        yield* server.finishTurn(leadId);
        yield* server.idleUntilListed(workerId);
        crashed.add(workerId);
        yield* server.idleUntilClosed(workerId);
        yield* server.drain;
        for (const threadId of [workerId, leadId]) {
          const told = yield* server.told(threadId);
          assert.strictEqual(told.length, 1, threadId);
          assert.include(told[0], "bash eval-run.sh");
        }
        assert.deepStrictEqual(yield* server.listed(workerId), []);
      }),
    );
  }),
);

// Regression for #329
it.effect(
  "#329 a crash is told once with everything it took, also when storing it fails first",
  () =>
    withDatabase((dbPath) => {
      const detached = new Map<ThreadId, ReadonlyArray<string>>();
      const crashed = new Set<ThreadId>();
      return withWorkServer({ dbPath, restarted: false, detached, crashed }, (server) =>
        Effect.gen(function* () {
          yield* server.startLead;
          const { workerId } = yield* server.delegate;
          detached.set(workerId, ["bash eval-run.sh"]);
          yield* server.leaveRunning(workerId, ["count votes"]);
          yield* server.finishTurn(workerId);
          yield* server.finishTurn(leadId);
          crashed.add(workerId);
          yield* server.crashWhileWritesFail(workerId);
          for (const threadId of [workerId, leadId]) {
            const told = yield* server.told(threadId);
            assert.strictEqual(told.length, 1, threadId);
            assert.include(told[0], "bash eval-run.sh");
            assert.include(told[0], "count votes");
          }
        }),
      );
    }),
);

// Regression for #329
it.effect.each(["fails to unload", "is attached again"] as const)(
  "#329 a shared thread that %s keeps its commands listed, not lost",
  (kept) =>
    withDatabase((dbPath) => {
      const process = kept === "is attached again" ? "shared" : "shared and stuck";
      return withWorkServer({ dbPath, restarted: false, process }, (server) =>
        Effect.gen(function* () {
          const { workerId } = yield* workerLeavesRunning(server, ["run evals"]);
          if (kept === "is attached again") yield* server.attachAgainWhileDetaching(workerId);
          yield* server.dispatch({
            type: "thread.settle",
            commandId: server.commandId(),
            threadId: workerId,
          });
          yield* server.drain;
          assert.deepStrictEqual(yield* server.stillRuns(workerId), ["run evals"]);
          assert.deepStrictEqual(yield* server.listed(workerId), ["run evals"]);
          for (const threadId of [workerId, leadId])
            assert.deepStrictEqual(yield* server.told(threadId), []);
        }),
      );
    }),
);

// Regression for #329
it.effect("#329 a lead that was stopped hears without its held queue starting", () =>
  withDatabase((dbPath) =>
    withWorkServer({ dbPath, restarted: false }, (server) =>
      Effect.gen(function* () {
        yield* server.startLead;
        const { workerId } = yield* server.delegate;
        yield* server.leaveRunning(workerId, ["run evals"]);
        yield* server.finishTurn(workerId);
        yield* server.dispatch({
          type: "message.dispatch",
          commandId: server.commandId(),
          threadId: leadId,
          messageId: MessageId.make("message:lost-work-later"),
          text: "Then write the report",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* server.stop(leadId);
        yield* server.dispatch({
          type: "thread.settle",
          commandId: server.commandId(),
          threadId: workerId,
        });
        yield* server.drain;
        assert.strictEqual((yield* server.told(leadId)).length, 1);
        assert.include(yield* server.runStatuses(leadId), "queued");
      }),
    ),
  ),
);

// Regression for #329
it.effect.each(["own", "shared", "server that outlives its threads"] as const)(
  "#329 a person settling the worker ends its commands, and each thread hears once: %s process",
  (process) =>
    withDatabase((dbPath) =>
      withWorkServer({ dbPath, restarted: false, process }, (server) =>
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
          yield* server.drainPastRefusals(process === "server that outlives its threads" ? 2 : 0);
          assert.strictEqual(yield* isOpen, process !== "own");
          assert.deepStrictEqual(yield* server.stillRuns(workerId), []);
          assert.deepStrictEqual(yield* server.listed(workerId), []);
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
      const detached = new Map<ThreadId, ReadonlyArray<string>>();
      const { workerId } = yield* withWorkServer({ dbPath, restarted: false, detached }, (server) =>
        workerLeavesRunning(server, ["run evals"]).pipe(
          Effect.tap(({ workerId }) =>
            Effect.sync(() => detached.set(workerId, ["bash eval-run.sh"])),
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

// Regression for 38f926eafc
it.effect.each(["idling", "auto-settle", "a person settling"] as const)(
  "38f926eafc a command that just ended is not told as stopped when the session closes: by %s",
  (closedBy) =>
    withDatabase((dbPath) =>
      withWorkServer({ dbPath, restarted: false }, (server) =>
        Effect.gen(function* () {
          const { workerId, isOpen } = yield* workerLeavesRunning(server, ["sleep 300"]);
          yield* server.endBeforeItIsReported(workerId);
          assert.deepStrictEqual(yield* server.listed(workerId), ["sleep 300"]);

          if (closedBy === "idling") yield* server.idleUntilClosed(workerId);
          else if (closedBy === "auto-settle")
            assert.strictEqual(yield* server.autoSettle(workerId), "settled");
          else
            yield* server.dispatch({
              type: "thread.settle",
              commandId: server.commandId(),
              threadId: workerId,
            });
          yield* server.drain;

          assert.isFalse(yield* isOpen);
          assert.deepStrictEqual(yield* server.listed(workerId), []);
          for (const threadId of [workerId, leadId])
            assert.deepStrictEqual(yield* server.told(threadId), [], threadId);
        }),
      ),
    ),
);

// Regression for 38f926eafc
it.effect("38f926eafc a force stop still tells of a command that ended because it was killed", () =>
  withDatabase((dbPath) =>
    withWorkServer({ dbPath, restarted: false }, (server) =>
      Effect.gen(function* () {
        const { workerId, isOpen } = yield* workerLeavesRunning(server, ["count votes"]);
        yield* server.endBeforeItIsReported(workerId);
        yield* server.releaseAsForceStopDoes(workerId);
        assert.isFalse(yield* isOpen);
        for (const threadId of [workerId, leadId]) {
          const told = yield* server.told(threadId);
          assert.strictEqual(told.length, 1, threadId);
          assert.include(told[0], "count votes");
        }
      }),
    ),
  ),
);
