import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { NukoWaitingOnBot } from "@t3tools/contracts/nuko/botChat";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { nukoWaitingOnBots } from "./waitingOnBots.ts";

const asker = ThreadId.make("bot-asker");
const botAlpha = ThreadId.make("bot-alpha");
const botBeta = ThreadId.make("bot-beta");
const botDeleted = ThreadId.make("bot-deleted");
const workerThread = ThreadId.make("worker-1");
const projectId = ProjectId.make("project-1");
const nowIso = "2026-12-20T00:00:00.000Z";

let nextSeq = 1;
const makeRunEvent = (
  type: "run.created" | "run.updated",
  run: Partial<OrchestrationV2Run> & {
    readonly id: RunId;
    readonly threadId: ThreadId;
    readonly status: OrchestrationV2Run["status"];
  },
): OrchestrationV2DomainEvent => {
  const seq = nextSeq++;
  const requestedAt = run.requestedAt ?? DateTime.makeUnsafe(Date.UTC(2026, 11, 20, 0, 0, 0));
  return {
    id: EventId.make(`evt-${seq}`),
    threadId: run.threadId,
    occurredAt: requestedAt,
    type,
    payload: {
      ordinal: 1,
      provider: "claude",
      providerThreadId: null,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      ...run,
      requestedAt,
    } as OrchestrationV2Run,
  };
};

const makeUserMessageEvent = (
  message: Partial<OrchestrationV2ConversationMessage> & {
    readonly id: MessageId;
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
  },
): OrchestrationV2DomainEvent => {
  const seq = nextSeq++;
  const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 20, 0, 0, 0));
  return {
    id: EventId.make(`evt-${seq}`),
    threadId: message.threadId,
    occurredAt: at,
    type: "message.updated",
    payload: {
      role: "user",
      text: "hello",
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: at,
      nodeId: null,
      ...message,
    } as OrchestrationV2ConversationMessage,
  };
};

const seedThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const insertThread = (
    threadId: ThreadId,
    title: string,
    isBot: boolean,
    deletedAt: string | null = null,
  ) =>
    sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, deleted_at, payload_json
    ) VALUES (
      ${threadId}, ${projectId}, ${title}, 'claude', 'full-access', 'default',
      ${nowIso}, ${nowIso}, ${deletedAt},
      ${JSON.stringify(isBot ? { botConfig: { enabled: true, muteChildren: false } } : {})}
    )`;
  yield* insertThread(asker, "Asker", true);
  yield* insertThread(botAlpha, "Alpha", true);
  yield* insertThread(botBeta, "Beta", true);
  yield* insertThread(botDeleted, "Deleted", true, nowIso);
  yield* insertThread(workerThread, "Worker", false);
});

const spySql = (sql: SqlClient.SqlClient, onQuery: Queue.Queue<void>) => {
  let count = 0;
  const wrapped = new Proxy(sql, {
    apply(target, thisArg, args) {
      count += 1;
      Queue.offerUnsafe(onQuery, undefined);
      return Reflect.apply(target, thisArg, args);
    },
  });
  return {
    sql: wrapped,
    getCount: () => count,
    reset: () => {
      count = 0;
    },
  };
};

describe("nukoWaitingOnBots", () => {
  it.effect(
    "matches ordering across direct and linked-continuation waits while skipping deleted bots and workers",
    () =>
      Effect.gen(function* () {
        yield* seedThreads;
        const sql = yield* SqlClient.SqlClient;

        yield* sql`INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
        ) VALUES
          ('run-beta-origin', ${botBeta}, 1, 'claude', 'completed', '2026-12-20T00:00:10.000Z', '2026-12-20T00:00:15.000Z', '{}'),
          ('run-beta-cont', ${botBeta}, 2, 'claude', 'running', '2026-12-20T00:01:00.000Z', NULL,
            ${JSON.stringify({ backgroundContinuationOfRunId: "run-beta-origin" })}),
          ('run-beta-later', ${botBeta}, 3, 'claude', 'queued', '2026-12-20T00:03:00.000Z', NULL,
            ${JSON.stringify({ nukoAskingRuns: [{ botThreadId: asker, originRunId: "orig-1" }] })}),
          ('run-alpha-1', ${botAlpha}, 1, 'claude', 'running', '2026-12-20T00:02:00.000Z', NULL,
            ${JSON.stringify({ nukoAskingRuns: [{ botThreadId: asker, originRunId: "orig-2" }] })}),
          ('run-deleted-1', ${botDeleted}, 1, 'claude', 'running', '2026-12-20T00:00:01.000Z', NULL,
            ${JSON.stringify({ nukoAskingRuns: [{ botThreadId: asker, originRunId: "orig-3" }] })}),
          ('run-worker-1', ${workerThread}, 1, 'claude', 'running', '2026-12-20T00:00:02.000Z', NULL,
            ${JSON.stringify({ nukoAskingRuns: [{ botThreadId: asker, originRunId: "orig-4" }] })})
        `;
        yield* sql`INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'msg-beta-linked', ${botBeta}, 'run-beta-origin', 'user', 0, ${nowIso}, ${nowIso},
          ${JSON.stringify({
            linkedSender: {
              environmentId: EnvironmentId.make("env-remote"),
              threadId: asker,
              title: "Asker",
              nukoBot: {},
            },
          })}
        )`;

        const [initial] = yield* nukoWaitingOnBots(sql, Stream.empty, asker).pipe(
          Stream.runCollect,
        );
        assert.deepStrictEqual(initial, [
          { threadId: botBeta, name: "Beta" },
          { threadId: botAlpha, name: "Alpha" },
        ]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("avoids SQL queries for own-thread, repeated unfinished, and non-linked events", () =>
    Effect.gen(function* () {
      yield* seedThreads;
      const rawSql = yield* SqlClient.SqlClient;
      const sqlRan = yield* Queue.unbounded<void>();
      const spied = spySql(rawSql, sqlRan);
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const emissions = yield* Queue.unbounded<ReadonlyArray<NukoWaitingOnBot>>();

      const fiber = yield* nukoWaitingOnBots(spied.sql, Stream.fromQueue(events), asker).pipe(
        Stream.runForEach((entry) => Queue.offer(emissions, entry)),
        Effect.forkChild,
      );

      assert.deepStrictEqual(yield* Queue.take(emissions), []);
      yield* Queue.take(sqlRan);
      assert.strictEqual(spied.getCount(), 1);
      spied.reset();

      yield* Queue.offer(
        events,
        makeRunEvent("run.created", {
          id: RunId.make("own-1"),
          threadId: asker,
          status: "running",
        }),
      );
      yield* Queue.offer(
        events,
        makeRunEvent("run.updated", {
          id: RunId.make("own-1"),
          threadId: asker,
          status: "completed",
        }),
      );
      yield* Queue.offer(
        events,
        makeUserMessageEvent({
          id: MessageId.make("msg-plain"),
          threadId: botAlpha,
          runId: RunId.make("other-run"),
        }),
      );

      const workerRunId = RunId.make("w-run-1");
      yield* Queue.offer(
        events,
        makeRunEvent("run.created", { id: workerRunId, threadId: workerThread, status: "queued" }),
      );
      yield* Queue.take(sqlRan);
      assert.strictEqual(spied.getCount(), 1);
      spied.reset();

      for (const status of ["preparing", "starting", "running", "waiting", "completed"] as const) {
        yield* Queue.offer(
          events,
          makeRunEvent("run.updated", { id: workerRunId, threadId: workerThread, status }),
        );
      }

      const alphaRunId = RunId.make("alpha-live");
      yield* rawSql`INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
      ) VALUES (
        ${alphaRunId}, ${botAlpha}, 10, 'claude', 'running', '2026-12-20T00:05:00.000Z', NULL, '{}'
      )`;
      yield* Queue.offer(
        events,
        makeRunEvent("run.created", { id: alphaRunId, threadId: botAlpha, status: "running" }),
      );
      yield* Queue.take(sqlRan);
      yield* Queue.take(sqlRan);
      assert.strictEqual(spied.getCount(), 2);

      yield* rawSql`UPDATE orchestration_v2_projection_runs
        SET payload_json = ${JSON.stringify({ nukoAskingRuns: [{ botThreadId: asker, originRunId: "o-1" }] })}
        WHERE run_id = ${alphaRunId}`;
      yield* Queue.offer(
        events,
        makeRunEvent("run.updated", {
          id: alphaRunId,
          threadId: botAlpha,
          status: "running",
          nukoAskingRuns: [{ botThreadId: asker, originRunId: RunId.make("o-1") }],
        }),
      );
      assert.deepStrictEqual(yield* Queue.take(emissions), [{ threadId: botAlpha, name: "Alpha" }]);

      yield* rawSql`UPDATE orchestration_v2_projection_threads
        SET title = 'Alpha Renamed'
        WHERE thread_id = ${botAlpha}`;
      yield* Queue.offer(events, {
        id: EventId.make(`evt-${nextSeq++}`),
        threadId: botAlpha,
        occurredAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 20, 0, 5, 30)),
        type: "thread.metadata-updated",
        payload: { id: botAlpha, title: "Alpha Renamed" } as OrchestrationV2AppThread,
      });
      assert.deepStrictEqual(yield* Queue.take(emissions), [
        { threadId: botAlpha, name: "Alpha Renamed" },
      ]);

      yield* rawSql`UPDATE orchestration_v2_projection_runs
        SET status = 'completed', completed_at = '2026-12-20T00:06:00.000Z'
        WHERE run_id = ${alphaRunId}`;
      yield* Queue.offer(
        events,
        makeRunEvent("run.updated", { id: alphaRunId, threadId: botAlpha, status: "completed" }),
      );
      assert.deepStrictEqual(yield* Queue.take(emissions), []);

      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
