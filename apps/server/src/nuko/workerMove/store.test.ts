import * as SlowClock from "../../../testkit/slowClock.ts";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { assert, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { moveConversation } from "./conversation.ts";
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
    yield* SlowClock.adjust(SOURCE_LEASE_MS);
    assert.equal(yield* guard(send), "message.dispatch");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "refuses new work on moved, staged, or discarded workers while permitting housekeeping",
  () =>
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

      for (const state of ["staged", "discarded"]) {
        yield* sql`INSERT OR REPLACE INTO nuko_worker_move_peers VALUES (${threadId}, 'move', 'home', 'bot', ${state}, '')`;
        assert.match(String((yield* Effect.flip(guard(send))).cause), /archive or delete/u);
        for (const type of ["thread.archive", "thread.delete"] as const)
          assert.equal(yield* guard({ type, commandId, threadId }), type);
      }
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

it("masks private keys and keeps assignment + latest update within the escaped JSON budget", () => {
  const key = "-----BEGIN PRIVATE KEY-----\nfixture-only-value\n-----END PRIVATE KEY-----";
  const masked = moveConversation([
    ["User", key],
    ["Assistant", "I saved the edit."],
  ]);
  expect(masked.masked).toBe(true);
  expect(masked.conversation).not.toContain("fixture-only-value");
  expect(masked.conversation).toContain("I saved the edit.");

  const omitted = moveConversation(
    [
      ["User", "older"],
      ["User", "\n".repeat(120)],
      ["Assistant", "newest"],
    ],
    60,
  );
  expect(omitted.conversation).toBe('[["User","older"],["Assistant","newest"]]');
  expect(omitted.omitted).toBe(1);

  const shortened = moveConversation(
    [
      ["User", "assignment" + "x".repeat(120)],
      ["Assistant", "x".repeat(120) + "latest"],
    ],
    60,
  );
  expect(shortened.shortened).toBe(true);
  expect(shortened.conversation).toContain("assignment");
  expect(shortened.conversation).toContain("latest");
  expect(shortened.conversation.length).toBeLessThanOrEqual(60);
});
