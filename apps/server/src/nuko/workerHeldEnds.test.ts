import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { SqlClient } from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ensureWorkerHeldEnds, makeWorkerHeldEnds } from "./workerHeldEnds.ts";

const runtime = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
);

const startWorker = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("worker");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
  const thread: OrchestrationV2AppThread = {
    id: threadId,
    projectId: ProjectId.make("project"),
    title: "Worker",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    activeProviderThreadId: null,
    branch: null,
    worktreePath: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
  const run: OrchestrationV2Run = {
    id: RunId.make("initial"),
    threadId,
    ordinal: 1,
    status: "running",
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    rootNodeId: null,
    activeAttemptId: null,
    userMessageId: MessageId.make("input"),
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make("thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
      {
        id: EventId.make("run"),
        type: "run.created",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: run,
      },
    ],
  });
  return { sink, run, threadId, now };
});

const completeWorker = (
  { sink, run, threadId, now }: Effect.Success<typeof startWorker>,
  eventId: string,
) =>
  sink.write({
    commandId: CommandId.make(eventId),
    events: [
      {
        id: EventId.make(eventId),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      },
    ],
  });

it.effect(
  "the event transaction stages a new completion without a milestone and never stages the same run again",
  () =>
    Effect.gen(function* () {
      const worker = yield* startWorker;
      const { threadId, run } = worker;
      const store = makeWorkerHeldEnds(yield* SqlClient);
      yield* completeWorker(worker, "completed");
      expect(yield* store.get(threadId)).toMatchObject({ runId: run.id, held: 0 });
      yield* store.remove(threadId, run.id);
      yield* completeWorker(worker, "later-update");
      expect(yield* store.get(threadId)).toBeUndefined();
    }).pipe(Effect.provide(runtime)),
);

it.effect(
  "a staging insert failure preserves the core commit and the next completion stages normally",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const store = makeWorkerHeldEnds(sql);
      const worker = yield* startWorker;
      const { sink, run, threadId, now } = worker;
      yield* sql`CREATE VIEW nuko_worker_held_ends AS SELECT 'broken' AS thread_id`;
      yield* completeWorker(worker, "faulted-stage");
      expect((yield* projections.getRun(threadId, run.id))?.status).toBe("completed");
      const saved = yield* Stream.runCollect(
        sink.readByCommandId({ commandId: CommandId.make("faulted-stage") }),
      );
      expect(saved.map(({ event }) => event.id)).toEqual([EventId.make("faulted-stage")]);
      expect(yield* store.get(threadId)).toMatchObject({ runId: run.id, held: 0 });
      yield* store.hold(threadId, run.id);
      expect(yield* store.get(threadId)).toMatchObject({ runId: run.id, held: 1 });
      yield* sql`DROP VIEW nuko_worker_held_ends`;

      const next = { ...run, id: RunId.make("next"), ordinal: 2 };
      yield* sink.write({
        events: [
          {
            id: EventId.make("next-run"),
            type: "run.created",
            threadId,
            runId: next.id,
            occurredAt: now,
            payload: next,
          },
        ],
      });
      yield* completeWorker({ ...worker, run: next }, "healthy-stage");
      expect(yield* store.get(threadId)).toMatchObject({ runId: next.id, held: 0 });
      expect(yield* store.all).toEqual([{ threadId }]);
    }).pipe(Effect.provide(runtime)),
);

// SQLITE_FULL, SQLITE_IOERR and SQLITE_NOMEM may end the whole transaction; RAISE(ROLLBACK) does that deterministically.
it.effect(
  "a staging failure that ends the event transaction fails the write and commits no projection rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const worker = yield* startWorker;
      const { sink, run, threadId } = worker;
      yield* ensureWorkerHeldEnds(sql);
      yield* sql`
        CREATE TEMP TRIGGER nuko_full BEFORE INSERT ON nuko_worker_held_ends
        BEGIN SELECT RAISE(ROLLBACK, 'database or disk is full'); END
      `;
      const exit = yield* Effect.exit(completeWorker(worker, "lost-transaction"));
      expect(exit._tag).toBe("Failure");
      expect((yield* projections.getRun(threadId, run.id))?.status).toBe("running");
      const saved = yield* Stream.runCollect(
        sink.readByCommandId({ commandId: CommandId.make("lost-transaction") }),
      );
      expect(saved).toHaveLength(0);

      yield* sql`DROP TRIGGER nuko_full`;
      yield* completeWorker(worker, "after-recovery");
      expect((yield* projections.getRun(threadId, run.id))?.status).toBe("completed");
      expect(yield* makeWorkerHeldEnds(sql).get(threadId)).toMatchObject({ runId: run.id });
    }).pipe(Effect.provide(runtime)),
);

it.effect(
  "a failed stage for an update of an already completed run does not hide a newer staged end",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const store = makeWorkerHeldEnds(sql);
      const worker = yield* startWorker;
      const { sink, run, threadId, now } = worker;
      yield* completeWorker(worker, "first-end");
      yield* store.remove(threadId, run.id);
      const next = { ...run, id: RunId.make("next"), ordinal: 2 };
      yield* sink.write({
        events: [
          {
            id: EventId.make("next-run"),
            type: "run.created",
            threadId,
            runId: next.id,
            occurredAt: now,
            payload: next,
          },
        ],
      });
      yield* completeWorker({ ...worker, run: next }, "next-end");
      yield* store.hold(threadId, next.id);

      yield* sql`ALTER TABLE nuko_worker_held_ends RENAME TO nuko_worker_held_ends_saved`;
      yield* sql`CREATE VIEW nuko_worker_held_ends AS SELECT 'broken' AS thread_id`;
      // Only the delegated-completion field changes on the already completed first run.
      yield* completeWorker(worker, "first-run-cohort-closed");
      yield* sql`DROP VIEW nuko_worker_held_ends`;
      yield* sql`ALTER TABLE nuko_worker_held_ends_saved RENAME TO nuko_worker_held_ends`;

      expect(yield* store.get(threadId)).toMatchObject({ runId: next.id, held: 1 });
      yield* store.remove(threadId, next.id);
      expect(yield* store.get(threadId)).toBeUndefined();
    }).pipe(Effect.provide(runtime)),
);

it.effect("a failed stage for a subagent thread keeps no fallback end", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const worker = yield* startWorker;
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.lineage.relationshipToParent', 'subagent')
      WHERE thread_id = ${worker.threadId}
    `;
    yield* sql`CREATE VIEW nuko_worker_held_ends AS SELECT 'broken' AS thread_id`;
    yield* completeWorker(worker, "subagent-end");
    yield* sql`DROP VIEW nuko_worker_held_ends`;
    yield* ensureWorkerHeldEnds(sql);
    expect(yield* makeWorkerHeldEnds(sql).get(worker.threadId)).toBeUndefined();
  }).pipe(Effect.provide(runtime)),
);
