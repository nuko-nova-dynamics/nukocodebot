import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RsiFleetUsageReview } from "@t3tools/contracts/nuko/rsi";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ensureRoutineTables } from "../routines/routineStore.ts";
import { ensureRsiTables, recordTelemetryRow, upsertRoutinePreCheckBinding } from "./store.ts";
import { readFleetUsageReview } from "./usageReview.ts";

const NICO = ThreadId.make("bot-nico");
const ATLAS = ThreadId.make("bot-atlas");
const decodeUsageReview = Schema.decodeUnknownSync(RsiFleetUsageReview);

describe("Fleet usage review (nuko_rsi_telemetry)", () => {
  it.effect(
    "aggregates fleet spend by Bot, routine, trigger, model, and produces grounded suggestions",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);

        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const twoHoursAgo = DateTime.formatIso(DateTime.subtract(now, { hours: 2 }));

        // Seed one enabled routine (PR Queue Digest) with 2 runs linked via nuko_routine_runs
        const taskId = ScheduledTaskId.make("scheduled-task:digest-1");
        yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          last_run_status, run_count, created_by, creation_source, created_at, updated_at
        ) VALUES (
          ${taskId}, 'PR Queue Digest', 'Summarize PRs', 1, 'proj-1',
          '{"type":"interval","everyMs":3600000}', 'new_thread',
          '{"type":"root"}', '{"instanceId":"claude","model":"claude-opus-4-6"}',
          'full-access', 'default', 'idle', 2, 'user', 'server', ${twoHoursAgo}, ${twoHoursAgo}
        )
      `;
        yield* sql`
        INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, pause_when_away, paused_while_away)
        VALUES (${taskId}, ${NICO}, NULL, 0, 0, 0)
      `;
        const runThread1 = ThreadId.make("thread-run-1");
        const runThread2 = ThreadId.make("thread-run-2");
        yield* sql`
        INSERT INTO nuko_routine_runs (occurrence_id, task_id, thread_id, state, started_at)
        VALUES
          ('occ-1', ${taskId}, ${runThread1}, 'settled', ${twoHoursAgo}),
          ('occ-2', ${taskId}, ${runThread2}, 'settled', ${nowIso})
      `;

        // Seed telemetry rows in the existing nuko_rsi_telemetry table
        yield* recordTelemetryRow(sql, {
          id: "tel-routine-1",
          botThreadId: NICO,
          threadId: runThread1,
          runId: "r1",
          providerTurnId: "pt1",
          category: "routine",
          triggerKind: "routine",
          provider: "claudeAgent",
          model: "claude-opus-4-6",
          inputTokens: 90_000,
          cacheEligibleInputTokens: 90_000,
          outputTokens: 6_000,
          cachedTokens: 30_000,
          cacheCreationTokens: 20_000,
          reasoningTokens: 0,
          usdCost: 1.65,
          cacheSavingsUsd: 0.4,
          durationMs: 12_000,
          toolErrors: 0,
          compactionOccurred: false,
          stallOccurred: false,
          recallInjectedChars: 0,
          recallStaleFiltered: 0,
          recallDuplicatesFiltered: 0,
          outcome: "completed",
          createdAt: twoHoursAgo,
        });
        yield* recordTelemetryRow(sql, {
          id: "tel-routine-2",
          botThreadId: NICO,
          threadId: runThread2,
          runId: "r2",
          providerTurnId: "pt2",
          category: "routine",
          triggerKind: "routine",
          provider: "claudeAgent",
          model: "claude-opus-4-6",
          inputTokens: 80_000,
          cacheEligibleInputTokens: 80_000,
          outputTokens: 5_000,
          cachedTokens: 25_000,
          cacheCreationTokens: 15_000,
          reasoningTokens: 0,
          usdCost: 1.4,
          cacheSavingsUsd: 0.35,
          durationMs: 11_000,
          toolErrors: 0,
          compactionOccurred: false,
          stallOccurred: false,
          recallInjectedChars: 0,
          recallStaleFiltered: 0,
          recallDuplicatesFiltered: 0,
          outcome: "completed",
          createdAt: nowIso,
        });

        // Seed group/wake turns on Atlas
        for (let i = 0; i < 6; i++) {
          yield* recordTelemetryRow(sql, {
            id: `tel-wake-${i}`,
            botThreadId: ATLAS,
            threadId: ATLAS,
            runId: `rw-${i}`,
            providerTurnId: `ptw-${i}`,
            category: "chat",
            triggerKind: "wake",
            provider: "codex",
            model: "gpt-5",
            inputTokens: 25_000,
            cacheEligibleInputTokens: 25_000,
            outputTokens: 2_000,
            cachedTokens: 5_000,
            cacheCreationTokens: 0,
            reasoningTokens: 0,
            usdCost: 0.3,
            cacheSavingsUsd: 0.05,
            durationMs: 4_000,
            toolErrors: 0,
            compactionOccurred: i < 3,
            stallOccurred: false,
            recallInjectedChars: 0,
            recallStaleFiltered: 0,
            recallDuplicatesFiltered: 0,
            outcome: "completed",
            createdAt: nowIso,
          });
        }

        const review = yield* readFleetUsageReview(sql, {
          windowHours: 168,
          botNames: new Map([
            [NICO, "Nico"],
            [ATLAS, "Atlas"],
          ]),
        });

        assert.strictEqual(review.totalTurns, 8);
        assert.strictEqual(review.byBot.length, 2);
        assert.strictEqual(review.byBot[0]?.botName, "Nico");
        assert.strictEqual(review.byBot[0]?.usdCost, 3.05);
        assert.strictEqual(review.byBot[1]?.botName, "Atlas");
        assert.strictEqual(review.byBot[1]?.usdCost, 1.8);
        assert.strictEqual(review.topRoutines.length, 1);
        assert.strictEqual(review.topRoutines[0]?.title, "PR Queue Digest");
        assert.strictEqual(review.topRoutines[0]?.runs, 2);
        assert.isFalse(review.topRoutines[0]?.pauseWhenAway);

        const suggestionIds = review.suggestions.map((s) => s.id);
        assert.isTrue(suggestionIds.includes("high-routine-spend"));
        assert.isTrue(suggestionIds.includes("routines-not-away-paused"));
        assert.isTrue(suggestionIds.includes("high-wake-spend"));
        assert.isTrue(suggestionIds.includes(`low-cache-${ATLAS}`));
        assert.isTrue(suggestionIds.includes(`compactions-${ATLAS}`));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "preserves routine spend after pruning/deletion, excludes user follow-up turns on routine threads, and clamps long names to schema bounds",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const longTitle = `Weekly Audit ${"x".repeat(320)}`;
        const deletedTaskId = ScheduledTaskId.make("scheduled-task:deleted-long");
        const activeTaskId = ScheduledTaskId.make("scheduled-task:active-1");
        const workerThread = ThreadId.make("thread-worker-follow-up");
        const prunedThread = ThreadId.make("thread-pruned-legacy-occ");

        yield* sql`
          CREATE TABLE IF NOT EXISTS orchestration_v2_projection_messages (
            message_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            run_id TEXT,
            node_id TEXT,
            role TEXT NOT NULL,
            streaming INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            payload_json TEXT NOT NULL
          )
        `;
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            last_run_status, run_count, created_by, creation_source, created_at, updated_at
          ) VALUES (
            ${activeTaskId}, 'Daily Check', 'Check status', 1, 'proj-1',
            '{"type":"interval","everyMs":3600000}', 'new_thread',
            '{"type":"root"}', '{"instanceId":"claude","model":"claude-opus-4-6"}',
            'full-access', 'default', 'idle', 2, 'user', 'server', ${nowIso}, ${nowIso}
          )
        `;
        yield* sql`
          INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, pause_when_away, paused_while_away)
          VALUES (${activeTaskId}, ${NICO}, NULL, 0, NULL, 0)
        `;
        yield* sql`
          INSERT INTO nuko_routine_runs (occurrence_id, task_id, thread_id, state, started_at)
          VALUES ('occ-active-1', ${activeTaskId}, ${workerThread}, 'settled', ${nowIso})
        `;
        // Legacy run whose nuko_routine_runs row was pruned AND routine_task_id is NULL:
        // must still be attributed to Daily Check via orchestration_v2_projection_messages.
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-pruned-1', ${prunedThread}, 'run-pruned-1', NULL, 'user', 0, ${nowIso}, ${nowIso},
            ${JSON.stringify({ scheduledTaskId: activeTaskId })}
          )
        `;

        // Telemetry for a deleted/pruned routine with a 333-char name (> 320 ShortText limit)
        yield* recordTelemetryRow(sql, {
          id: "tel-deleted-1",
          botThreadId: NICO,
          threadId: ThreadId.make("thread-pruned-1"),
          category: "routine",
          triggerKind: "routine",
          routineTaskId: deletedTaskId,
          routineTitle: longTitle,
          model: "claude-opus-4-6",
          inputTokens: 120_000,
          outputTokens: 5_000,
          usdCost: 2.5,
          createdAt: nowIso,
        });
        // Routine turn on activeTaskId (retained occurrence)
        yield* recordTelemetryRow(sql, {
          id: "tel-active-routine",
          botThreadId: NICO,
          threadId: workerThread,
          category: "routine",
          triggerKind: "routine",
          routineTaskId: activeTaskId,
          routineTitle: "Daily Check",
          model: "claude-opus-4-6",
          inputTokens: 10_000,
          outputTokens: 1_000,
          usdCost: 0.4,
          createdAt: nowIso,
        });
        // Legacy routine turn on activeTaskId (occurrence pruned & routine_task_id NULL)
        yield* recordTelemetryRow(sql, {
          id: "tel-active-legacy-pruned",
          botThreadId: NICO,
          threadId: prunedThread,
          category: "routine",
          triggerKind: "routine",
          model: "claude-opus-4-6",
          inputTokens: 12_000,
          outputTokens: 1_000,
          usdCost: 0.6,
          createdAt: nowIso,
        });
        // User follow-up turn on the SAME workerThread — must NOT be billed to Daily Check
        yield* recordTelemetryRow(sql, {
          id: "tel-user-followup",
          botThreadId: NICO,
          threadId: workerThread,
          category: "worker",
          triggerKind: "user",
          model: "claude-opus-4-6",
          inputTokens: 90_000,
          outputTokens: 5_000,
          usdCost: 5.0,
          createdAt: nowIso,
        });

        const review = yield* readFleetUsageReview(sql, {
          windowHours: 168,
          botNames: new Map([[NICO, "Nico"]]),
        });

        // Must decode cleanly against the RPC response schema even with a 333-char routine name.
        const decoded = decodeUsageReview(review);
        assert.strictEqual(decoded.topRoutines.length, 2);

        const deletedRow = decoded.topRoutines.find((row) => row.taskId === deletedTaskId);
        assert.isDefined(deletedRow);
        assert.strictEqual(deletedRow?.usdCost, 2.5);
        assert.isFalse(deletedRow?.enabled);
        assert.isAtMost(deletedRow?.title.length ?? 999, 320);
        assert.isTrue(deletedRow?.title.endsWith("…"));
        assert.isTrue(decoded.suggestions.every((s) => s.title.length <= 320));

        const activeRow = decoded.topRoutines.find((row) => row.taskId === activeTaskId);
        assert.isDefined(activeRow);
        assert.strictEqual(activeRow?.runs, 2);
        assert.strictEqual(activeRow?.usdCost, 1.0);

        // Two distinct scheduled tasks targeting the SAME Bot thread: attribution must use run_id
        // and report accurate per-task run counts and spend instead of collapsing to the oldest task.
        const sharedTaskA = ScheduledTaskId.make("scheduled-task:shared-a");
        const sharedTaskB = ScheduledTaskId.make("scheduled-task:shared-b");
        for (const [id, title] of [
          [sharedTaskA, "Shared Check A"],
          [sharedTaskB, "Shared Check B"],
        ] as const) {
          yield* sql`
            INSERT INTO scheduled_tasks (
              task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
              workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
              last_run_status, run_count, created_by, creation_source, created_at, updated_at
            ) VALUES (
              ${id}, ${title}, 'Check', 1, 'proj-1',
              '{"type":"interval","everyMs":3600000}', 'reuse_thread',
              '{"type":"root"}', '{"instanceId":"claude","model":"claude-opus-4-6"}',
              'full-access', 'default', 'idle', 1, 'user', 'server', ${nowIso}, ${nowIso}
            )
          `;
        }
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES
            ('msg-shared-1', ${ATLAS}, 'run-shared-a1', NULL, 'user', 0, ${nowIso}, ${nowIso}, ${JSON.stringify({ scheduledTaskId: sharedTaskA })}),
            ('msg-shared-2', ${ATLAS}, 'run-shared-a2', NULL, 'user', 0, ${nowIso}, ${nowIso}, ${JSON.stringify({ scheduledTaskId: sharedTaskA })}),
            ('msg-shared-3', ${ATLAS}, 'run-shared-b1', NULL, 'user', 0, ${nowIso}, ${nowIso}, ${JSON.stringify({ scheduledTaskId: sharedTaskB })})
        `;
        yield* recordTelemetryRow(sql, {
          id: "tel-shared-a1",
          botThreadId: ATLAS,
          threadId: ATLAS,
          runId: "run-shared-a1",
          category: "routine",
          triggerKind: "routine",
          model: "claude-opus-4-6",
          inputTokens: 10_000,
          outputTokens: 500,
          usdCost: 1.5,
          createdAt: nowIso,
        });
        yield* recordTelemetryRow(sql, {
          id: "tel-shared-a2",
          botThreadId: ATLAS,
          threadId: ATLAS,
          runId: "run-shared-a2",
          category: "routine",
          triggerKind: "routine",
          model: "claude-opus-4-6",
          inputTokens: 10_000,
          outputTokens: 500,
          usdCost: 1.5,
          createdAt: nowIso,
        });
        yield* recordTelemetryRow(sql, {
          id: "tel-shared-b1",
          botThreadId: ATLAS,
          threadId: ATLAS,
          runId: "run-shared-b1",
          category: "routine",
          triggerKind: "routine",
          model: "claude-opus-4-6",
          inputTokens: 20_000,
          outputTokens: 1_000,
          usdCost: 3.0,
          createdAt: nowIso,
        });

        const sharedReview = decodeUsageReview(
          yield* readFleetUsageReview(sql, {
            windowHours: 168,
            botNames: new Map([
              [NICO, "Nico"],
              [ATLAS, "Atlas"],
            ]),
          }),
        );
        const rowA = sharedReview.topRoutines.find((row) => row.taskId === sharedTaskA);
        const rowB = sharedReview.topRoutines.find((row) => row.taskId === sharedTaskB);
        assert.isDefined(rowA);
        assert.isDefined(rowB);
        assert.strictEqual(rowA?.runs, 2);
        assert.strictEqual(rowA?.usdCost, 3.0);
        assert.strictEqual(rowB?.runs, 1);
        assert.strictEqual(rowB?.usdCost, 3.0);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "names an archived Bot from its thread's title, and falls back to its id prefix only when the thread is gone",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const archived = ThreadId.make("475d6e6f-78b1-4c3e-9f0a-archived0001");
        const gone = ThreadId.make("9a1b2c3d-4e5f-4061-8a7b-gone00000001");
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            ${archived}, 'project-1', '  Booth Bot  ', 'codex', 'full-access', 'default',
            ${nowIso}, ${nowIso}, '{}'
          )
        `;
        for (const [id, botThreadId] of [
          ["tel-archived", archived],
          ["tel-gone", gone],
          ["tel-live", NICO],
        ] as const) {
          yield* recordTelemetryRow(sql, {
            id,
            botThreadId,
            threadId: botThreadId,
            category: "chat",
            triggerKind: "user",
            model: "claude-opus-4-6",
            inputTokens: 1_000,
            outputTokens: 100,
            usdCost: 0.1,
            createdAt: nowIso,
          });
        }

        const review = decodeUsageReview(
          yield* readFleetUsageReview(sql, {
            windowHours: 24,
            botNames: new Map([[NICO, "Nico"]]),
          }),
        );
        const nameOf = (id: ThreadId) =>
          review.byBot.find((row) => row.botThreadId === id)?.botName;
        assert.strictEqual(nameOf(NICO), "Nico");
        assert.strictEqual(nameOf(archived), "Booth Bot");
        assert.strictEqual(nameOf(gone), String(gone).slice(0, 12));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "surfaces ranked break-even recipe candidates and excludes one-off or already-bound routines",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        const hourlyTask = ScheduledTaskId.make("scheduled-task:hourly-ci");
        const boundTask = ScheduledTaskId.make("scheduled-task:already-bound");
        const onceTask = ScheduledTaskId.make("scheduled-task:one-off");

        for (const [taskId, title, scheduleJson] of [
          [hourlyTask, "Hourly CI Check", '{"type":"interval","everyMs":3600000}'],
          [boundTask, "Already Bound Watch", '{"type":"interval","everyMs":3600000}'],
          [onceTask, "One-Off Audit", '{"type":"once","at":"2026-12-10T00:00:00.000Z"}'],
        ] as const) {
          yield* sql`
            INSERT INTO scheduled_tasks (
              task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
              workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
              last_run_status, run_count, created_by, creation_source, created_at, updated_at
            ) VALUES (
              ${taskId}, ${title}, 'Check status', 1, 'proj-1',
              ${scheduleJson}, 'new_thread',
              '{"type":"root"}', '{"instanceId":"claude","model":"claude-opus-4-6"}',
              'full-access', 'default', 'idle', 5, 'user', 'server', ${nowIso}, ${nowIso}
            )
          `;
          yield* sql`
            INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, pause_when_away, paused_while_away)
            VALUES (${taskId}, ${NICO}, NULL, 0, 1, 0)
          `;
          for (let i = 0; i < 6; i += 1) {
            yield* recordTelemetryRow(sql, {
              id: `tel-${taskId}-${i}`,
              botThreadId: NICO,
              threadId: ThreadId.make(`t-${taskId}-${i}`),
              runId: `r-${taskId}-${i}`,
              category: "routine",
              triggerKind: "routine",
              routineTaskId: taskId,
              routineTitle: title,
              model: "claude-opus-4-6",
              inputTokens: 20_000,
              outputTokens: 1_500,
              usdCost: 0.12,
              createdAt: nowIso,
            });
          }
        }

        // Bind boundTask to an adopted pre-check recipe so usageReview filters it out.
        yield* upsertRoutinePreCheckBinding(sql, {
          taskId: boundTask,
          botThreadId: NICO,
          preCheckRecipeId: "rcp-existing-1",
          enabled: true,
        });

        const review = decodeUsageReview(
          yield* readFleetUsageReview(sql, {
            windowHours: 168,
            botNames: new Map([[NICO, "Nico"]]),
          }),
        );

        const rec = review.suggestions.find((s) => s.id === "recipe-breakeven-candidates");
        assert.isDefined(rec);
        assert.isTrue(rec?.detail.includes("Hourly CI Check"));
        assert.isTrue(rec?.detail.includes("N*="));
        assert.isFalse(rec?.detail.includes("Already Bound Watch"));
        assert.isFalse(rec?.detail.includes("One-Off Audit"));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "filters brief, voice, webhook, and 0%-skip routines and ranks eligible candidates before slicing top 15",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        yield* sql`
          CREATE TABLE IF NOT EXISTS nuko_morning_brief (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            task_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            update_commit TEXT
          )
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS nuko_voice_check (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            task_id TEXT NOT NULL,
            created_at TEXT NOT NULL
          )
        `;

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const seedRoutine = (
          taskId: string,
          title: string,
          scheduleJson: string,
          usdPerRun: number,
          runs: number,
        ) =>
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO scheduled_tasks (
                task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
                workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
                last_run_status, run_count, created_by, creation_source, created_at, updated_at
              ) VALUES (
                ${taskId}, ${title}, 'Check status.', 1, 'project:1', ${scheduleJson}, 'new_thread',
                '{"type":"root"}', '{"instanceId":"codex","model":"gpt-5"}',
                'full-access', 'default', 'idle', ${runs}, 'user', 'server', ${nowIso}, ${nowIso}
              )
            `;
            yield* sql`
              INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
              VALUES (${taskId}, ${NICO}, NULL, 0, 0)
            `;
            for (let i = 0; i < runs; i += 1) {
              yield* recordTelemetryRow(sql, {
                id: `tel-${taskId}-${i}`,
                botThreadId: NICO,
                threadId: ThreadId.make(`w-${taskId}-${i}`),
                runId: `r-${taskId}-${i}`,
                category: "routine",
                triggerKind: "routine",
                routineTaskId: taskId,
                routineTitle: title,
                inputTokens: 16_000,
                outputTokens: 2_000,
                usdCost: usdPerRun,
                createdAt: nowIso,
              });
            }
          });

        // 16 expensive ineligible routines so an eligible routine sits at rank #17 by raw spend.
        yield* seedRoutine("task-brief-1", "Morning Brief", '{"type":"fixed_time"}', 0.5, 10);
        yield* sql`INSERT INTO nuko_morning_brief (id, task_id, created_at) VALUES (1, 'task-brief-1', ${nowIso})`;
        yield* seedRoutine("task-voice-1", "Weekly Voice Check", '{"type":"fixed_time"}', 0.5, 10);
        yield* sql`INSERT INTO nuko_voice_check (id, task_id, created_at) VALUES (1, 'task-voice-1', ${nowIso})`;
        yield* seedRoutine("task-webhook-1", "GitHub Webhook", '{"type":"webhook"}', 0.5, 10);

        // Zero-skip routine (5 settled runs, 0 nothing_to_report) — must NOT get a 0.05 floor!
        yield* seedRoutine(
          "task-zero-skip",
          "Always Actionable Audit",
          '{"type":"interval","everyMs":3600000}',
          0.5,
          10,
        );
        for (let i = 0; i < 5; i += 1) {
          yield* sql`
            INSERT INTO nuko_routine_runs (
              occurrence_id, task_id, thread_id, state, started_at, settled_at, result_kind
            ) VALUES (
              ${`occ-zs-${i}`}, 'task-zero-skip', ${`w-task-zero-skip-${i}`}, 'settled', ${nowIso}, ${nowIso}, 'attention'
            )
          `;
        }

        // 12 more expensive one-off routines to push our eligible candidate past position 15.
        for (let i = 0; i < 12; i += 1) {
          yield* seedRoutine(
            `task-oneoff-${i}`,
            `OneOff Expensive ${i}`,
            '{"type":"once"}',
            0.4,
            10,
          );
        }

        // Rank #17 by raw spend, but genuinely eligible and amortizes cleanly!
        yield* seedRoutine(
          "task-rank-17",
          "Quiet Hourly Queue Poll",
          '{"type":"interval","everyMs":3600000}',
          0.12,
          20,
        );

        const review = decodeUsageReview(
          yield* readFleetUsageReview(sql, {
            windowHours: 168,
            botNames: new Map([[NICO, "Nico"]]),
          }),
        );

        assert.strictEqual(review.topRoutines.length, 15);
        const rec = review.suggestions.find((s) => s.id === "recipe-breakeven-candidates");
        assert.isDefined(rec);
        assert.isTrue(rec?.detail.includes("Quiet Hourly Queue Poll"));
        assert.isFalse(rec?.detail.includes("Morning Brief"));
        assert.isFalse(rec?.detail.includes("Weekly Voice Check"));
        assert.isFalse(rec?.detail.includes("GitHub Webhook"));
        assert.isFalse(rec?.detail.includes("Always Actionable Audit"));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "preserves known $0 pricing without falling back to token-only qualification, while still qualifying genuinely unpriced routines",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        const knownZeroTask = ScheduledTaskId.make("scheduled-task:known-zero-usd");
        const unpricedLocalTask = ScheduledTaskId.make("scheduled-task:unpriced-local");
        const legacyUnpricedTask = ScheduledTaskId.make("scheduled-task:legacy-unpriced");

        for (const [taskId, title] of [
          [knownZeroTask, "Known Free Tier Poll"],
          [unpricedLocalTask, "Unpriced Local Ollama Poll"],
          [legacyUnpricedTask, "Legacy Unpriced Ollama Poll"],
        ] as const) {
          yield* sql`
            INSERT INTO scheduled_tasks (
              task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
              workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
              last_run_status, run_count, created_by, creation_source, created_at, updated_at
            ) VALUES (
              ${taskId}, ${title}, 'Check status.', 1, 'proj-1',
              '{"type":"interval","everyMs":3600000}', 'new_thread',
              '{"type":"root"}', '{"instanceId":"codex","model":"gpt-5"}',
              'full-access', 'default', 'idle', 20, 'user', 'server', ${nowIso}, ${nowIso}
            )
          `;
          yield* sql`
            INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
            VALUES (${taskId}, ${NICO}, NULL, 0, 0)
          `;
        }

        // Known $0 priced rows (usdPricingAvailable: true, usdCost: 0) -> MUST NOT qualify!
        for (let i = 0; i < 20; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `tel-zero-${i}`,
            botThreadId: NICO,
            threadId: ThreadId.make(`t-zero-${i}`),
            runId: `r-zero-${i}`,
            category: "routine",
            triggerKind: "routine",
            routineTaskId: knownZeroTask,
            routineTitle: "Known Free Tier Poll",
            model: "free-tier-model",
            inputTokens: 25_000,
            outputTokens: 2_000,
            usdCost: 0,
            usdPricingAvailable: true,
            createdAt: nowIso,
          });
        }

        // Genuinely unpriced rows (usdCost: null / usdPricingAvailable: false) -> qualifies via tokens!
        for (let i = 0; i < 20; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `tel-unpriced-${i}`,
            botThreadId: NICO,
            threadId: ThreadId.make(`t-unpriced-${i}`),
            runId: `r-unpriced-${i}`,
            category: "routine",
            triggerKind: "routine",
            routineTaskId: unpricedLocalTask,
            routineTitle: "Unpriced Local Ollama Poll",
            model: "ollama/llama3",
            inputTokens: 25_000,
            outputTokens: 2_000,
            usdCost: null,
            usdPricingAvailable: false,
            createdAt: nowIso,
          });
        }

        // Legacy unpriced rows (usd_pricing_available IS NULL, usd_cost = 0, model = 'ollama/qwen')
        for (let i = 0; i < 20; i += 1) {
          yield* sql`
            INSERT INTO nuko_rsi_telemetry (
              id, bot_thread_id, thread_id, run_id, category, trigger_kind,
              routine_task_id, routine_title, model, input_tokens, output_tokens,
              usd_cost, usd_pricing_available, created_at
            ) VALUES (
              ${`tel-legacy-unpriced-${i}`}, ${NICO}, ${`t-leg-${i}`}, ${`r-leg-${i}`},
              'routine', 'routine', ${legacyUnpricedTask}, 'Legacy Unpriced Ollama Poll',
              'ollama/qwen2.5', 25000, 2000, 0, NULL, ${nowIso}
            )
          `;
        }

        const review = decodeUsageReview(
          yield* readFleetUsageReview(sql, {
            windowHours: 168,
            botNames: new Map([[NICO, "Nico"]]),
          }),
        );

        const rec = review.suggestions.find((s) => s.id === "recipe-breakeven-candidates");
        assert.isDefined(rec);
        assert.isFalse(rec?.detail.includes("Known Free Tier Poll"));
        assert.isTrue(rec?.detail.includes("Unpriced Local Ollama Poll"));
        assert.isTrue(rec?.detail.includes("Legacy Unpriced Ollama Poll"));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
