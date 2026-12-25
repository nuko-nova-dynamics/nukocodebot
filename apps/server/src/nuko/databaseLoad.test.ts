import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  layer as projectionStoreLayer,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ensureBotWakeBatch, makeBotWakeBatch } from "./botWakeBatch.ts";
import { makeLocalWorkerStallWatcher } from "./workerStallWatch.ts";

const withDatabaseFile = <A, E>(use: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-database-load-" });
    return yield* use.pipe(
      Effect.provide(Sqlite.layerFromPath(path.join(directory, "statev2.sqlite"))),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.live("a message is saved at once while failed wakes are looked up in a long history", () =>
  withDatabaseFile(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotWakeBatch(sql);
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 8000)
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        SELECT 'run:' || i, 'bot', i, 'codex', iif(i = 8000, 'failed', 'completed'),
          '2026-12-05T05:00:00.000Z', '2026-12-05T05:01:00.000Z',
          json_object('text', printf('%.1500c', 'x'))
        FROM n
      `;
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 8000)
        INSERT INTO nuko_bot_wakes
          (wake_key, bot_thread_id, text, notification_json, queued_at, batch_id, sent_at)
        SELECT 'wake:' || i, 'bot', iif(i = 8000, 'news', ''), '{}', i, 'batch:' || i, i FROM n
      `;
      const saveMessage = (id: string, runId: string) => sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${id}, 'bot', ${runId}, 'user', 0, '2026-12-05T05:00:00.000Z',
          '2026-12-05T05:00:00.000Z', '{}')
      `;
      yield* saveMessage("bot-wake:batch:8000", "run:8000");

      const lookup = yield* makeBotWakeBatch(sql)
        .toTellAgain(Date.parse("2026-12-06T05:00:00.000Z"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      const [waited] = yield* Effect.timed(saveMessage("owner-message", "run:7999"));

      assert.deepStrictEqual(
        (yield* Fiber.join(lookup)).map(({ batchId }) => batchId),
        ["batch:8000"],
      );
      assert.isBelow(Duration.toMillis(waited), 1_000);
    }),
  ),
);

it.effect("a quiet worker is reported, and workers that ended are not loaded", () =>
  withDatabaseFile(
    Effect.gen(function* () {
      const startedAt = "2026-12-05T05:00:00.000Z";
      yield* TestClock.setTime(Date.parse("2026-12-05T07:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const bot = ThreadId.make("bot");
      for (const [worker, status] of [
        ["quiet", "running"],
        ["ended", "completed"],
      ])
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES (${`run:${worker}`}, ${worker}, 1, 'codex', ${status}, ${startedAt}, '{}')
        `;
      const projections = yield* ProjectionStoreV2;
      const loaded: Array<ThreadId> = [];
      const alerts: Array<string> = [];
      const watcher = makeLocalWorkerStallWatcher({
        sql,
        homeEnvironmentId: Effect.succeed(EnvironmentId.make("home")),
        bots: {
          linkedWatches: Effect.succeed(new Map()),
          wakeLinkedLaunch: ({ notification }) =>
            Effect.sync(() => {
              alerts.push(notification.summary);
              return true;
            }),
        },
        projections: {
          listBots: () => Effect.succeed([{ threadId: bot, title: "Bot" }]),
          listGroupedWorkerIds: () =>
            Effect.succeed(["quiet", "ended"].map((worker) => ThreadId.make(worker))),
          listWorkingThreadIds: projections.listWorkingThreadIds,
          getRun: (_threadId, runId) =>
            Effect.succeed({
              id: runId,
              status: "running",
              requestedAt: DateTime.makeUnsafe(startedAt),
              startedAt: DateTime.makeUnsafe(startedAt),
            } as OrchestrationV2Run),
          getThreadRecords: () => Effect.die("the activity is read with SQL"),
        },
        threads: {
          getThreadShell: (threadId) =>
            Effect.sync(() => {
              loaded.push(threadId);
              return {
                id: threadId,
                title: threadId,
                deletedAt: null,
                archivedAt: null,
                lineage: { relationshipToParent: null },
                activeRunId: threadId === "quiet" ? RunId.make("run:quiet") : null,
                activeProviderThreadId: null,
                pendingBackgroundTasks: [],
              } as unknown as OrchestrationV2ThreadShell;
            }),
        },
      });
      yield* watcher.check();
      assert.deepStrictEqual(alerts, ["quiet looks stalled"]);
      assert.deepStrictEqual(loaded, [ThreadId.make("quiet")]);
    }).pipe(Effect.provide(projectionStoreLayer.pipe(Layer.provide(NodeCrypto.layerDigest)))),
  ),
);
