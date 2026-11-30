import {
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  guardLinkedWorkerWake,
  guardWorkerMoveDispatch,
  SOURCE_LEASE_MS,
  withBotWorkerMoveLock,
  workerMoveStore,
} from "./store.ts";

const threadId = ThreadId.make("worker");
const commandId = CommandId.make("fixture");
const send: OrchestrationV2ServerCommand = {
  type: "message.dispatch",
  threadId,
  commandId,
  messageId: MessageId.make("fixture"),
  attachments: [],
  text: "Work",
  dispatchMode: { type: "start_immediately" },
  createdBy: "user",
  creationSource: "web",
};

it.effect("keeps visits available during the lease, then accepts a message on the source", () =>
  Effect.gen(function* () {
    const sql = yield* workerMoveStore;
    const guard = yield* guardWorkerMoveDispatch(
      (command) => Effect.succeed(command.type),
      () => threadId,
      OrchestratorDispatchError,
    );
    const now = yield* Clock.currentTimeMillis;
    yield* sql`INSERT INTO nuko_worker_move_peers VALUES (${threadId}, 'move', 'home', 'bot', 'reserved', ${String(now + SOURCE_LEASE_MS)})`;
    assert.match(String((yield* Effect.flip(guard(send))).cause), /action release/u);
    const visit = { type: "thread.visit", commandId, threadId } as OrchestrationV2ServerCommand;
    assert.equal(yield* guard(visit), "thread.visit");
    yield* TestClock.adjust(SOURCE_LEASE_MS);
    assert.equal(yield* guard(send), "message.dispatch");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses new work on a moved source and permits housekeeping", () =>
  Effect.gen(function* () {
    const sql = yield* workerMoveStore;
    const guard = yield* guardWorkerMoveDispatch(
      (command) => Effect.succeed(command.type),
      () => threadId,
      OrchestratorDispatchError,
    );
    yield* sql`INSERT INTO nuko_worker_move_peers VALUES (${threadId}, 'move', 'home', 'bot', 'moved', 'new-address')`;
    assert.match(String((yield* Effect.flip(guard(send))).cause), /new-address/u);
    for (const type of ["thread.archive", "thread.delete", "thread.settle"] as const)
      assert.equal(yield* guard({ type, commandId, threadId }), type);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "skips a locked worker without delaying another watch or muting a released preparation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* workerMoveStore;
        const bot = ThreadId.make("bot");
        yield* sql`INSERT INTO nuko_worker_moves
      (bot_thread_id, source_environment, source_thread, destination_environment, move_id, work_id, phase)
      VALUES (${bot}, 'source', ${threadId}, 'target', 'move', 'item', 'preparing')`;
        const watched: string[] = [];
        const read = (target: ThreadId) =>
          guardLinkedWorkerWake(
            sql,
            bot,
            "source",
            target,
          )(Effect.sync(() => watched.push(target)));
        const acquired = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        yield* withBotWorkerMoveLock(
          bot,
          "source",
          threadId,
          Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(done))),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(acquired);
        yield* read(threadId);
        yield* read(ThreadId.make("another"));
        assert.deepEqual(watched, ["another"]);
        yield* Deferred.succeed(done, undefined);
        yield* withBotWorkerMoveLock(bot, "source", threadId, Effect.void);
        yield* read(threadId);
        assert.deepEqual(watched, ["another", "worker"]);
      }),
    ).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("lets the user archive or delete staged and discarded destinations", () =>
  Effect.gen(function* () {
    const sql = yield* workerMoveStore;
    const guard = yield* guardWorkerMoveDispatch(
      (command) => Effect.succeed(command.type),
      () => threadId,
      OrchestratorDispatchError,
    );
    for (const state of ["staged", "discarded"]) {
      yield* sql`INSERT OR REPLACE INTO nuko_worker_move_peers VALUES (${threadId}, 'move', 'home', 'bot', ${state}, '')`;
      assert.match(String((yield* Effect.flip(guard(send))).cause), /archive or delete/u);
      for (const type of ["thread.archive", "thread.delete"] as const)
        assert.equal(yield* guard({ type, commandId, threadId }), type);
    }
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
