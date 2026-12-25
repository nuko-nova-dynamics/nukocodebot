import { beforeEach, assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ensureBotWakeBatch } from "../botWakeBatch.ts";
import { ensureCorrectionTables } from "../dayReview/corrections.ts";
import { ensureDayReviewTable } from "../dayReview/store.ts";
import { setNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import {
  appendExperimentLedgerEntry,
  buildHypothesisKey,
  hashChangePayload,
} from "./experimentLedger.ts";
import { LESSONS } from "./lessons.ts";
import {
  clearWeaknessBacklog,
  readLoopDay,
  reportSilentStages,
  silentStages,
  untriedLessons,
} from "./loopHealth.ts";
import * as RsiService from "./RsiService.ts";
import { encodeRsiJson, listWeaknesses, upsertWeakness } from "./store.ts";
import { recordTurnTelemetryAndDetectWeaknesses } from "./telemetry.ts";
import { swapBotDecidesOffTheRecord } from "../memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const BOT = ThreadId.make("bot:worker");
const CHIEF = ThreadId.make("bot:chief");
const day = (date: number, hour = 12) => Date.UTC(2026, 11, date, hour);
const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const run = <A, E>(test: Effect.Effect<A, E, SqlClient.SqlClient | RsiService.RsiService>) =>
  Effect.gen(function* () {
    setNukoOwner(TEST_OWNER);
    const sql = yield* SqlClient.SqlClient;
    yield* ensureBotWakeBatch(sql);
    yield* ensureCorrectionTables(sql);
    yield* ensureDayReviewTable(sql);
    for (const [id, config] of [
      [BOT, '{"botConfig":{"enabled":true}}'],
      [CHIEF, '{"botConfig":{"enabled":true,"chief":true}}'],
    ] as const)
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json, provider_instance_id
        ) VALUES (${id}, 'project:demo', ${id}, 'opencode', 'full-access', 'default',
          '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', ${config}, 'opencode')`;
    return yield* test;
  }).pipe(Effect.provide(RsiService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))));

const messages = Effect.fn("messages")(function* (
  at: number,
  count: number,
  text = "send the report to Mira",
) {
  const sql = yield* SqlClient.SqlClient;
  for (let index = 0; index < count; index += 1) {
    const sent = iso(at + index);
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${`m-${at}-${index}`}, ${BOT}, NULL, NULL, 'user', 0, ${sent}, ${sent},
        ${encodeRsiJson({
          id: `m-${at}-${index}`,
          threadId: BOT,
          runId: null,
          nodeId: null,
          role: "user",
          text,
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: sent,
          updatedAt: sent,
        })})`;
  }
});

const correction = Effect.fn("correction")(function* (at: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO nuko_rsi_corrections (message_id, bot_thread_id, cause, quote_start,
      quote_length, revision, said_at, night, recorded_at)
    VALUES (${`c-${at}`}, ${BOT}, 'asked_again', 0, 1, '', ${iso(at)}, '', ${iso(at)})`;
});

const review = Effect.fn("review")(function* (at: number, status: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO nuko_day_reviews (occurrence_id, task_id, bot_thread_id, window_start,
      window_end, started_at, finished_at, status, error, findings_json, calls_json, machines_json,
      not_checked_json)
    VALUES (${`r-${at}`}, 'dream', ${BOT}, '', '', ${iso(at)}, ${iso(at)}, ${status},
      ${status === "failed" ? "no such method" : null}, '[]', '[]', '[]', '[]')`;
});

