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
