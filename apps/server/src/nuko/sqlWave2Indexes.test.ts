import { describe, expect, it } from "@effect/vitest";
import { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ensureBotChatTables, insertSave } from "./botChat/store.ts";
import { ensureRuleCopies, makeRuleCopies } from "./botChat/ruleCopies.ts";
import {
  insertRequest,
  openRequests,
  requestForChild,
  requestStore,
  updateRequest,
  type BoxRequestRow,
} from "./boxes/requests.ts";
import { boxStore, boxesIn, insertBox, isDeletedBox, updateBox } from "./boxes/store.ts";
import { ensureUsageTables, readSpend } from "./boxes/usage.ts";
import {
  attachRecallPromotionStore,
  persistRecallPromotionStats,
  recordRecallPromotionHitsSync,
  resetRecallPromotionStoreForTest,
  type RecallStatRecord,
} from "./memory/recallPromotion.ts";
import {
  ensureRoutineTables,
  insertOccurrence,
  insertRoutineOwner,
  occurrenceSummaries,
  recentOccurrences,
  recentRunThreadIds,
  unfinishedOccurrences,
  unhandledWakes,
} from "./routines/routineStore.ts";
import { ensureRsiTables } from "./rsi/store.ts";

const withDb = <A, E>(
  run: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* run(sql);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const planDetails = (
  sql: SqlClient.SqlClient,
  query: string,
  params: ReadonlyArray<unknown> = [],
) =>
  sql
    .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params)
    .pipe(Effect.map((rows) => rows.map((row) => row.detail)));

