import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_RSI_BEHAVIOR_POLICY,
  DEFAULT_RSI_MEMORY_POLICY,
} from "@t3tools/contracts/nuko/rsi";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { DayReviewGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import ScheduledTasksMigration from "../../../persistence/Migrations/OrchestrationV2/ScheduledTasks.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { ProviderInstanceRegistry } from "../../../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { TextGeneration } from "../../../textGeneration/TextGeneration.ts";
import { TextGenerators } from "../../../textGeneration/TextGenerators.ts";
import { ensureRoutineTables } from "../../routines/routineStore.ts";
import * as RsiService from "../../rsi/RsiService.ts";
import {
  encodeRsiJson,
  readRsiExperimentTelemetry24h,
  savePolicyCheckpoint,
} from "../../rsi/store.ts";
import { recordVerifierTelemetryOutcome } from "../../rsi/verifier.ts";

const BOT = ThreadId.make("bot-rsi-auto-verifier");
const BOT_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("opencode"),
  model: "px/verifier-model",
};

const CLAUDE_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude_sec"),
  model: "claude-model",
};

const CODEX_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "codex-model",
};

const DISABLED_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("opencode_off"),
  model: "px/disabled-model",
};

const provider = (instanceId: string, driver: string, enabled = true) => ({
  instanceId,
  driver,
  enabled,
  installed: true,
  status: enabled ? "ready" : "disabled",
  auth: { status: "authenticated" },
  models: [],
});