const UNSETTLED = LESSONS[0]!;
const idea = Effect.fn("idea")(function* (at: number, reason: string, id = `imp-${at}`) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO nuko_rsi_improvements (id, bot_thread_id, domain, stage, risk_tier, title,
      hypothesis, target_artifact, change_summary, change_payload_json, holdout_passed,
      verifier_verdict, decision_reason, created_at, updated_at)
    VALUES (${id}, ${BOT}, 'behavior', 'rejected', 'guarded', ${UNSETTLED.title},
      ${UNSETTLED.rule}, ${UNSETTLED.targetArtifact}, ${UNSETTLED.rule}, '{}', 1, 'rejected',
      ${reason}, ${iso(at)}, ${iso(at)})`;
});

const unsettled = Effect.fn("unsettled")(function* (at: number, times = 2) {
  const sql = yield* SqlClient.SqlClient;
  for (let index = 0; index < times; index += 1)
    yield* upsertWeakness(sql, {
      id: "wk-unsettled",
      botThreadId: BOT,
      domain: "behavior",
      source: "telemetry",
      title: "Day review: Unsettled thread",
      evidence: "A finished run was left unsettled.",
      fingerprint: "day_review:unsettled_thread:local",
      severity: 2,
      nowIso: iso(at),
    });
});

const NO_ANSWER = "Verifier timed out after 151200s without verdict.";
const stagesOn = (date: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* silentStages(sql, day(date))).map(({ stage }) => stage);
  });
const wakes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly bot_thread_id: string; readonly text: string }>`
    SELECT bot_thread_id, text FROM nuko_bot_wakes ORDER BY queued_at, wake_key`;
});

it.effect("fires for each stage on the days it was silent from Dec 9 to 21, and only then", () =>
  run(
    Effect.gen(function* () {
      yield* unsettled(day(8));
      for (let date = 8; date <= 21; date += 1) yield* messages(day(date, 1), 50);
      for (const date of [9, 10, 11, 13, 16]) yield* idea(day(date, 6), NO_ANSWER);
      for (let date = 8; date <= 21; date += 1)
        yield* review(day(date, 7), date >= 17 ? "failed" : "completed");
      assert.sameMembers([...(yield* stagesOn(9))], ["corrections"]);
      assert.sameMembers([...(yield* stagesOn(10))], ["corrections", "verdicts"]);
      assert.sameMembers([...(yield* stagesOn(17))], ["corrections", "verdicts"]);
      for (const date of [18, 21])
        assert.sameMembers(
          [...(yield* stagesOn(date))],
          ["nightly review", "corrections", "ideas", "verdicts"],
        );
    }),
  ),
);

it.effect("stays quiet while every stage gives something out, and on a day without input", () =>
  run(
    Effect.gen(function* () {
      yield* unsettled(day(8));
      for (const date of [19, 20]) {
        yield* messages(day(date, 1), 50);
        yield* correction(day(date, 2));
        yield* review(day(date, 7), "failed");
        yield* review(day(date, 8), "completed");
      }
      yield* idea(day(19, 5), "The rule restates one the Bot has.", "judged");
      assert.deepEqual([...(yield* stagesOn(20))], []);
      for (const date of [21, 22]) {
        yield* messages(day(date, 1), 5);
        yield* messages(day(date, 2), 40, "off the record: the marina deal is dead");
      }
      assert.deepEqual([...(yield* stagesOn(22))], []);
    }),
  ),
);

it.effect("tells the chief of staff once, with the stage and where reading stopped", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO nuko_rsi_corrections_read (id, read_until, problem)
        VALUES (1, '2026-12-19T10:15:00.000Z', 'the model calls failed or took too long')`;
      for (const date of [20, 21, 22]) yield* messages(day(date, 1), 300);
      yield* reportSilentStages(sql, day(21));
      yield* reportSilentStages(sql, day(21) + 900_000);
      yield* reportSilentStages(sql, day(22));
      const [first, ...more] = yield* wakes;
      assert.deepEqual(more, []);
      assert.strictEqual(first?.bot_thread_id, CHIEF);
      for (const part of ["corrections", "300 messages from Alex", "Dec 19", "took too long"])
        assert.include(first?.text, part);
      yield* correction(day(22, 13));
      yield* reportSilentStages(sql, day(22, 14));
      for (const date of [24, 25]) yield* messages(day(date, 1), 300);
      yield* reportSilentStages(sql, day(25));
      assert.lengthOf(yield* wakes, 2);
    }),
  ),
);