const countSqlCalls = (sql: SqlClient.SqlClient) => {
  let count = 0;
  const wrapped = new Proxy(sql, {
    apply(target, thisArg, args) {
      count += 1;
      return Reflect.apply(target, thisArg, args);
    },
    get(target, prop, receiver) {
      if (prop === "unsafe") {
        return (...args: ReadonlyArray<unknown>) => {
          count += 1;
          return Reflect.apply(target.unsafe, target, args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { sql: wrapped, count: () => count };
};

describe("Wave 2 SQL indexes and lossless query optimizations", () => {
  it.effect("ruleCopies uses partial index and skips findSave when no rules are retired", () =>
    withDb((sql) =>
      Effect.gen(function* () {
        yield* ensureBotChatTables(sql);
        yield* ensureRuleCopies(sql, undefined);
        const bot = ThreadId.make("bot-rule-perf");
        for (let i = 0; i < 40; i += 1) {
          yield* insertSave(sql, {
            save_id: `save-${i}`,
            bot_thread_id: bot,
            created_at: `2026-12-01T00:00:${String(i).padStart(2, "0")}.000Z`,
            memory: i < 5 ? "shared" : "own",
            text: `Rule or fact line ${i}`,
            hindsight_bank: null,
            destinations: [],
            knowledge_id: null,
            rule_proposal_id: i < 5 ? `prop-${i}` : null,
            hindsight_document: null,
          });
        }
        const plan = yield* planDetails(
          sql,
          `SELECT save_id, text FROM nuko_memory_saves
           WHERE rule_proposal_id IS NOT NULL AND status != 'removed'`,
        );
        expect(plan.join(" | ")).toContain("nuko_memory_saves_rule_proposal");

        const counted = countSqlCalls(sql);
        const copies = makeRuleCopies({
          sql: counted.sql,
          memory: Option.none(),
          hindsightBank: undefined,
          destinations: [],
          removeSave: () => Effect.void,
        });
        yield* copies.forgetRetired;
        const firstRunQueries = counted.count();
        yield* copies.forgetRetired;
        const secondRunQueries = counted.count() - firstRunQueries;
        expect(secondRunQueries).toBe(1);
      }),
    ),
  );

  it.effect("routineStore hot queries are indexed and 0-diff including tie-breaking", () =>
    withDb((sql) =>
      Effect.gen(function* () {
        yield* ensureRoutineTables(sql);
        const botA = ThreadId.make("bot-a");
        const botB = ThreadId.make("bot-b");
        const task1 = ScheduledTaskId.make("task-1");
        const task2 = ScheduledTaskId.make("task-2");
        yield* insertRoutineOwner(sql, task1, botA);
        yield* insertRoutineOwner(sql, task2, botB);

        const emptyRecent = yield* recentOccurrences(sql, 3);
        expect(emptyRecent.size).toBe(0);

        yield* insertOccurrence(sql, {
          occurrenceId: "t1-old-running",
          taskId: task1,
          threadId: ThreadId.make("thr-t1-old-running"),
          messageId: null,
          state: "launching",
          startedAt: "2026-12-01T00:00:00.000Z",
        });
        yield* sql`
          UPDATE nuko_routine_runs SET state = 'running' WHERE occurrence_id = 't1-old-running'
        `;

        for (const [id, taskId, ts, state, wakeState, handledAt, text, skipReason] of [
          ["t1-tie-a", task1, "2026-12-01T02:00:00.000Z", "settled", "none", null, "tie-a", null],
          [
            "t1-tie-b",
            task1,
            "2026-12-01T02:00:00.000Z",
            "settled",
            "pending",
            null,
            "tie-b",
            null,
          ],
          ["t1-tie-c", task1, "2026-12-01T02:00:00.000Z", "settled", "sent", null, "tie-c", null],
          ["t1-skip-1", task1, "2026-12-01T01:00:00.000Z", "skipped", "none", null, null, "skip-1"],
          [
            "t1-skip-2a",
            task1,
            "2026-12-01T03:00:00.000Z",
            "skipped",
            "none",
            null,
            null,
            "skip-2a",
          ],
          [
            "t1-skip-2b",
            task1,
            "2026-12-01T03:00:00.000Z",
            "abandoned",
            "none",
            null,
            null,
            "skip-2b",
          ],
          [
            "t2-run-1",
            task2,
            "2026-12-01T04:00:00.000Z",
            "settled",
            "sent",
            "2026-12-01T04:05:00.000Z",
            "handled",
            null,
          ],
          [
            "t2-run-2",
            task2,
            "2026-12-01T05:00:00.000Z",
            "settled",
            "sent",
            null,
            "unhandled-b",
            null,
          ],
        ] as const) {
          yield* sql`
            INSERT INTO nuko_routine_runs
              (occurrence_id, task_id, thread_id, state, started_at, settled_at, skip_reason,
               result_kind, result_text, wake_state, handled_at, needs_owner_now)
            VALUES (${id}, ${taskId}, ${state === "skipped" ? null : `thr-${id}`}, ${state}, ${ts},
              ${state === "settled" ? ts : null}, ${skipReason},
              ${state === "settled" ? "nothing" : null}, ${text}, ${wakeState}, ${handledAt}, 0)
          `;
        }

        for (const perRoutine of [0, 2, 3, 10]) {
          const expectedRows = yield* sql<{
            task_id: string;
            thread_id: string | null;
            state: string;
            started_at: string;
            settled_at: string | null;
            skip_reason: string | null;
            result_kind: string | null;
            result_text: string | null;
            wake_state: string;
            handled_at: string | null;
            needs_owner_now: number | null;
          }>`
            SELECT task_id, thread_id, state, started_at, settled_at, skip_reason, result_kind,
              substr(result_text, 1, 1000) AS result_text, wake_state, handled_at, needs_owner_now
            FROM (
              SELECT *, rowid AS _rid, ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY started_at DESC, rowid ASC) AS position
              FROM nuko_routine_runs
            )
            WHERE position <= ${perRoutine} OR state IN ('launching', 'running')
            ORDER BY task_id, started_at DESC, _rid ASC
          `;
          const actualMap = yield* recentOccurrences(sql, perRoutine);
          const actualFlat = [...actualMap.entries()].flatMap(([taskId, runs]) =>
            runs.map((run) => ({
              taskId,
              startedAt: run.startedAt,
              state: run.state,
              text: run.text,
              threadId: run.threadId,
            })),
          );
          const expectedFlat = expectedRows.map((row) => ({
            taskId: row.task_id,
            startedAt: row.started_at,
            state: row.state,
            text:
              row.state === "skipped" || row.state === "abandoned"
                ? (row.skip_reason ?? "")
                : (row.result_text ?? ""),
            threadId: row.thread_id,
          }));
          expect(actualFlat).toEqual(expectedFlat);
        }

        const unfinished = yield* unfinishedOccurrences(sql);
        expect(unfinished.map((row) => row.occurrenceId)).toEqual(["t1-old-running", "t1-tie-b"]);

        const allUnhandled = yield* unhandledWakes(sql);
        expect(allUnhandled.map((row) => row.occurrenceId).toSorted()).toEqual([
          "t1-tie-c",
          "t2-run-2",
        ]);
        const botBUnhandled = yield* unhandledWakes(sql, botB);
        expect(botBUnhandled.map((row) => row.occurrenceId)).toEqual(["t2-run-2"]);

        const summaries = yield* occurrenceSummaries(sql);
        expect(summaries.active).toEqual([{ task_id: task1, thread_id: "thr-t1-old-running" }]);
        expect(summaries.skips.map((row) => row.skip_reason).toSorted()).toEqual([
          "skip-2a",
          "skip-2b",
        ]);

        const recentThreads = yield* recentRunThreadIds(sql, "2026-12-01T02:00:00.000Z");
        expect(recentThreads).toContain(ThreadId.make("thr-t2-run-2"));
        expect(recentThreads).not.toContain(ThreadId.make("thr-t1-old-running"));

        const pUnfinished = yield* planDetails(
          sql,
          `SELECT * FROM nuko_routine_runs
           WHERE state IN ('launching', 'running') OR wake_state = 'pending'
           ORDER BY started_at ASC`,
        );
        expect(pUnfinished.join(" | ")).toContain("nuko_routine_runs_unfinished");

        const pUnhandled = yield* planDetails(
          sql,
          `SELECT runs.occurrence_id, runs.wake_id, owners.bot_thread_id
           FROM nuko_routine_runs AS runs
           JOIN nuko_routines AS owners ON owners.task_id = runs.task_id
           WHERE runs.wake_state = 'sent' AND runs.handled_at IS NULL`,
        );
        expect(pUnhandled.join(" | ")).toContain("nuko_routine_runs_unhandled_wakes");

        const pSkips = yield* planDetails(
          sql,
          `SELECT task_id, started_at, skip_reason FROM nuko_routine_runs AS outer_runs
           WHERE state IN ('skipped', 'abandoned')
             AND started_at = (
               SELECT MAX(started_at) FROM nuko_routine_runs
               WHERE task_id = outer_runs.task_id AND state IN ('skipped', 'abandoned')
             )`,
        );
        expect(pSkips.join(" | ")).toContain("nuko_routine_runs_skipped");

        const pThreads = yield* planDetails(
          sql,
          `SELECT thread_id FROM nuko_routine_runs
           WHERE thread_id IS NOT NULL AND started_at >= ?
           ORDER BY started_at DESC LIMIT 500`,
          ["2026-12-01T00:00:00.000Z"],
        );
        expect(pThreads.join(" | ")).toContain("nuko_routine_runs_recent_threads");
      }),
    ),
  );

  it.effect("ensureRsiTables caches DDL per SqlClient and indexes created_at queries", () =>
    withDb((sql) =>
      Effect.gen(function* () {
        const counted = countSqlCalls(sql);
        yield* ensureRsiTables(counted.sql);
        const firstCalls = counted.count();
        expect(firstCalls).toBeGreaterThan(10);

        yield* ensureRsiTables(counted.sql);
        expect(counted.count()).toBe(firstCalls + 1);

        yield* sql`
          INSERT INTO nuko_rsi_policy_versions
            (id, bot_thread_id, policy_kind, version, policy_json, improvement_id, reason, active,
             created_at)
          VALUES ('pol-legacy', 'bot-0', 'memory', 1, '{"aboutJulioBudgetChars":420}', NULL,
            'tuned', 1, '2026-12-01T00:00:00.000Z')
        `;
        yield* ensureRsiTables(counted.sql);
        const [migrated] = yield* sql<{ readonly policy_json: string }>`
          SELECT policy_json FROM nuko_rsi_policy_versions WHERE id = 'pol-legacy'
        `;
        expect(JSON.parse(migrated!.policy_json)).toEqual({ aboutOwnerBudgetChars: 420 });

        for (let i = 0; i < 6; i += 1) {
          yield* sql`
            INSERT INTO nuko_rsi_telemetry
              (id, bot_thread_id, thread_id, category, input_tokens, output_tokens, usd_cost, created_at)
            VALUES (${`tel-${i}`}, ${`bot-${i % 2}`}, ${`thr-${i}`}, 'chat', 100, 50, 0.01,
              ${`2026-12-0${(i % 5) + 1}T00:00:00.000Z`})
          `;
        }

        const pFleet = yield* planDetails(
          sql,
          `SELECT bot_thread_id, COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
                  COALESCE(SUM(usd_cost), 0) AS usd
           FROM nuko_rsi_telemetry
           WHERE created_at >= ?
           GROUP BY +bot_thread_id`,
          ["2026-12-03T00:00:00.000Z"],
        );
        expect(pFleet.join(" | ")).toContain("nuko_rsi_telemetry_created_bot");

        const origRows = yield* sql<{ bot_thread_id: string; tokens: number; usd: number }>`
          SELECT bot_thread_id, COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
                 COALESCE(SUM(usd_cost), 0) AS usd
          FROM nuko_rsi_telemetry
          WHERE created_at >= '2026-12-03T00:00:00.000Z'
          GROUP BY bot_thread_id
          ORDER BY bot_thread_id
        `;
        const newRows = yield* sql<{ bot_thread_id: string; tokens: number; usd: number }>`
          SELECT bot_thread_id, COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
                 COALESCE(SUM(usd_cost), 0) AS usd
          FROM nuko_rsi_telemetry
          WHERE created_at >= '2026-12-03T00:00:00.000Z'
          GROUP BY +bot_thread_id
          ORDER BY bot_thread_id
        `;
        expect(newRows).toEqual(origRows);
      }),
    ),
  );

  it.effect(
    "recallPromotion batches upserts into one SQL write and indexes ungraduated reads",
    () =>
      withDb((sql) =>
        Effect.gen(function* () {
          resetRecallPromotionStoreForTest();
          const counted = countSqlCalls(sql);
          yield* attachRecallPromotionStore(counted.sql);

          const bot = ThreadId.make("bot-recall-batch");
          const now = Date.parse("2026-12-10T12:00:00.000Z");
          const batch = recordRecallPromotionHitsSync({
            botThreadId: bot,
            query: "how do we deploy?",
            matches: [
              {
                text: "Deploy staging before production always.",
                engine: "hindsight",
                precomputedRelevance: 0.9,
              },
              {
                text: "Deploy staging before production always.",
                engine: "graphiti",
                precomputedRelevance: 0.8,
              },
              {
                text: "Run check:changed before opening a pull request.",
                engine: "hindsight",
                precomputedRelevance: 0.85,
              },
              {
                text: "Keep database migrations backward compatible.",
                engine: "hindsight",
                precomputedRelevance: 0.75,
              },
            ],
            nowMs: now,
          });
          expect(batch.length).toBe(4);

          const beforeWrite = counted.count();
          yield* persistRecallPromotionStats(batch, counted.sql);
          expect(counted.count() - beforeWrite).toBe(1);

          const stored = yield* sql<{
            claim_text: string;
            engine: string;
            recall_count: number;
            relevance_sum: number;
          }>`
            SELECT claim_text, engine, recall_count, relevance_sum
            FROM nuko_memory_recall_stats
            ORDER BY claim_text
          `;
          expect(stored.length).toBe(3);
          const dup = stored.find((row) => row.claim_text.startsWith("Deploy staging"));
          expect(dup?.engine).toBe("hindsight");
          expect(dup?.recall_count).toBe(2);
          expect(dup?.relevance_sum).toBeCloseTo(1.7, 5);

          const largeBatch: Array<RecallStatRecord> = Array.from({ length: 65 }, (_, i) => ({
            claimHash: `chunk-hash-${i}`,
            botThreadId: bot,
            claimText: `Chunked claim number ${i} for testing multi-chunk writes`,
            engine: "hindsight",
            recallCount: 1,
            queryHashes: ["qh1"],
            distinctDays: ["2026-12-10"],
            relevanceSum: 0.8,
            firstRecalledAtMs: now,
            lastRecalledAtMs: now + i,
          }));
          const beforeLargeWrite = counted.count();
          yield* persistRecallPromotionStats(largeBatch, counted.sql);
          expect(counted.count() - beforeLargeWrite).toBe(1);
          const totalRows = yield* sql<{
            c: number;
          }>`SELECT COUNT(*) AS c FROM nuko_memory_recall_stats`;
          expect(totalRows[0]?.c).toBe(68);

          const pAttach = yield* planDetails(
            sql,
            `SELECT bot_thread_id, claim_hash, claim_text, engine, recall_count,
                    query_hashes_json, distinct_days_json, relevance_sum,
                    first_recalled_at_ms, last_recalled_at_ms, graduated_at_ms
             FROM nuko_memory_recall_stats
             WHERE graduated_at_ms IS NULL
             ORDER BY last_recalled_at_ms DESC
             LIMIT 2000`,
          );
          expect(pAttach.join(" | ")).toContain("idx_nuko_memory_recall_stats_ungraduated");
          expect(pAttach.join(" | ")).not.toContain("TEMP B-TREE FOR ORDER BY");
        }),
      ),
  );

  it.effect(
    "boxes store, requests, and usage queries are indexed and openRequests is 0-diff on ties",
    () =>
      withDb((sql) =>
        Effect.gen(function* () {
          yield* boxStore;
          yield* requestStore;
          yield* ensureUsageTables(sql);

          yield* insertBox(sql, {
            id: "box-row-1",
            box_name: "box-1",
            size: 4,
            owner_environment: "env-owner",
            caller_thread_id: "caller-1",
            parent_thread_id: "parent-1",
            depth: 1,
            expires_at: "2026-12-10T00:00:00.000Z",
            created_at: "2026-12-01T00:00:00.000Z",
          });
          yield* updateBox(sql, "box-row-1", {
            box_id: "bx-1",
            environment_id: "env-1",
            thread_id: "thr-1",
            state: "ready",
          });
          expect(yield* isDeletedBox(sql, "env-1")).toBe(false);
          expect((yield* boxesIn(sql, "ready")).length).toBe(1);

          const reqs = [
            {
              id: "r-z",
              createdAt: "2026-12-01T10:00:00.000Z",
              state: "pending" as const,
              updatedAt: "2026-12-05T00:00:00.000Z",
              boxUrl: null,
            },
            {
              id: "r-a",
              createdAt: "2026-12-01T10:00:00.000Z",
              state: "handed" as const,
              updatedAt: "2026-12-05T00:00:00.000Z",
              boxUrl: null,
            },
            {
              id: "r-m",
              createdAt: "2026-12-01T10:00:00.000Z",
              state: "delegated" as const,
              updatedAt: "2026-12-05T00:00:00.000Z",
              boxUrl: "https://box-m.example",
            },
            {
              id: "r-old-del",
              createdAt: "2026-12-01T09:00:00.000Z",
              state: "delegated" as const,
              updatedAt: "2026-12-01T09:00:00.000Z",
              boxUrl: "https://box-old.example",
            },
            {
              id: "r-old-closed",
              createdAt: "2026-12-01T08:00:00.000Z",
              state: "handed" as const,
              updatedAt: "2026-12-01T08:00:00.000Z",
              boxUrl: null,
            },
            {
              id: "r-attach",
              createdAt: "2026-12-01T10:00:00.000Z",
              state: "attaching" as const,
              updatedAt: "2026-12-01T10:00:00.000Z",
              boxUrl: null,
            },
          ];
          for (const req of reqs) {
            yield* insertRequest(sql, {
              id: req.id,
              thread_id: "thr-parent",
              box_name: req.id,
              size: 4,
              input_json: "{}",
              scope_json: "{}",
              repository_json: "{}",
              switch_size: null,
              created_at: req.createdAt,
            });
            yield* updateRequest(sql, req.id, {
              state: req.state,
              environment_id: `env-${req.id}`,
              box_url: req.boxUrl,
              updated_at: req.updatedAt,
            });
          }

          const sinceIso = "2026-12-04T00:00:00.000Z";
          const expected = yield* sql<BoxRequestRow>`
            SELECT * FROM nuko_box_requests NOT INDEXED
            WHERE state IN ('pending', 'attaching') OR updated_at > ${sinceIso}
              OR (state = 'delegated' AND box_url IS NOT NULL)
            ORDER BY created_at
          `;
          const actual = yield* openRequests(sql, sinceIso);
          expect(actual).toEqual(expected);
          expect(actual.map((row) => row.id)).toEqual([
            "r-old-del",
            "r-z",
            "r-a",
            "r-m",
            "r-attach",
          ]);
          expect((yield* requestForChild(sql, "env-r-m"))?.id).toBe("r-m");

          const pOpen = yield* planDetails(
            sql,
            `SELECT * FROM nuko_box_requests
             WHERE rowid IN (
               SELECT rowid FROM nuko_box_requests WHERE state IN ('pending', 'attaching')
               UNION ALL
               SELECT rowid FROM nuko_box_requests WHERE updated_at > ?
               UNION ALL
               SELECT rowid FROM nuko_box_requests WHERE state = 'delegated' AND box_url IS NOT NULL
             )
             ORDER BY created_at, rowid`,
            [sinceIso],
          );
          expect(pOpen.join(" | ")).toContain("nuko_box_requests_state_created");
          expect(pOpen.join(" | ")).toContain("nuko_box_requests_updated");
          expect(pOpen.some((line) => line === "SCAN nuko_box_requests")).toBe(false);

          const pBoxEnv = yield* planDetails(
            sql,
            `SELECT 1 FROM nuko_boxes WHERE environment_id = ? AND ended_at IS NOT NULL LIMIT 1`,
            ["env-1"],
          );
          expect(pBoxEnv.join(" | ")).toContain("nuko_boxes_environment");

          const pBoxThread = yield* planDetails(
            sql,
            `SELECT * FROM nuko_boxes WHERE thread_id = ?`,
            ["thr-1"],
          );
          expect(pBoxThread.join(" | ")).toContain("nuko_boxes_thread");

          const pBoxParent = yield* planDetails(
            sql,
            `SELECT * FROM nuko_boxes WHERE parent_thread_id = ? AND state = 'ready'`,
            ["parent-1"],
          );
          expect(pBoxParent.join(" | ")).toContain("nuko_boxes_parent_thread");

          const pBoxState = yield* planDetails(
            sql,
            `SELECT * FROM nuko_boxes WHERE state = ? ORDER BY created_at`,
            ["ready"],
          );
          expect(pBoxState.join(" | ")).toContain("nuko_boxes_state_created");

          const pUsageOrg = yield* planDetails(
            sql,
            `SELECT * FROM nuko_box_usage
             WHERE rowid IN (
               SELECT rowid FROM nuko_box_usage
               WHERE observed = 1 AND gone_ms IS NULL AND created_ms < ?
               UNION ALL
               SELECT rowid FROM nuko_box_usage
               WHERE observed = 1 AND gone_ms IS NOT NULL AND gone_ms > ? AND created_ms < ?
             )
             ORDER BY rowid`,
            [2000, 1000, 2000],
          );
          expect(pUsageOrg.join(" | ")).toContain("nuko_box_usage_live");
          expect(pUsageOrg.join(" | ")).toContain("nuko_box_usage_gone");
          expect(pUsageOrg.some((line) => line === "SCAN nuko_box_usage")).toBe(false);

          const pUsageScoped = yield* planDetails(
            sql,
            `SELECT * FROM nuko_box_usage
             WHERE rowid IN (
               SELECT rowid FROM nuko_box_usage
               WHERE observed = 1 AND gone_ms IS NULL AND created_ms < ?
                 AND box_id IN (SELECT box_id FROM nuko_boxes WHERE box_id IS NOT NULL)
               UNION ALL
               SELECT rowid FROM nuko_box_usage
               WHERE observed = 1 AND gone_ms IS NOT NULL AND gone_ms > ? AND created_ms < ?
                 AND box_id IN (SELECT box_id FROM nuko_boxes WHERE box_id IS NOT NULL)
             )
             ORDER BY rowid`,
            [2000, 1000, 2000],
          );
          expect(pUsageScoped.join(" | ")).toContain("nuko_box_usage_live");
          expect(pUsageScoped.join(" | ")).toContain("nuko_boxes_box_id");
          expect(pUsageScoped.some((line) => line === "SCAN nuko_box_usage")).toBe(false);

          const pRuns = yield* planDetails(
            sql,
            `SELECT box_id, started_ms, ended_ms, open FROM nuko_box_runs
             WHERE open = 1 AND started_ms < ?
             UNION ALL
             SELECT box_id, started_ms, ended_ms, open FROM nuko_box_runs
             WHERE open != 1 AND ended_ms > ? AND started_ms < ?`,
            [2000, 1000, 2000],
          );
          expect(pRuns.join(" | ")).toContain("nuko_box_runs_open");
          expect(pRuns.join(" | ")).toContain("nuko_box_runs_ended");

          yield* sql`
            INSERT INTO nuko_box_usage
              (box_id, box_name, vcpus, mem_mib, disk_gib, managed_by, created_ms, last_state,
               last_seen_ms, gone_ms, observed)
            VALUES ('bx-1', 'box-1', 4, 8192, 40, 'nuko', 500, 'running', 1800, NULL, 1)
          `;
          yield* sql`
            INSERT INTO nuko_box_runs (box_id, started_ms, ended_ms, open)
            VALUES
              ('bx-1', 600, 900, 0),
              ('bx-1', 900, 1400, 0),
              ('bx-1', 1500, 1800, 1)
          `;
          const oldRuns = yield* sql<{
            box_id: string;
            started_ms: number;
            ended_ms: number;
            open: number;
          }>`
            SELECT * FROM nuko_box_runs NOT INDEXED
            WHERE started_ms < 2000 AND (open = 1 OR ended_ms > 1000)
            ORDER BY box_id, started_ms
          `;
          const newRuns = yield* sql<{
            box_id: string;
            started_ms: number;
            ended_ms: number;
            open: number;
          }>`
            SELECT box_id, started_ms, ended_ms, open FROM (
              SELECT box_id, started_ms, ended_ms, open FROM nuko_box_runs
              WHERE open = 1 AND started_ms < 2000
              UNION ALL
              SELECT box_id, started_ms, ended_ms, open FROM nuko_box_runs
              WHERE open != 1 AND ended_ms > 1000 AND started_ms < 2000
            )
            ORDER BY box_id, started_ms
          `;
          expect(newRuns).toEqual(oldRuns);
          const spend = yield* readSpend(sql, { fromMs: 1000, toMs: 2000, nowMs: 2000 }, true);
          expect(spend.boxes).toBe(1);
          expect(spend.perBox[0]?.runningMs).toBe(900);
        }),
      ),
  );
});
