import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ensureRsiTables,
  findNextQueuedEvaluatableImprovement,
  getActivePolicyCheckpoint,
  getRsiBudget,
  listActiveImprovementsAllBots,
  listDreamReports,
  listEvaluations,
  listImprovements,
  listKnownRsiBotIds,
  listPolicyCheckpoints,
  listRecipeSummaries,
  listWeaknesses,
  readRecipeTotals,
  readTelemetrySummary,
  setImprovementApprovalQuestionId,
} from "./store.ts";

const withWalFileDb = <A, E>(
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-rsi-reader-pool-" });
    const filename = path.join(dir, "state.sqlite");
    const layer = NodeSqliteClient.layer({
      filename,
      readerWorker: true,
      writerWorker: true,
    });
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      return yield* use(sql);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("RSI store reader-pool SELECTs", () => {
  it.live("all 13 read-only RSI store queries return while the writer holds a transaction", () =>
    withWalFileDb((sql) =>
      Effect.gen(function* () {
        yield* ensureRsiTables(sql);
        const botId = ThreadId.make("bot-rsi-reader");
        const nowIso = "2026-12-25T10:00:00.000Z";
        yield* sql`
          INSERT INTO nuko_rsi_improvements (
            id, bot_thread_id, domain, stage, risk_tier, title, hypothesis,
            target_artifact, change_summary, change_payload_json, created_at, updated_at
          ) VALUES (
            'imp-1', ${botId}, 'behavior', 'verified', 'medium', 'Test improvement', 'Hypothesis',
            'behavior', 'Summary', '{}', ${nowIso}, ${nowIso}
          )
        `;

        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const writer = yield* Effect.forkChild(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`UPDATE nuko_rsi_improvements SET title = 'Locked' WHERE id = 'imp-1'`;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }),
          ),
        );
        yield* Deferred.await(entered);

        const [
          budget,
          weaknesses,
          improvements,
          allActive,
          nextQueued,
          checkpoints,
          activePolicy,
          evals,
          dreams,
          telemetry,
          recipes,
          recipeTotals,
          knownBots,
        ] = yield* Effect.all([
          getRsiBudget(sql, botId),
          listWeaknesses(sql, botId),
          listImprovements(sql, botId),
          listActiveImprovementsAllBots(sql),
          findNextQueuedEvaluatableImprovement(sql, botId),
          listPolicyCheckpoints(sql, botId),
          getActivePolicyCheckpoint(sql, botId, "behavior"),
          listEvaluations(sql, botId),
          listDreamReports(sql, botId),
          readTelemetrySummary(sql, botId, 7),
          listRecipeSummaries(sql, botId),
          readRecipeTotals(sql, botId),
          listKnownRsiBotIds(sql),
        ]);

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(writer);

        assert.strictEqual(budget.botThreadId, botId);
        assert.deepStrictEqual(weaknesses, []);
        assert.strictEqual(improvements.length, 1);
        assert.strictEqual(allActive.length, 1);
        assert.isNull(nextQueued);
        assert.deepStrictEqual(checkpoints, []);
        assert.isNull(activePolicy);
        assert.deepStrictEqual(evals, []);
        assert.deepStrictEqual(dreams, []);
        assert.strictEqual(telemetry.totalTurns, 0);
        assert.deepStrictEqual(recipes, []);
        assert.strictEqual(recipeTotals.totalCount, 0);
        assert.deepStrictEqual(knownBots, [botId]);

        const attached = yield* setImprovementApprovalQuestionId(sql, botId, "imp-1", "q-1", 1);
        assert.isTrue(attached);
        const cleared = yield* setImprovementApprovalQuestionId(sql, botId, "imp-1", null);
        assert.isTrue(cleared);
      }),
    ),
  );
});