it.effect(
  "closes a weakness not seen for a week, and sends one that goes on untouched weekly",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* unsettled(day(2), 6);
        yield* clearWeaknessBacklog(sql, day(8));
        assert.strictEqual((yield* listWeaknesses(sql, BOT, 5))[0]?.status, "open");
        yield* unsettled(day(11), 1);
        yield* clearWeaknessBacklog(sql, day(12));
        yield* clearWeaknessBacklog(sql, day(13));
        const [told, ...more] = yield* wakes;
        assert.deepEqual(more, []);
        assert.strictEqual(told?.bot_thread_id, CHIEF);
        assert.include(told?.text, "Unsettled thread (7 times since");
        yield* clearWeaknessBacklog(sql, day(19));
        const [closed] = yield* listWeaknesses(sql, BOT, 5);
        assert.strictEqual(closed?.status, "resolved");
        assert.include(closed?.evidence, "not seen for 7 days");
        yield* unsettled(day(20), 1);
        assert.strictEqual((yield* listWeaknesses(sql, BOT, 5))[0]?.status, "open");
      }),
    ),
);

const turn = (index: number, toolErrors: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
      id: `turn:${index}`,
      botThreadId: BOT,
      threadId: BOT,
      category: "chat",
      inputTokens: 10,
      outputTokens: 10,
      toolErrors,
      createdAt: iso(day(9) + index * 60_000),
    });
  });

it.effect("counts tool errors by the turns that had them, also in what was counted before", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* turn(0, 9);
      for (let index = 1; index <= 15; index += 1) yield* turn(index, 0);
      yield* turn(16, 1);
      const errors = Effect.map(listWeaknesses(sql, BOT, 5), (rows) =>
        rows.find(({ fingerprint }) => fingerprint === "telemetry:high-tool-errors")!,
      );
      assert.strictEqual((yield* errors).frequency, 2);
      yield* sql`UPDATE nuko_rsi_weaknesses SET frequency = 1123, priority_score = 99,
        evidence = evidence || char(10) || 'Turn turn:3 recorded 0 tool error(s); rolling.'`;
      yield* clearWeaknessBacklog(sql, day(10));
      const repaired = yield* errors;
      assert.strictEqual(repaired.frequency, 2);
      assert.isBelow(repaired.priorityScore, 20);
      assert.notInclude(repaired.evidence, "recorded 0 tool");
    }),
  ),
);

it.effect("counts an idea that waits over a day as unanswered, until a verdict comes", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* idea(day(2, 6), 'Verifier failed while reviewing "imp": no route');
      yield* idea(day(9, 6), "", "imp-waits");
      yield* sql`UPDATE nuko_rsi_improvements SET stage = 'evaluated', verifier_verdict = 'pending',
        decision_reason = NULL WHERE id = 'imp-waits'`;
      assert.deepEqual([...(yield* stagesOn(9))], []);
      assert.deepEqual([...(yield* stagesOn(11))], ["verdicts"]);
      yield* sql`UPDATE nuko_rsi_improvements SET verifier_verdict = 'approved',
        updated_at = ${iso(day(11, 6))} WHERE id = 'imp-waits'`;
      assert.deepEqual([...(yield* stagesOn(11))], []);
    }),
  ),
);

it.effect("tries an idea again when its verifier never answered, and not when it was judged", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rsi = yield* RsiService.RsiService;
      yield* TestClock.setTime(day(21));
      yield* unsettled(day(20));
      const remember = (evidenceSummary: string, experimentId: string) =>
        appendExperimentLedgerEntry(sql, {
          experimentId,
          botThreadId: BOT,
          domain: "behavior",
          targetArtifact: UNSETTLED.targetArtifact,
          hypothesisKey: buildHypothesisKey({
            domain: "behavior",
            targetArtifact: UNSETTLED.targetArtifact,
            title: UNSETTLED.title,
            hypothesis: UNSETTLED.rule,
            changePayload: { text: UNSETTLED.rule },
          }),
          changePayloadHash: hashChangePayload({ text: UNSETTLED.rule }),
          verdict: "rejected",
          evidenceSummary,
          reopenCondition: "new_live_failure",
          evidenceWatermark: {
            telemetryTurns: 0,
            totalUsd7d: 0,
            liveEvalCount: 0,
            activePolicyVersion: 0,
          },
          createdAt: iso(day(13)),
        });
      const failed = 'Verifier failed while reviewing "imp-older": no route';
      yield* idea(day(12), failed, "imp-older");
      yield* remember(failed, "imp-older");
      yield* idea(day(13), NO_ANSWER, "imp-old");
      yield* remember(NO_ANSWER, "imp-old");
      const late = "Experiment timed out after 24h without completion.";
      yield* idea(day(14), late, "imp-late");
      yield* sql`UPDATE nuko_rsi_improvements SET holdout_passed = NULL WHERE id = 'imp-late'`;
      yield* remember(late, "imp-late");
      yield* rsi.reconcile();
      const tried = (yield* rsi.getBotSnapshot(BOT)).improvements.filter(
        ({ stage }) => stage !== "rejected",
      );
      assert.deepEqual(
        tried.map(({ targetArtifact }) => targetArtifact),
        [UNSETTLED.targetArtifact],
      );
      yield* sql`DELETE FROM nuko_rsi_improvements`;
      yield* sql`UPDATE nuko_rsi_weaknesses SET status = 'open'`;
      yield* remember("The rule restates one the Bot already has.", "imp-judged");
      yield* rsi.reconcile();
      assert.lengthOf((yield* rsi.getBotSnapshot(BOT)).improvements, 0);
    }),
  ),
);