const saveDream = (input: {
  readonly ownModel: boolean;
  readonly model: ModelSelection;
  readonly fallback?: ModelSelection;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ScheduledTasksMigration;
    yield* ensureRoutineTables(sql);
    const now = "2026-12-12T00:00:00.000Z";
    yield* sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
        model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
        created_at, updated_at, last_run_status, run_count
      ) VALUES (
        'task-dream', 'Dream', 'dream', 1, '{}', 'project', '{}', ${JSON.stringify(input.model)},
        'full-access', 'default', 'agent', 'mcp', ${now}, ${now}, 'never', 0
      )
    `;
    yield* sql`
      INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, fallback_model_json)
      VALUES (
        'task-dream', ${BOT}, 'dream', ${input.ownModel ? 1 : 0},
        ${input.fallback === undefined ? null : JSON.stringify(input.fallback)}
      )
    `;
  });

let duringCall: Effect.Effect<void> = Effect.void;
let reportsUsage = true;

const productionLayer = (
  verdict: "approve" | "reject" | "unsure",
  calls: Array<DayReviewGenerationInput>,
  botModel: ModelSelection = BOT_MODEL,
) =>
  RsiService.layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(
      Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        findThread: (threadId: ThreadId) =>
          Effect.succeed(
            threadId === BOT
              ? ({
                  id: BOT,
                  deletedAt: null,
                  modelSelection: botModel,
                  botConfig: {},
                  lineage: { parentThreadId: null },
                } as never)
              : null,
          ),
        listAppOwnedChildThreadIds: () => Effect.succeed([]),
        listGroupedWorkerIds: () => Effect.succeed([]),
        getThreadRecords: () => Effect.succeed(null),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    ),
    Layer.provide(
      Layer.succeed(TextGeneration, {
        generateDayReview: (input: DayReviewGenerationInput) => {
          calls.push(input);
          if (reportsUsage) input.onUsage?.({ inputTokens: 900, outputTokens: 40, costUsd: 0 });
          return duringCall.pipe(
            Effect.as({
              findings: [
                {
                  kind: verdict,
                  severity: 85,
                  machine: "none",
                  threadId: "",
                  evidence:
                    verdict === "approve"
                      ? "A concrete read-only sweep that skips no approval."
                      : "Too vague to check.",
                  suggestedAction: "none",
                },
              ],
            }),
          );
        },
      } as never),
    ),
    Layer.provide(
      Layer.succeed(ProviderRegistry, {
        getProviders: Effect.succeed([
          provider("opencode", "opencode"),
          provider("opencode_off", "opencode", false),
          provider("claude_sec", "claudeAgent"),
          provider("codex", "codex"),
        ] as never),
      } as never),
    ),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry, {
        getInstance: (instanceId: string) =>
          Effect.succeed({
            enabled: true,
            textGeneration:
              instanceId === "codex" ? {} : { generateDayReview: () => Effect.die("unused") },
          }),
      } as never),
    ),
    Layer.provide(Layer.succeed(TextGenerators, { runner: () => Effect.undefined } as never)),
    Layer.provide(NodeServices.layer),
  );

const proposeSafeDreamHypothesis = Effect.gen(function* () {
  const rsi = yield* RsiService.RsiService;
  yield* TestClock.setTime(Date.parse("2026-12-12T12:00:00.000Z"));
  return yield* rsi.proposeImprovement({
    botThreadId: BOT,
    domain: "behavior",
    title: "Run nightly sweep for finished unmerged worker threads",
    hypothesis:
      "Run a nightly read-only sweep of completed worker threads with no merged PR.\nBasis: Catch unshipped work before the owner notices.",
    targetArtifact: "hypothesis:behavior:abc123456789",
    changeSummary: "Dream hypothesis: sweep completed worker threads nightly.",
    changePayload: {
      source: "dream",
      text: "Run a nightly read-only sweep of completed worker threads with no merged PR.",
    },
  });
});

// Regression for #683
it.effect(
  "#683 production reconcile verifies a holdout-passing candidate on the Bot's model",
  () => {
    const calls: Array<DayReviewGenerationInput> = [];
    return Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      const proposal = yield* proposeSafeDreamHypothesis;

      yield* rsi.reconcile();

      const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
      assert.strictEqual(item?.holdoutPassed, true);
      assert.strictEqual(item?.stage, "verified");
      assert.strictEqual(item?.verifierVerdict, "approved");
      assert.strictEqual(item?.verifierModel, BOT_MODEL.model);
      assert.match(item?.verifierThreadId ?? "", /^rsi-auto-verifier:/u);
      assert.strictEqual(item?.requiresOwnerApproval, true);
      assert.lengthOf(calls, 1);
      assert.deepStrictEqual(calls[0]?.modelSelection, BOT_MODEL);
      assert.include(calls[0]?.prompt ?? "", proposal.id);
    }).pipe(Effect.provide(productionLayer("approve", calls)));
  },
);

// Regression for #683
it.effect("#683 production reconcile records the verifier's rejection and its reason", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    const proposal = yield* proposeSafeDreamHypothesis;

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.strictEqual(item?.stage, "rejected");
    assert.strictEqual(item?.verifierVerdict, "rejected");
    assert.strictEqual(item?.verifierNotes, "Too vague to check.");
    assert.notMatch(item?.decisionReason ?? "", /timed out/u);
    assert.lengthOf(calls, 1);
  }).pipe(Effect.provide(productionLayer("reject", calls)));
});

// Regression for #683
it.effect("#683 production reconcile verifies a candidate evaluated before a restart", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    const proposal = yield* proposeSafeDreamHypothesis;
    yield* rsi.startExperiment({ botThreadId: BOT, improvementId: proposal.id });
    yield* rsi.evaluateImprovement({ botThreadId: BOT, improvementId: proposal.id });

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.strictEqual(item?.stage, "verified");
    assert.lengthOf(calls, 1);
  }).pipe(Effect.provide(productionLayer("approve", calls)));
});

// Regression for #683
it.effect("#683 production reconcile never lets the Bot's model verify an auto-safe policy", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(Date.parse("2026-12-12T12:00:00.000Z"));
    yield* savePolicyCheckpoint(sql, {
      id: "pol-auto-safe-baseline",
      botThreadId: BOT,
      policyKind: "memory",
      policyJson: encodeRsiJson({
        ...DEFAULT_RSI_MEMORY_POLICY,
        minRelevanceScore: 0.02,
        stalenessWindowHours: 72,
      }),
      improvementId: null,
      reason: "Noisy baseline",
      nowIso: "2026-12-01T00:00:00.000Z",
    });
    const proposal = yield* rsi.proposeImprovement({
      botThreadId: BOT,
      domain: "memory",
      title: "Tighten relevance and staleness",
      hypothesis: "Raises holdout precision and reduces injected chars",
      targetArtifact: "policy:memory",
      changeSummary: "minRelevanceScore: 0.02 -> 0.15, stalenessWindowHours: 72 -> 24",
      changePayload: {
        promptBudgetChars: 1_350,
        minRelevanceScore: 0.15,
        stalenessWindowHours: 24,
      },
    });

    yield* rsi.reconcile();
    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.strictEqual(item?.riskTier, "auto_safe");
    assert.strictEqual(item?.holdoutPassed, true);
    assert.strictEqual(item?.stage, "evaluated");
    assert.strictEqual(item?.verifierVerdict, "pending");
    assert.lengthOf(calls, 0);
  }).pipe(Effect.provide(productionLayer("approve", calls)));
});

// Regression for #683
it.effect("#683 production reconcile never sends a candidate to a Claude model", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    const proposal = yield* proposeSafeDreamHypothesis;

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.lengthOf(calls, 0);
    assert.strictEqual(item?.stage, "evaluated");
    assert.strictEqual(item?.verifierVerdict, "pending");
    assert.notStrictEqual(item?.stage, "adopted");
    assert.isNull(item?.rollbackSnapshotJson);
    assert.include(item?.decisionReason ?? "", "No non-Claude model");
  }).pipe(Effect.provide(productionLayer("approve", calls, CLAUDE_MODEL)));
});

// Regression for #683
it.effect("#683 production reconcile ignores a dream model the Bot no longer follows", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    yield* saveDream({ ownModel: false, model: BOT_MODEL });
    const proposal = yield* proposeSafeDreamHypothesis;

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.lengthOf(calls, 0);
    assert.strictEqual(item?.stage, "evaluated");
    assert.strictEqual(item?.verifierVerdict, "pending");
    assert.notStrictEqual(item?.stage, "adopted");
    assert.isNull(item?.rollbackSnapshotJson);
    assert.include(item?.decisionReason ?? "", "No non-Claude model");
  }).pipe(Effect.provide(productionLayer("approve", calls, CLAUDE_MODEL)));
});

// Regression for #683
it.effect("#683 production reconcile skips a disabled dream fallback for the dream's model", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    yield* saveDream({ ownModel: true, model: BOT_MODEL, fallback: DISABLED_MODEL });
    const proposal = yield* proposeSafeDreamHypothesis;

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.strictEqual(item?.stage, "verified");
    assert.lengthOf(calls, 1);
    assert.deepStrictEqual(calls[0]?.modelSelection, BOT_MODEL);
  }).pipe(Effect.provide(productionLayer("approve", calls, CLAUDE_MODEL)));
});

// Regression for #683
it.effect("#683 an automatic verdict yields to a reviewer bound during the call", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    const sql = yield* SqlClient.SqlClient;
    const proposal = yield* proposeSafeDreamHypothesis;
    duringCall = sql`
      UPDATE nuko_rsi_improvements SET verifier_run_id = 'run-reviewer' WHERE id = ${proposal.id}
    `.pipe(Effect.asVoid, Effect.orDie);

    yield* rsi.reconcile().pipe(Effect.ensuring(Effect.sync(() => (duringCall = Effect.void))));

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.lengthOf(calls, 1);
    assert.strictEqual(item?.stage, "evaluated");
    assert.strictEqual(item?.verifierVerdict, "pending");
  }).pipe(Effect.provide(productionLayer("approve", calls)));
});

const evaluateBeforeRestart = Effect.gen(function* () {
  const rsi = yield* RsiService.RsiService;
  const proposal = yield* proposeSafeDreamHypothesis;
  yield* rsi.startExperiment({ botThreadId: BOT, improvementId: proposal.id });
  yield* rsi.evaluateImprovement({ botThreadId: BOT, improvementId: proposal.id });
  return proposal;
});

// Regression for #683
it.effect("#683 recovery makes no verifier call while RSI autonomy is paused", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    const proposal = yield* evaluateBeforeRestart;
    yield* rsi.updateBudget(BOT, { autonomousEnabled: false });

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.lengthOf(calls, 0);
    assert.strictEqual(item?.stage, "evaluated");
    assert.strictEqual(item?.verifierVerdict, "pending");
  }).pipe(Effect.provide(productionLayer("approve", calls)));
});

// Regression for #683
it.effect("#683 recovery makes no verifier call once the daily experiment budget is spent", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    const sql = yield* SqlClient.SqlClient;
    const proposal = yield* evaluateBeforeRestart;
    const budget = yield* rsi.updateBudget(BOT, { dailyTokenBudget: 10_000 });
    yield* recordVerifierTelemetryOutcome(sql, {
      botThreadId: BOT,
      improvementId: "imp-earlier",
      outcome: "completed",
      durationMs: 1_000,
      inputTokens: budget.dailyTokenBudget + 1,
      outputTokens: 0,
      usdCost: 0,
    });

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.lengthOf(calls, 0);
    assert.strictEqual(item?.stage, "evaluated");
    assert.strictEqual(item?.verifierVerdict, "pending");
  }).pipe(Effect.provide(productionLayer("approve", calls)));
});

// Regression for #683
it.effect("#683 the verifier reads the exact policy change and the policy it replaces", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(Date.parse("2026-12-12T12:00:00.000Z"));
    yield* savePolicyCheckpoint(sql, {
      id: "pol-behavior-baseline",
      botThreadId: BOT,
      policyKind: "behavior",
      policyJson: encodeRsiJson({ ...DEFAULT_RSI_BEHAVIOR_POLICY, maxTotalStrategyChars: 1_777 }),
      improvementId: null,
      reason: "Current rules",
      nowIso: "2026-12-01T00:00:00.000Z",
    });
    const rule = "Read stderr and isolate the failing test before retrying.";
    const proposal = yield* rsi.proposeImprovement({
      botThreadId: BOT,
      domain: "behavior",
      title: "Add a recovery rule",
      hypothesis: "Failing runs recover faster when the cause is isolated first",
      targetArtifact: "policy:behavior",
      changeSummary: "Add one recovery rule",
      changePayload: {
        deltaOps: [
          {
            op: "add",
            id: "strat-stderr",
            area: "recovery",
            rule,
            evidenceCount: 3,
            verified: true,
          },
        ],
      },
    });

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.strictEqual(item?.stage, "verified");
    assert.lengthOf(calls, 1);
    const prompt = calls[0]?.prompt ?? "";
    assert.include(prompt, rule);
    assert.include(prompt, '"maxTotalStrategyChars":1777');
  }).pipe(Effect.provide(productionLayer("approve", calls)));
});

// Regression for #683
it.effect("#683 a verifier answer with no verdict still counts its tokens as spend", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    const sql = yield* SqlClient.SqlClient;
    const proposal = yield* proposeSafeDreamHypothesis;

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.lengthOf(calls, 1);
    assert.include(item?.decisionReason ?? "", "no single approve or reject verdict");
    const spend = yield* readRsiExperimentTelemetry24h(sql, BOT);
    assert.strictEqual(spend.todayTokens, 940);
  }).pipe(Effect.provide(productionLayer("unsure", calls)));
});

// Regression for #683
it.effect("#683 recovery leaves a software change for a reviewer who can read its diff", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    yield* TestClock.setTime(Date.parse("2026-12-12T12:00:00.000Z"));
    const proposal = yield* rsi.proposeImprovement({
      botThreadId: BOT,
      domain: "software",
      title: "Retry flaky fetch once",
      hypothesis: "One retry removes most transient fetch failures",
      targetArtifact: "apps/web/src/lib/fetchJson.ts",
      changeSummary: "Retry a failed fetch once",
    });
    yield* rsi.startExperiment({ botThreadId: BOT, improvementId: proposal.id });
    yield* rsi.evaluateImprovement({
      botThreadId: BOT,
      improvementId: proposal.id,
      failingTestBeforeFix: true,
      passingTestAfterFix: true,
      externalBaselineScore: 0.8,
      externalCandidateScore: 0.9,
    });

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.strictEqual(item?.riskTier, "guarded");
    assert.strictEqual(item?.holdoutPassed, true);
    assert.lengthOf(calls, 0);
    assert.strictEqual(item?.verifierVerdict, "pending");
  }).pipe(Effect.provide(productionLayer("approve", calls)));
});

// Regression for #683
it.effect("#683 a Bot whose model cannot run without tools verifies on its dream's model", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    yield* saveDream({ ownModel: true, model: BOT_MODEL });
    const proposal = yield* proposeSafeDreamHypothesis;

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.strictEqual(item?.stage, "verified");
    assert.lengthOf(calls, 1);
    assert.deepStrictEqual(calls[0]?.modelSelection, BOT_MODEL);
  }).pipe(Effect.provide(productionLayer("approve", calls, CODEX_MODEL)));
});

// Regression for #683
it.effect("#683 a verifier call that reports no usage blocks further spend as unpriced", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    const sql = yield* SqlClient.SqlClient;
    reportsUsage = false;
    const proposal = yield* proposeSafeDreamHypothesis;

    yield* rsi.reconcile().pipe(Effect.ensuring(Effect.sync(() => (reportsUsage = true))));

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.strictEqual(item?.stage, "verified");
    const spend = yield* readRsiExperimentTelemetry24h(sql, BOT);
    assert.strictEqual(spend.todayUnpricedTurns, 1);
  }).pipe(Effect.provide(productionLayer("approve", calls)));
});
