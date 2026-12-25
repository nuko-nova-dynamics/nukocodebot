import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import ScheduledTasksMigration from "../../persistence/Migrations/OrchestrationV2/ScheduledTasks.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ensureRoutineTables } from "../routines/routineStore.ts";
import { makeRsiAutoVerifier } from "./autoVerifier.ts";
import { readLoopDay } from "./loopHealth.ts";
import { loopModels, modelForAttempt } from "./loopModels.ts";
import * as RsiService from "./RsiService.ts";
import { ensureRsiTables, readRsiExperimentTelemetry24h } from "./store.ts";
import { isClaude } from "./toolFreeModel.ts";
import { recordVerifierTelemetryOutcome } from "./verifier.ts";

const BOT = ThreadId.make("bot:worker");
const START = Date.UTC(2026, 11, 21, 12);
const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
const pick = (model: string) => ({ instanceId: ProviderInstanceId.make("opencode"), model });
const answer = (kind: string) => ({
  findings: [
    { kind, severity: 80, machine: "none", threadId: "", evidence: "why", suggestedAction: "none" },
  ],
});

const idea = Effect.fn("idea")(function* (
  id: string,
  fields: {
    readonly stage?: string;
    readonly verdict?: string;
    readonly reason?: string;
    readonly title?: string;
    readonly at?: number;
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const at = iso(fields.at ?? START);
  yield* sql`INSERT INTO nuko_rsi_improvements (id, bot_thread_id, domain, stage, risk_tier, title,
      hypothesis, target_artifact, change_summary, change_payload_json, holdout_passed,
      requires_owner_approval, verifier_verdict, decision_reason, created_at, updated_at)
    VALUES (${id}, ${BOT}, 'behavior', ${fields.stage ?? "evaluated"}, 'guarded',
      ${fields.title ?? id}, 'Say it once.', ${`hypothesis:${fields.title ?? id}`}, 'Say it once.',
      '{"text":"Say it once."}', 1, 1, ${fields.verdict ?? "pending"}, ${fields.reason ?? null},
      ${at}, ${at})`;
});

const stages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: string; readonly stage: string }>`
    SELECT id, stage FROM nuko_rsi_improvements ORDER BY id`;
  return Object.fromEntries(rows.map(({ id, stage }) => [id, stage]));
});

const withVerifier = <A, E>(
  runVerifier: RsiService.RsiRunVerificationInput["run"],
  test: Effect.Effect<A, E, SqlClient.SqlClient | RsiService.RsiService>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    yield* ensureRsiTables(yield* SqlClient.SqlClient);
    return yield* test;
  }).pipe(
    Effect.provide(
      RsiService.makeLayer({ runVerifier }).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    ),
  );

const judge = (models: ReadonlyArray<string>, replies: Readonly<Record<string, string>>) => {
  let tries = 0;
  return makeRsiAutoVerifier({
    currentPolicy: () => Effect.succeed(null),
    instructions: () => Effect.succeed(""),
    modelFor: () =>
      Effect.sync(() => {
        const model = models[tries++ % models.length];
        return model === undefined ? null : pick(model);
      }),
    generate: ({ modelSelection, onUsage }) => {
      const reply = replies[modelSelection.model];
      if (reply !== undefined) onUsage({ inputTokens: 90, outputTokens: 4, costUsd: 0 });
      return reply === undefined
        ? Effect.fail(
            new TextGenerationError({ operation: "generateDayReview", detail: "no route" }),
          )
        : Effect.succeed(answer(reply));
    },
  });
};

const NO_VERDICT: ReadonlyArray<{
  readonly name: string;
  readonly runVerifier: RsiService.RsiRunVerificationInput["run"];
  readonly why: string;
}> = [
  {
    name: "no model is available",
    runVerifier: judge([], {}),
    why: "No non-Claude model can verify",
  },
  {
    name: "the model fails",
    runVerifier: judge(["ember"], {}),
    why: "opencode/ember: no route",
  },
  {
    name: "the answer holds no verdict",
    runVerifier: judge(["ember"], { ember: "maybe" }),
    why: "no single approve",
  },
  { name: "the verifier never ends", runVerifier: () => Effect.never, why: "timed out" },
];

it.effect.each(NO_VERDICT)(
  "keeps an idea waiting when $name, says why, and tries again in an hour",
  ({ runVerifier, why }) => {
    let calls = 0;
    return withVerifier(
      (item, onUsage) => {
        calls += 1;
        return runVerifier(item, onUsage);
      },
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const sql = yield* SqlClient.SqlClient;
        yield* idea("imp");
        const round = Effect.gen(function* () {
          const fiber = yield* rsi.reconcile().pipe(Effect.forkChild);
          yield* SlowClock.adjust(Duration.minutes(11));
          yield* Fiber.join(fiber);
        });
        yield* round;
        assert.deepEqual(yield* stages, { imp: "evaluated" });
        const day = yield* readLoopDay(sql, START + 3_600_000);
        assert.include(day.find(({ stage }) => stage === "verdicts")!.output, why);
        yield* round;
        assert.strictEqual(calls, 1);
        yield* SlowClock.adjust(Duration.hours(1));
        yield* round;
        assert.strictEqual(calls, 2);
        assert.deepEqual(yield* stages, { imp: "evaluated" });
      }),
    );
  },
);