it.effect.each(
  LESSONS.filter(
    ({ weakness, retired }) => weakness.startsWith("owner_correction:") && retired !== true,
  ),
)("corrections of one kind become an idea that passes evaluation: $title", (lesson) =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      yield* TestClock.setTime(day(21));
      for (let index = 0; index < 8; index += 1)
        yield* rsi.recordOwnerCorrection({
          botThreadId: BOT,
          messageId: `said-${index}`,
          cause: lesson.weakness.slice("owner_correction:".length) as never,
          quote: "I already told you",
          saidAt: iso(day(20) + index),
        });
      yield* rsi.reconcile();
      yield* TestClock.adjust("5 minutes");
      yield* rsi.reconcile();
      const [tried] = (yield* rsi.getBotSnapshot(BOT)).improvements;
      assert.strictEqual(tried?.targetArtifact, lesson.targetArtifact);
      assert.strictEqual(tried?.decisionReason, null);
      assert.isTrue(tried?.holdoutPassed);
      assert.isTrue(tried?.requiresOwnerApproval);
    }),
  ),
);

it.effect("says that a server has no model to read with, without calling the stage broken", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const date of [9, 10, 11]) yield* messages(day(date, 8), 60);
      yield* sql`INSERT INTO nuko_rsi_corrections_read (id, read_until, problem)
        VALUES (1, ${iso(day(8))}, 'no model can read them now')`;
      const corrections = (yield* readLoopDay(sql, day(11))).find(
        ({ stage }) => stage === "corrections",
      );
      assert.include(corrections!.output, "no model that may read them");
      assert.deepEqual([...(yield* stagesOn(11))], []);
      yield* reportSilentStages(sql, day(11));
      assert.lengthOf(yield* wakes, 0);
      yield* sql`UPDATE nuko_rsi_corrections_read SET has_read = 1`;
      assert.deepEqual([...(yield* stagesOn(11))], ["corrections"]);
    }),
  ),
);

it.effect(
  "tells the chief when reading has failed for a day, however few messages there were",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* correction(day(3));
        yield* messages(day(11, 8), 1);
        yield* sql`INSERT INTO nuko_rsi_corrections_read (id, read_until, problem, failing_since)
        VALUES (1, ${iso(day(10))}, 'the model calls failed or took too long', ${iso(day(10, 13))})`;
        assert.deepEqual([...(yield* stagesOn(11))], []);
        yield* sql`UPDATE nuko_rsi_corrections_read SET failing_since = ${iso(day(10, 11))}`;
        assert.deepEqual([...(yield* stagesOn(11))], ["corrections"]);
      }),
    ),
);

it.effect("waits a day before it tries a rule again whose evaluation crashed or timed out", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* unsettled(day(9));
      yield* idea(day(10), "Autonomous evaluation failed unexpectedly.");
      yield* sql`UPDATE nuko_rsi_improvements SET holdout_passed = NULL, verifier_verdict = 'pending'`;
      const open = (at: number) =>
        Effect.map(untriedLessons(sql, BOT, iso(at)), (lessons) => lessons.length);
      assert.strictEqual(yield* open(day(10, 20)), 0);
      assert.strictEqual(yield* open(day(11, 13)), 1);
    }),
  ),
);
