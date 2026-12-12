/**
 * Protected regression tests: a candidate whose holdout passes is verified by production RSI
 * itself, instead of waiting for a verifier nobody starts and being rejected as timed out.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_RSI_MEMORY_POLICY,
  type ModelSelection,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { DayReviewGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { TextGeneration } from "../../../textGeneration/TextGeneration.ts";
import * as RsiService from "../../rsi/RsiService.ts";
import { encodeRsiJson, savePolicyCheckpoint } from "../../rsi/store.ts";

const BOT = ThreadId.make("bot-rsi-auto-verifier");
const BOT_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("opencode"),
  model: "px/verifier-model",
};

const CLAUDE_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude_sec"),
  model: "claude-model",
};

const productionLayer = (
  verdict: "approve" | "reject",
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
              ? ({ id: BOT, deletedAt: null, modelSelection: botModel } as never)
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
          input.onUsage?.({ inputTokens: 900, outputTokens: 40, costUsd: 0 });
          return Effect.succeed({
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
          });
        },
      } as never),
    ),
    Layer.provide(
      Layer.succeed(ProviderRegistry, {
        getProviders: Effect.succeed([
          { instanceId: "opencode", driver: "opencode" },
          { instanceId: "claude_sec", driver: "claudeAgent" },
        ] as never),
      } as never),
    ),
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
      "Run a nightly read-only sweep of completed worker threads with no merged PR.\nBasis: Catch unshipped work before Julio notices.",
    targetArtifact: "hypothesis:behavior:abc123456789",
    changeSummary: "Dream hypothesis: sweep completed worker threads nightly.",
    changePayload: {
      source: "dream",
      text: "Run a nightly read-only sweep of completed worker threads with no merged PR.",
    },
  });
});

// Regression for #683: https://github.com/nuko-nova-dynamics/nuko/pull/683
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
      // Verified is not adopted: a guarded candidate still waits for the owner.
      assert.strictEqual(item?.requiresOwnerApproval, true);
      assert.lengthOf(calls, 1);
      assert.deepStrictEqual(calls[0]?.modelSelection, BOT_MODEL);
      assert.include(calls[0]?.prompt ?? "", proposal.id);
    }).pipe(Effect.provide(productionLayer("approve", calls)));
  },
);

// Regression for #683: https://github.com/nuko-nova-dynamics/nuko/pull/683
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

// Regression for #683: https://github.com/nuko-nova-dynamics/nuko/pull/683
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

// Regression for #683: https://github.com/nuko-nova-dynamics/nuko/pull/683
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

// Regression for #683: https://github.com/nuko-nova-dynamics/nuko/pull/683
it.effect("#683 production reconcile never sends a candidate to a Claude model", () => {
  const calls: Array<DayReviewGenerationInput> = [];
  return Effect.gen(function* () {
    const rsi = yield* RsiService.RsiService;
    const proposal = yield* proposeSafeDreamHypothesis;

    yield* rsi.reconcile();

    const item = (yield* rsi.getBotSnapshot(BOT)).improvements.find((i) => i.id === proposal.id);
    assert.lengthOf(calls, 0);
    assert.strictEqual(item?.stage, "rejected");
    assert.include(item?.decisionReason ?? "", "No non-Claude model");
  }).pipe(Effect.provide(productionLayer("approve", calls, CLAUDE_MODEL)));
});