it.effect("asks the next model at the next try, and a real no still rejects", () =>
  withVerifier(
    judge(["ember", "flash"], { flash: "reject" }),
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      const sql = yield* SqlClient.SqlClient;
      const verdict = Effect.gen(function* () {
        const [row] = yield* sql<{ readonly model: string; readonly verdict: string }>`
          SELECT verifier_model AS model, verifier_verdict AS verdict FROM nuko_rsi_improvements`;
        return { ...row! };
      });
      yield* idea("imp");
      yield* rsi.reconcile();
      assert.deepEqual(yield* verdict, { model: "ember", verdict: "pending" });
      const spend = yield* readRsiExperimentTelemetry24h(sql, BOT);
      assert.isAbove(spend.todayTokens, 100);
      assert.strictEqual(spend.todayUnpricedTurns, 0);
      yield* SlowClock.adjust(Duration.hours(1));
      yield* rsi.reconcile();
      assert.deepEqual(yield* verdict, { model: "flash", verdict: "rejected" });
      assert.deepEqual(yield* stages, { imp: "rejected" });
    }),
  ),
);

it.effect("gives every model its turn, also when two providers offer the same one", () =>
  withVerifier(
    judge([], {}),
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const models = ["a/ember", "b/other", "c/ember", "d/flash"].map((name) => ({
        instanceId: ProviderInstanceId.make(name.split("/")[0]!),
        model: name.split("/")[1]!,
      }));
      const asked: Array<string> = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const model = yield* modelForAttempt(sql, models, "imp");
        asked.push(model!.instanceId);
        yield* recordVerifierTelemetryOutcome(sql, {
          botThreadId: BOT,
          improvementId: "imp",
          outcome: "failed",
          durationMs: 1,
        });
      }
      assert.deepEqual(asked, ["a", "b", "c", "d", "a"]);
      assert.isNull(yield* modelForAttempt(sql, [], "imp"));
    }),
  ),
);

it("never takes Claude for an independent model, whichever provider offers it", () => {
  assert.isTrue(isClaude("claudeAgent", "anything"));
  assert.isTrue(isClaude("opencode", "anthropic/claude-sonnet"));
  assert.isFalse(isClaude("opencode", "ember"));
});

it.effect("lets go of a reviewer that ended without a verdict, also after an earlier failure", () =>
  withVerifier(
    judge([], {}),
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      const sql = yield* SqlClient.SqlClient;
      yield* idea("imp", { at: START - 3 * 3_600_000 });
      yield* sql`UPDATE nuko_rsi_improvements SET verifier_notes = 'no route',
        verifier_thread_id = 'reviewer', verifier_run_id = 'run:reviewer'`;
      yield* rsi.reconcile();
      const [row] = yield* sql<{ readonly thread: string | null; readonly run: string | null }>`
        SELECT verifier_thread_id AS thread, verifier_run_id AS run FROM nuko_rsi_improvements`;
      assert.deepEqual({ ...row! }, { thread: null, run: null });
      assert.deepEqual(yield* stages, { imp: "evaluated" });
    }),
  ),
);

it.effect("puts back only ideas nobody judged, one of each title", () =>
  withVerifier(
    judge([], {}),
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      const none = 'Verifier failed while reviewing "x": No non-Claude model can verify here.';
      const late = "Verifier timed out after 151200s without verdict.";
      const old = { stage: "rejected", at: START - 86_400_000 };
      yield* idea("a-old", { ...old, reason: late, title: "twice" });
      yield* idea("b-new", { stage: "rejected", reason: none, title: "twice" });
      yield* idea("c-judged", { ...old, verdict: "rejected", reason: "Restates a rule." });
      yield* idea("d-owner", { ...old, reason: "Rejected by owner." });
      yield* idea("e-late", { ...old, reason: late, title: "settled" });
      yield* idea("f-settled", { ...old, verdict: "rejected", reason: "No.", title: "settled" });
      yield* rsi.reconcile();
      const expected = {
        "a-old": "rejected",
        "b-new": "evaluated",
        "c-judged": "rejected",
        "d-owner": "rejected",
        "e-late": "rejected",
        "f-settled": "rejected",
      };
      assert.deepEqual(yield* stages, expected);
      yield* SlowClock.adjust(Duration.hours(2));
      yield* rsi.reconcile();
      assert.deepEqual(yield* stages, expected);
    }),
  ),
);

it.effect("takes only the Bot's own dream models for a verdict, in a fixed order", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ScheduledTasksMigration;
    yield* ensureRoutineTables(sql);
    const dream = (task: string, bot: string, model: string) =>
      sql`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, project_id,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by,
          creation_source, created_at, updated_at, last_run_status, run_count)
        VALUES (${task}, 'Dream', 'dream', 1, '{}', 'project', '{}', ${JSON.stringify(pick(model))},
          'full-access', 'default', 'agent', 'mcp', ${iso(START)}, ${iso(START)}, 'never', 0)`.pipe(
        Effect.andThen(sql`INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model)
          VALUES (${task}, ${bot}, 'dream', 1)`),
      );
    yield* dream("task:3", "bot:other", "theirs");
    yield* dream("task:2", BOT, "second");
    yield* dream("task:1", BOT, "first");
    const model = {
      providers: Effect.succeed([]),
      usable: (all: ReadonlyArray<ModelSelection>) => Effect.succeed([...all]),
    };
    const names = (models: ReadonlyArray<ModelSelection>) => models.map((one) => one.model);
    const own = yield* loopModels(sql, model, { botThreadId: BOT, own: pick("own") });
    assert.deepEqual(names(own), ["own", "first", "second"]);
    assert.deepEqual(names(yield* loopModels(sql, model)), ["theirs", "first", "second"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
