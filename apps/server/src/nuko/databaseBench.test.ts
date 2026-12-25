import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import {
  ensureBotChatTables,
  listChiefReviewQuestions,
  listFailedQuestions,
  listNewestOpenQuestions,
  listOfferedSubjectRows,
  listOpenSourcedQuestions,
  listQuestionsWaiting,
  listUnanchoredQuestions,
  listUnannouncedRows,
  listUndeliveredQuestions,
  listWaitingSharedRows,
} from "./botChat/store.ts";
import { ensureBotWakeBatch, makeBotWakeBatch, untoldBatches } from "./botWakeBatch.ts";
import { ensureCheckBacksTable, listDueOrStartingCheckBacks } from "./checkBacks/store.ts";
import { ensureUserDeliveryOutboxTable } from "./notifications/userDeliveryOutbox.ts";

const BOT_COUNT = 10;
const THREAD_COUNT = 4_800;
const RUN_COUNT = 24_000;
const MESSAGE_COUNT = 70_000;
const WAKE_COUNT = 5_000;
const QUESTION_COUNT = 1_200;
const OUTBOX_COUNT = 6_500;
const CHECK_BACK_COUNT = 800;

const botId = (index: number) => ThreadId.make(`bench-bot-${index}`);

const withBenchDatabase = <A, E>(use: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-db-bench-" });
    return yield* use.pipe(
      Effect.provide(Sqlite.layerFromPath(path.join(directory, "statev2.sqlite"))),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const seedProductionScaleDatabase = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* ensureBotWakeBatch(sql);
    yield* ensureBotChatTables(sql);
    yield* ensureUserDeliveryOutboxTable(sql);
    yield* ensureCheckBacksTable(sql);

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${BOT_COUNT})
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
             created_at, updated_at, payload_json)
          SELECT 'bench-bot-' || i, 'proj-bench', 'Bot ' || i, 'claudeAgent', 'full-access', 'default',
            '2026-12-01T00:00:00.000Z', '2026-12-24T00:00:00.000Z',
            json_object('id', 'bench-bot-' || i, 'title', 'Bot ' || i, 'botConfig', json_object('enabled', 1))
          FROM n
        `;
        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${THREAD_COUNT - BOT_COUNT})
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
             created_at, updated_at, payload_json)
          SELECT 'bench-worker-' || i, 'proj-bench', 'Worker ' || i, 'codex', 'full-access', 'default',
            '2026-12-01T00:00:00.000Z', '2026-12-24T00:00:00.000Z',
            json_object(
              'id', 'bench-worker-' || i,
              'groupedUnderThreadId', 'bench-bot-' || (i % ${BOT_COUNT}),
              'settledAt', iif(i < 5, NULL, '2026-12-23T00:00:00.000Z')
            )
          FROM n
        `;

        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${RUN_COUNT})
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          SELECT
            'bench-run-' || i,
            'bench-bot-' || ((i - 1) % ${BOT_COUNT}),
            ((i - 1) / ${BOT_COUNT}) + 1,
            'claudeAgent',
            iif(i = ${RUN_COUNT - 9}, 'failed', 'completed'),
            '2026-12-20T00:00:00.000Z',
            '2026-12-20T00:01:00.000Z',
            json_object('padding', printf('%.1200c', 'r'))
          FROM n
        `;

        const failedRunId = `bench-run-${RUN_COUNT - 9}`;
        const doneRun0Id = `bench-run-${RUN_COUNT - 19}`;
        const doneRun1Id = `bench-run-${RUN_COUNT - 29}`;
        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MESSAGE_COUNT})
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          SELECT
            CASE
              WHEN i = ${MESSAGE_COUNT} THEN 'bot-wake:batch-failed'
              WHEN i = ${MESSAGE_COUNT - 1} THEN 'bot-wake:batch-done-0'
              WHEN i = ${MESSAGE_COUNT - 2} THEN 'bot-wake:batch-done-1'
              ELSE 'bench-msg-' || i
            END,
            CASE
              WHEN i >= ${MESSAGE_COUNT - 2} THEN 'bench-bot-0'
              ELSE 'bench-bot-' || ((i - 1) % ${BOT_COUNT})
            END,
            CASE
              WHEN i = ${MESSAGE_COUNT} THEN ${failedRunId}
              WHEN i = ${MESSAGE_COUNT - 1} THEN ${doneRun0Id}
              WHEN i = ${MESSAGE_COUNT - 2} THEN ${doneRun1Id}
              ELSE 'bench-run-' || (((i - 1) % ${RUN_COUNT}) + 1)
            END,
            iif(i % 2 = 0, 'assistant', 'user'),
            0,
            '2026-12-20T00:00:00.000Z',
            '2026-12-20T00:00:00.000Z',
            json_object('text', printf('%.400c', 'm'))
          FROM n
        `;

        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${WAKE_COUNT})
          INSERT INTO nuko_bot_wakes
            (wake_key, bot_thread_id, text, notification_json, queued_at, batch_id, sent_at, hold_group)
          SELECT
            'bench-wake-' || i,
            CASE
              WHEN i >= ${WAKE_COUNT - 4} THEN 'bench-bot-0'
              ELSE 'bench-bot-' || (i % ${BOT_COUNT})
            END,
            CASE
              WHEN i = ${WAKE_COUNT} THEN 'failed wake news'
              WHEN i = ${WAKE_COUNT - 1} THEN 'completed wake 0'
              WHEN i = ${WAKE_COUNT - 2} THEN 'completed wake 1'
              WHEN i = ${WAKE_COUNT - 3} THEN 'unsent wake'
              WHEN i = ${WAKE_COUNT - 4} THEN 'held wake'
              ELSE ''
            END,
            '{}',
            1_700_000_000_000 + i,
            CASE
              WHEN i = ${WAKE_COUNT} THEN 'batch-failed'
              WHEN i = ${WAKE_COUNT - 1} THEN 'batch-done-0'
              WHEN i = ${WAKE_COUNT - 2} THEN 'batch-done-1'
              WHEN i >= ${WAKE_COUNT - 4} THEN NULL
              ELSE 'batch-hist-' || i
            END,
            CASE
              WHEN i IN (${WAKE_COUNT - 3}, ${WAKE_COUNT - 4}) THEN NULL
              ELSE 1_700_000_001_000 + i
            END,
            CASE
              WHEN i = ${WAKE_COUNT - 4} THEN 'group-stale'
              ELSE NULL
            END
          FROM n
        `;

        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${QUESTION_COUNT})
          INSERT INTO nuko_bot_questions
            (question_id, bot_thread_id, created_at, question, options_json, status, answer_json,
             answered_at, delivery, anchor, source_key, source_json, source_state, announce_pending, chief_review_bot_id)
          SELECT
            'bench-q-' || i,
            'bench-bot-' || (i % ${BOT_COUNT}),
            '2026-12-20T00:00:00.000Z',
            'Question ' || i,
            '[{"label":"Yes"},{"label":"No"}]',
            CASE
              WHEN i IN (${QUESTION_COUNT}, ${QUESTION_COUNT - 1}, ${QUESTION_COUNT - 2}, ${QUESTION_COUNT - 3}) THEN 'open'
              WHEN i = ${QUESTION_COUNT - 4} THEN 'shared'
              ELSE 'answered'
            END,
            CASE WHEN i <= ${QUESTION_COUNT - 5} THEN '{"option":0}' ELSE NULL END,
            CASE
              WHEN i = ${QUESTION_COUNT - 8} THEN '2026-12-24T06:00:00.000Z'
              WHEN i <= ${QUESTION_COUNT - 5} THEN '2026-12-20T00:05:00.000Z'
              ELSE NULL
            END,
            CASE
              WHEN i = ${QUESTION_COUNT - 5} THEN 'failed'
              WHEN i = ${QUESTION_COUNT - 6} THEN 'pending'
              WHEN i <= ${QUESTION_COUNT - 7} THEN 'delivered'
              ELSE NULL
            END,
            CASE WHEN i = ${QUESTION_COUNT - 7} THEN NULL ELSE 'timeline' END,
            CASE WHEN i % 2 = 0 THEN 'subject:item-' || i ELSE NULL END,
            CASE WHEN i = ${QUESTION_COUNT} THEN '{"environmentId":"env-1","threadId":"w-1","requestId":"r-1"}' ELSE NULL END,
            CASE WHEN i = ${QUESTION_COUNT - 4} THEN 'open' ELSE NULL END,
            CASE WHEN i = ${QUESTION_COUNT - 1} THEN 1 ELSE 0 END,
            CASE WHEN i = ${QUESTION_COUNT - 2} THEN 'bench-bot-0' ELSE NULL END
          FROM n
        `;

        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${OUTBOX_COUNT})
          INSERT INTO nuko_user_delivery_outbox
            (delivery_id, thread_id, kind, run_id, source_id, occurred_at, thread_delivered_at,
             push_delivered_at, pushed_tokens_json, attempts, next_retry_at, created_at, updated_at)
          SELECT
            'bench-outbox-' || i,
            'bench-bot-' || (i % ${BOT_COUNT}),
            'turn_reply',
            'bench-run-' || i,
            'src-' || i,
            '2026-12-10T00:00:00.000Z',
            iif(i <= 5, NULL, '2026-12-10T00:00:01.000Z'),
            iif(i <= 5, NULL, '2026-12-10T00:00:02.000Z'),
            '[]',
            1,
            0,
            '2026-12-10T00:00:00.000Z',
            iif(i <= 10, '2026-12-24T00:00:00.000Z', '2026-12-10T00:00:02.000Z')
          FROM n
        `;

        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${CHECK_BACK_COUNT})
          INSERT INTO nuko_check_backs
            (check_back_id, bot_thread_id, run_at, note, state, set_by, created_at, wake_id)
          SELECT
            'bench-cb-' || i,
            'bench-bot-' || (i % ${BOT_COUNT}),
            iif(i <= 3, '2026-12-24T00:00:00.000Z', '2026-12-26T00:00:00.000Z'),
            'Check back ' || i,
            CASE
              WHEN i = 1 THEN 'starting'
              WHEN i <= 5 THEN 'scheduled'
              ELSE 'sent'
            END,
            'bot',
            '2026-12-20T00:00:00.000Z',
            'wake-cb-' || i
          FROM n
        `;

        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${CHECK_BACK_COUNT})
          INSERT INTO nuko_thread_reminders
            (check_back_id, bot_thread_id, target_thread_id, run_at, note, state, set_by, created_at, wake_id)
          SELECT
            'bench-rem-' || i,
            'bench-bot-' || (i % ${BOT_COUNT}),
            'bench-worker-' || (i % 100),
            iif(i <= 2, '2026-12-24T00:00:00.000Z', '2026-12-26T00:00:00.000Z'),
            'Reminder ' || i,
            CASE
              WHEN i = 1 THEN 'starting'
              WHEN i <= 4 THEN 'scheduled'
              ELSE 'sent'
            END,
            'bot',
            '2026-12-20T00:00:00.000Z',
            'wake-rem-' || i
          FROM n
        `;
      }),
    );

    yield* sql`PRAGMA cache_size = -2000`;
  });

const percentile = (sorted: ReadonlyArray<number>, p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] ?? 0;

it.live(
  "hot Nuko queries stay indexed and owner messages save under 2000 ms p99 while 10 Bots sweep a production-scale DB",
  () =>
    withBenchDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedProductionScaleDatabase(sql);
        const wakeBatch = makeBotWakeBatch(sql);
        const now = Date.parse("2026-12-24T12:00:00.000Z");

        const time = <A, E>(label: string, limitMs: number, effect: Effect.Effect<A, E>) =>
          Effect.timed(effect).pipe(
            Effect.map(([duration, value]) => {
              const ms = Duration.toMillis(duration);
              assert.isBelow(
                ms,
                limitMs,
                `${label} took ${ms.toFixed(1)} ms (limit ${limitMs} ms)`,
              );
              return { value, ms };
            }),
          );

        const toldAgain = yield* time("wakeBatch.toTellAgain", 1500, wakeBatch.toTellAgain(now));
        assert.deepStrictEqual(
          toldAgain.value.map(({ batchId }) => batchId),
          ["batch-failed"],
        );

        yield* time(
          "wakeBatch.forgetSentExcept",
          500,
          wakeBatch.forgetSentExcept(botId(0), undefined),
        );
        const remainingSent = yield* sql<{ readonly batch_id: string }>`
          SELECT batch_id FROM nuko_bot_wakes
          WHERE bot_thread_id = ${botId(0)} AND sent_at IS NOT NULL AND text <> ''
        `;
        assert.deepStrictEqual(
          remainingSent.map((row) => row.batch_id),
          ["batch-failed"],
        );

        const due = yield* time("wakeBatch.due", 250, wakeBatch.due(now));
        assert.deepStrictEqual(due.value, [botId(0)]);

        yield* time("wakeBatch.overdue", 250, wakeBatch.overdue(now));
        yield* time("wakeBatch.settleJoins", 250, wakeBatch.settleJoins(botId(0), now));
        yield* time("wakeBatch.delivers", 250, wakeBatch.delivers("batch-failed"));

        const sourced = yield* time("listOpenSourcedQuestions", 250, listOpenSourcedQuestions(sql));
        assert.lengthOf(sourced.value, 1);

        const shared = yield* time("listWaitingSharedRows", 250, listWaitingSharedRows(sql));
        assert.lengthOf(shared.value, 1);

        const chief = yield* time("listChiefReviewQuestions", 250, listChiefReviewQuestions(sql));
        assert.lengthOf(chief.value, 1);

        const unannounced = yield* time(
          "listUnannouncedRows",
          250,
          listUnannouncedRows(sql, "2026-12-24T00:00:00.000Z"),
        );
        assert.lengthOf(unannounced.value, 1);

        const undelivered = yield* time(
          "listUndeliveredQuestions",
          250,
          listUndeliveredQuestions(sql),
        );
        assert.lengthOf(undelivered.value, 2);

        const unanchored = yield* time(
          "listUnanchoredQuestions",
          250,
          listUnanchoredQuestions(sql),
        );
        assert.isAtLeast(unanchored.value.length, 1);

        const waiting = yield* time("listQuestionsWaiting", 250, listQuestionsWaiting(sql));
        assert.isAtLeast(waiting.value.length, 1);

        const newestOpen = yield* time(
          "listNewestOpenQuestions",
          250,
          listNewestOpenQuestions(sql),
        );
        assert.isAtLeast(newestOpen.value.length, 1);

        const offeredSubjects = yield* time(
          "listOfferedSubjectRows",
          250,
          listOfferedSubjectRows(sql, "2026-12-24T00:00:00.000Z"),
        );
        assert.lengthOf(offeredSubjects.value, 3);

        const failed = yield* time("listFailedQuestions", 250, listFailedQuestions(sql));
        assert.lengthOf(failed.value, 1);

        const checkBacks = yield* time(
          "listDueOrStartingCheckBacks",
          250,
          listDueOrStartingCheckBacks(sql, "2026-12-24T12:00:00.000Z"),
        );
        assert.lengthOf(checkBacks.value, 5);

        const assertPlan = (
          label: string,
          planRows: ReadonlyArray<{ readonly detail: string }>,
          expectedIndexes: ReadonlyArray<string>,
        ) => {
          const plan = planRows.map((row) => row.detail).join(" | ");
          for (const expectedIndex of expectedIndexes) {
            assert.include(plan, expectedIndex, `${label} did not use ${expectedIndex}: ${plan}`);
          }
          for (const row of planRows) {
            assert.isFalse(
              /^SCAN (?!carrying\b|SUBQUERY\b|\(subquery-\d+\)|CONSTANT\b|CO-ROUTINE\b)(?!.*\bUSING\b)/.test(
                row.detail,
              ),
              `${label} had a full-table scan (${row.detail}): ${plan}`,
            );
          }
        };

        const assertUsesIndex = (
          label: string,
          query: string,
          expectedIndexes: ReadonlyArray<string>,
        ) =>
          sql
            .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
            .pipe(Effect.map((rows) => assertPlan(label, rows, expectedIndexes)));

        const forgetSentPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          UPDATE nuko_bot_wakes SET text = '', notification_json = '{}'
          WHERE bot_thread_id = 'bench-bot-0' AND sent_at IS NOT NULL AND text <> ''
            AND batch_id IS NOT NULL
            AND COALESCE(batch_id, '') NOT IN (SELECT batch_id FROM (${untoldBatches(sql)}))
        `;
        assertPlan("forgetSentExcept", forgetSentPlan, ["nuko_bot_wakes_sent_text"]);
        yield* assertUsesIndex(
          "settleJoins (accepted)",
          `UPDATE nuko_bot_wakes SET sent_at = ${now}, batch_id = join_to, join_to = NULL
           WHERE bot_thread_id = 'bench-bot-0' AND join_to IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM orchestration_command_receipts
               WHERE command_id = 'nuko-bot-wake-join:' || batch_id AND status = 'accepted'
             )`,
          ["nuko_bot_wakes_join_to"],
        );
        yield* assertUsesIndex(
          "settleJoins (clear)",
          `UPDATE nuko_bot_wakes SET join_to = NULL WHERE bot_thread_id = 'bench-bot-0' AND join_to IS NOT NULL`,
          ["nuko_bot_wakes_join_to"],
        );
        yield* assertUsesIndex(
          "delivers",
          `SELECT rowid FROM nuko_bot_wakes WHERE batch_id = 'batch-failed' OR join_to = 'batch-failed' ORDER BY queued_at ASC, rowid ASC`,
          ["nuko_bot_wakes_batch", "nuko_bot_wakes_join_to"],
        );
        yield* assertUsesIndex(
          "due",
          `SELECT DISTINCT bot_thread_id FROM nuko_bot_wakes WHERE sent_at IS NULL AND hold_group IS NULL AND queued_at <= ${now}`,
          ["nuko_bot_wakes_unsent"],
        );
        yield* assertUsesIndex(
          "next",
          `SELECT rowid FROM nuko_bot_wakes WHERE bot_thread_id = 'bench-bot-0' AND sent_at IS NULL AND hold_group IS NULL ORDER BY queued_at ASC, rowid ASC`,
          ["nuko_bot_wakes_unsent"],
        );
        yield* assertUsesIndex(
          "overdue",
          `UPDATE nuko_bot_wakes SET hold_group = NULL WHERE hold_group IS NOT NULL AND (hold_group NOT IN (SELECT group_id FROM nuko_bot_wake_groups) OR hold_group IN (SELECT hold_group FROM nuko_bot_wakes WHERE hold_group IS NOT NULL AND queued_at <= ${now}))`,
          ["nuko_bot_wakes_held"],
        );
        yield* assertUsesIndex(
          "listOpenSourcedQuestions",
          `SELECT * FROM nuko_bot_questions WHERE status = 'open' AND source_json IS NOT NULL ORDER BY created_at ASC`,
          ["nuko_bot_questions_open"],
        );
        yield* assertUsesIndex(
          "listWaitingSharedRows",
          `SELECT * FROM nuko_bot_questions WHERE status = 'shared' AND source_state = 'open' ORDER BY created_at ASC, bot_thread_id ASC`,
          ["nuko_bot_questions_shared"],
        );
        yield* assertUsesIndex(
          "listChiefReviewQuestions",
          `SELECT * FROM nuko_bot_questions WHERE status = 'open' AND announce_pending = 0 AND chief_review_bot_id IS NOT NULL ORDER BY created_at ASC`,
          ["nuko_bot_questions_open"],
        );
        yield* assertUsesIndex(
          "listUnannouncedRows",
          `SELECT * FROM nuko_bot_questions WHERE status = 'open' AND announce_pending = 1 AND created_at < '2026-12-24T12:00:00.000Z'`,
          ["nuko_bot_questions_open"],
        );
        yield* assertUsesIndex(
          "listOfferedSubjectRows",
          `SELECT * FROM nuko_bot_questions WHERE rowid IN (SELECT rowid FROM nuko_bot_questions WHERE source_key LIKE 'subject:%' AND status = 'open' UNION ALL SELECT rowid FROM nuko_bot_questions WHERE source_key LIKE 'subject:%' AND status IN ('answered', 'closed') AND answered_at >= '2026-12-24T00:00:00.000Z') ORDER BY created_at ASC, rowid ASC`,
          ["nuko_bot_questions_subject"],
        );
        yield* assertUsesIndex(
          "pruneRemoteRows",
          `DELETE FROM nuko_bot_questions WHERE status = 'remote' AND answered_at < '2026-12-24T00:00:00.000Z'`,
          ["nuko_bot_questions_remote"],
        );
        yield* assertUsesIndex(
          "listUndeliveredQuestions",
          `SELECT * FROM nuko_bot_questions WHERE status IN ('answered', 'shared') AND delivery IN ('pending', 'sent', 'failed') ORDER BY answered_at ASC`,
          ["nuko_bot_questions_undelivered"],
        );
        yield* assertUsesIndex(
          "listUnanchoredQuestions",
          `SELECT * FROM nuko_bot_questions WHERE status NOT IN ('shared', 'remote') AND (anchor IS NULL OR (anchor = 'timeline' AND (status = 'open' OR delivery IN ('pending', 'sent', 'failed')))) ORDER BY created_at ASC`,
          ["nuko_bot_questions_unanchored"],
        );
        yield* assertUsesIndex(
          "listQuestionsWaiting",
          `SELECT bot_thread_id, COUNT(*) FROM nuko_bot_questions WHERE (status = 'open' AND announce_pending = 0 AND chief_review_bot_id IS NULL) OR (status IN ('answered', 'shared') AND delivery = 'failed') GROUP BY bot_thread_id ORDER BY bot_thread_id`,
          ["nuko_bot_questions_waiting"],
        );
        yield* assertUsesIndex(
          "listNewestOpenQuestions",
          `SELECT bot_thread_id, MAX(COALESCE(escalated_at, created_at)) FROM nuko_bot_questions WHERE status = 'open' AND announce_pending = 0 AND chief_review_bot_id IS NULL GROUP BY bot_thread_id`,
          ["nuko_bot_questions_open_waiting"],
        );
        yield* assertUsesIndex(
          "listFailedQuestions",
          `SELECT bot_thread_id, question_id, question, answered_at FROM nuko_bot_questions WHERE status IN ('answered', 'shared') AND delivery = 'failed' ORDER BY answered_at DESC`,
          ["nuko_bot_questions_failed"],
        );
        yield* assertUsesIndex(
          "pruneConfirmedUserDeliveries",
          `DELETE FROM nuko_user_delivery_outbox WHERE thread_delivered_at IS NOT NULL AND push_delivered_at IS NOT NULL AND updated_at < '2026-12-09T00:00:00.000Z'`,
          ["nuko_user_delivery_outbox_confirmed_idx"],
        );
        yield* assertUsesIndex(
          "listDueOrStartingCheckBacks",
          `SELECT check_back_id, run_at FROM nuko_check_backs WHERE state = 'starting' OR (state = 'scheduled' AND run_at <= '2026-12-24T12:00:00.000Z') UNION ALL SELECT check_back_id, run_at FROM nuko_thread_reminders WHERE state = 'starting' OR (state = 'scheduled' AND run_at <= '2026-12-24T12:00:00.000Z') ORDER BY run_at ASC`,
          ["nuko_check_backs_state_run_at", "nuko_thread_reminders_state_run_at"],
        );

        yield* time(
          "nuko_user_delivery_outbox prune",
          250,
          sql`
            DELETE FROM nuko_user_delivery_outbox
            WHERE thread_delivered_at IS NOT NULL
              AND push_delivered_at IS NOT NULL
              AND updated_at < '2026-12-09T00:00:00.000Z'
          `,
        );

        const stop = yield* Deferred.make<void>();
        const botSweepOnce = (index: number) =>
          Effect.gen(function* () {
            yield* wakeBatch.toTellAgain(now);
            yield* wakeBatch.forgetSentExcept(botId(index), undefined);
            yield* wakeBatch.due(now);
            yield* listOpenSourcedQuestions(sql);
            yield* listWaitingSharedRows(sql);
            yield* listQuestionsWaiting(sql);
            yield* listDueOrStartingCheckBacks(sql, "2026-12-24T12:00:00.000Z");
          });

        const sweepFibers = yield* Effect.forEach(
          Array.from({ length: BOT_COUNT }, (_, index) => index),
          (index) =>
            Effect.forkChild(
              Effect.raceFirst(Deferred.await(stop), Effect.forever(botSweepOnce(index))),
            ),
        );

        const saveDurationsMs: Array<number> = [];
        try {
          for (let i = 0; i < 100; i++) {
            const targetBot = botId(i % BOT_COUNT);
            const runId = `owner-save-run-${i}`;
            const messageId = `owner-save-msg-${i}`;
            const [duration] = yield* Effect.timed(
              sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`
                    INSERT INTO orchestration_v2_projection_runs
                      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
                    VALUES (${runId}, ${targetBot}, ${RUN_COUNT + i + 1}, 'claudeAgent', 'queued',
                      '2026-12-24T12:00:00.000Z', '{}')
                  `;
                  yield* sql`
                    INSERT INTO orchestration_v2_projection_messages
                      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
                    VALUES (${messageId}, ${targetBot}, ${runId}, 'user', 0,
                      '2026-12-24T12:00:00.000Z', '2026-12-24T12:00:00.000Z', '{"text":"hello"}')
                  `;
                }),
              ),
            );
            saveDurationsMs.push(Duration.toMillis(duration));
          }
        } finally {
          yield* Deferred.succeed(stop, undefined);
          yield* Effect.forEach(sweepFibers, Fiber.join, { discard: true });
        }

        const sorted = [...saveDurationsMs].sort((a, b) => a - b);
        const p50 = percentile(sorted, 0.5);
        const p95 = percentile(sorted, 0.95);
        const p99 = percentile(sorted, 0.99);
        const max = sorted.at(-1) ?? 0;
        assert.isBelow(
          p99,
          2000,
          `Owner message save p99 was ${p99.toFixed(1)} ms (p50=${p50.toFixed(1)}, p95=${p95.toFixed(1)}, max=${max.toFixed(1)}; limit 2000 ms)`,
        );
      }),
    ),
);
