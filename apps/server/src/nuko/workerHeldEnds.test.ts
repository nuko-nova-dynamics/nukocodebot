import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { makeWorkerHeldEnds } from "./workerHeldEnds.ts";

const runtime = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
);

const startWorker = Effect.fnUntraced(function* (id = "worker") {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(id);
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
    id: RunId.make(`${id}:initial`),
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
        id: EventId.make(`${id}:thread`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
      {
        id: EventId.make(`${id}:run`),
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

type Worker = Effect.Success<ReturnType<typeof startWorker>>;

const completion = ({ run, threadId, now }: Worker, eventId: string) =>
  ({
    id: EventId.make(eventId),
    type: "run.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: { ...run, status: "completed", completedAt: now },
  }) as const;

// Further workers complete in the same event transaction.
const completeWorker = (worker: Worker, eventId: string, ...others: ReadonlyArray<Worker>) =>
  worker.sink.write({
    commandId: CommandId.make(eventId),
    events: [
      completion(worker, eventId),
      ...others.map((other) => completion(other, `${eventId}:${other.threadId}`)),
    ],
  });

it.effect(
  "the event transaction stages a new completion without a milestone and never stages the same run again",
  () =>
    Effect.gen(function* () {
      const worker = yield* startWorker();
      const { threadId, run } = worker;
      const store = makeWorkerHeldEnds(yield* SqlClient.SqlClient);
      yield* completeWorker(worker, "completed");
      expect(yield* store.get(threadId)).toMatchObject({ runId: run.id, held: 0 });
      yield* store.remove(threadId, run.id);
      yield* completeWorker(worker, "later-update");
      expect(yield* store.get(threadId)).toBeUndefined();
    }).pipe(Effect.provide(runtime)),
);

it.effect(
  "the event transaction stages a later turn's cancel over an earlier turn's held end, once",
  () =>
    Effect.gen(function* () {
      const worker = yield* startWorker();
      const { sink, run, threadId, now } = worker;
      const store = makeWorkerHeldEnds(yield* SqlClient.SqlClient);
      yield* completeWorker(worker, "completed");
      yield* store.hold(threadId, run.id);
      const next = { ...run, id: RunId.make("next"), ordinal: 2 };
      const cancel = (eventId: string) =>
        sink.write({
          events: [
            {
              id: EventId.make(eventId),
              type: "run.updated",
              threadId,
              runId: next.id,
              occurredAt: now,
              payload: { ...next, status: "cancelled", completedAt: now },
            },
          ],
        });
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
      yield* cancel("cut");
      expect(yield* store.get(threadId)).toMatchObject({ runId: next.id, held: 0 });
      yield* store.remove(threadId, next.id);
      yield* cancel("later-update");
      expect(yield* store.get(threadId)).toBeUndefined();
    }).pipe(Effect.provide(runtime)),
);

it.effect(
  "a staging insert failure preserves the core commit and the next completion stages normally",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const store = makeWorkerHeldEnds(sql);
      const worker = yield* startWorker();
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
      expect((yield* store.all).map((row) => row.threadId)).toEqual([threadId]);
    }).pipe(Effect.provide(runtime)),
);
