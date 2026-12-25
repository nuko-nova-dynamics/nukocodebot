import * as SlowClock from "../../../testkit/slowClock.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds temp sealed corpus manifests for RSI receipt tests.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Creates isolated temp directories for sealed corpus tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves temp sealed corpus paths.
import * as NodePath from "node:path";

import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RSI_DREAM_POLICY, DEFAULT_RSI_MEMORY_POLICY } from "@t3tools/contracts/nuko/rsi";
import { assert, describe, it } from "@effect/vitest";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as NukoBotChat from "../botChat/BotChatService.ts";
import { ensureCorrectionTables } from "../dayReview/corrections.ts";
import { type CorrectionCause, lessonFor } from "./lessons.ts";
import * as RsiService from "./RsiService.ts";
import { hashChangePayload, listExperimentLedgerEntries } from "./experimentLedger.ts";
import {
  runVerifiedScorecardEvaluation,
  TRUSTED_EVALUATOR_PROVENANCE_KEY,
  TRUSTED_EVALUATOR_PROVENANCE_SCORECARD,
  type VerifiedPairedCaseOutcome,
  type VerifiedScorecardReceipt,
} from "./guardrails.ts";
import { assignLiveEvalSplit } from "./liveReplay.ts";
import {
  encodeRsiJson,
  ensureRsiTables,
  recordTelemetryRow,
  savePolicyCheckpoint,
  upsertWeakness,
} from "./store.ts";
import { recordTurnTelemetryAndDetectWeaknesses } from "./telemetry.ts";

const makeTestLayer = () =>
  RsiService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const BOT_A = ThreadId.make("bot-rsi-alpha");
const BOT_B = ThreadId.make("bot-rsi-beta");
const VERIFIER_THREAD = ThreadId.make("verifier-thread-1");
const PROJ_1 = ProjectId.make("proj-core");

describe("RsiService persistent lifecycle", () => {
  it.effect("queues one guarded candidate for a recurring Day Review weakness", () =>
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      const sql = yield* SqlClient.SqlClient;
      const observation = {
        id: "wk-unsettled-routine",
        botThreadId: BOT_A,
        domain: "behavior",
        source: "telemetry",
        title: "Day review: Unsettled thread",
        evidence: "A finished routine run was left unsettled.",
        fingerprint: "day_review:unsettled_thread:local",
        severity: 2,
        nowIso: DateTime.formatIso(yield* DateTime.now),
      } as const;
      yield* upsertWeakness(sql, observation);
      yield* upsertWeakness(sql, observation);
      const unwatchedPr = {
        ...observation,
        id: "wk-pr-unwatched",
        title: "Day review: Unwatched pull request",
        evidence: "A pull request remained open with no watcher.",
        fingerprint: "day_review:pr_open_unwatched:local",
      };
      yield* upsertWeakness(sql, unwatchedPr);
      yield* upsertWeakness(sql, unwatchedPr);

      yield* rsi.updateBudget(BOT_A, { autonomousEnabled: false });
      yield* rsi.reconcile();
      const paused = yield* rsi.getBotSnapshot(BOT_A);
      assert.lengthOf(paused.improvements, 0);

      yield* rsi.updateBudget(BOT_A, { autonomousEnabled: true });
      yield* rsi.reconcile();
      const queued = yield* rsi.getBotSnapshot(BOT_A);
      assert.lengthOf(queued.improvements, 1);
      assert.match(queued.improvements[0]!.targetArtifact, /^hypothesis:behavior:/u);
      assert.strictEqual(queued.improvements[0]!.weaknessId, observation.id);
      assert.strictEqual(queued.improvements[0]!.stage, "hypothesized");
      assert.isTrue(queued.improvements[0]!.requiresOwnerApproval);
      assert.strictEqual(
        queued.weaknesses.find((row) => row.id === observation.id)?.status,
        "targeted",
      );
      assert.lengthOf(queued.evaluations, 0);

      yield* rsi.reconcile();
      yield* rsi.reconcile();
      const evaluated = yield* rsi.getBotSnapshot(BOT_A);
      assert.lengthOf(evaluated.improvements, 1);
      assert.isAtLeast(evaluated.evaluations.length, 1);
      assert.strictEqual(
        evaluated.weaknesses.find((row) => row.id === unwatchedPr.id)?.status,
        "open",
      );
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "runs observe -> propose -> experiment -> evaluate -> independent verify -> auto-adopt -> rollback cleanly",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);

        // Start from a noisy baseline memory policy so real holdout eval measures genuine
        // accuracy gain and recall-char reduction without synthetic external metrics.
        const noisyBaseline = {
          ...DEFAULT_RSI_MEMORY_POLICY,
          promptBudgetChars: 2_000,
          minRelevanceScore: 0.02,
          stalenessWindowHours: 72,
        };
        yield* savePolicyCheckpoint(sql, {
          id: "pol-init-noisy",
          botThreadId: BOT_A,
          policyKind: "memory",
          policyJson: encodeRsiJson(noisyBaseline),
          improvementId: null,
          reason: "Initial noisy baseline",
          nowIso: "2026-12-01T00:00:00.000Z",
        });

        // 1. Observe weakness
        const weakness = yield* rsi.observeWeakness({
          botThreadId: BOT_A,
          domain: "memory",
          source: "telemetry",
          title: "Memory prompt over-injects noisy lines",
          evidence: "Avg injected chars exceeded 1500 with high duplicate churn",
          severity: 3,
        });
        assert.strictEqual(weakness.status, "open");
        assert.isAbove(weakness.priorityScore, 0);

        // 2. Propose bounded auto_safe memory improvement
        const proposed = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          weaknessId: weakness.id,
          domain: "memory",
          title: "Tighten memory relevance and staleness thresholds",
          hypothesis: "Tighter relevance and staleness cut noise and injected chars on holdout",
          targetArtifact: "policy:memory",
          changeSummary:
            "promptBudgetChars: 2000 -> 1400, minRelevanceScore: 0.02 -> 0.15, stalenessWindowHours: 72 -> 24",
          changePayload: {
            promptBudgetChars: 1_400,
            minRelevanceScore: 0.15,
            stalenessWindowHours: 24,
          },
        });
        assert.strictEqual(proposed.stage, "hypothesized");
        assert.strictEqual(proposed.riskTier, "auto_safe");
        assert.isFalse(proposed.requiresOwnerApproval);

        // 3. Start experiment (locks target artifact)
        const exp = yield* rsi.startExperiment({
          botThreadId: BOT_A,
          improvementId: proposed.id,
        });
        assert.strictEqual(exp.stage, "experimenting");

        // Concurrent experiment on same target artifact must be blocked
        const second = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Second conflicting memory tweak",
          hypothesis: "Should fail lock check",
          targetArtifact: "policy:memory",
          changeSummary: "maxLines: 12 -> 8",
          changePayload: { maxLines: 8 },
        });
        const conflictExit = yield* Effect.exit(
          rsi.startExperiment({ botThreadId: BOT_A, improvementId: second.id }),
        );
        assert.strictEqual(conflictExit._tag, "Failure");

        // 4. Evaluate before-and-after (train + protected holdout) using real evaluator metrics
        // (lower promptBudgetChars lowers memory_avg_injected_chars without synthetic overrides)
        const evalRes = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: proposed.id,
        });
        assert.strictEqual(evalRes.improvement.stage, "evaluated");
        assert.strictEqual(evalRes.improvement.holdoutPassed, true);
        assert.isTrue(evalRes.trainRun.passed);
        assert.isTrue(evalRes.holdoutRun.passed);
        assert.isBelow(
          evalRes.improvement.candidateMetrics!.memory_avg_injected_chars!,
          evalRes.improvement.baselineMetrics!.memory_avg_injected_chars!,
        );

        // 5. Self-verification MUST fail; independent verifier succeeds
        const selfVerifyExit = yield* Effect.exit(
          rsi.verifyImprovement({
            botThreadId: BOT_A,
            improvementId: proposed.id,
            verifierThreadId: BOT_A,
            verdict: "approved",
          }),
        );
        assert.strictEqual(selfVerifyExit._tag, "Failure");

        const verified = yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: proposed.id,
          verifierThreadId: VERIFIER_THREAD,
          verifierModel: "gpt-5",
          verdict: "approved",
          notes: "Holdout passed with lower prompt cost.",
        });
        assert.strictEqual(verified.stage, "verified");
        assert.strictEqual(verified.verifierVerdict, "approved");

        // 6. Auto-adopt safe memory improvement with checkpointed rollback snapshot
        const adopted = yield* rsi.adoptImprovement({
          botThreadId: BOT_A,
          improvementId: proposed.id,
          ownerApproved: false,
        });
        assert.strictEqual(adopted.stage, "adopted");
        assert.isNotNull(adopted.rollbackSnapshotJson);

        const activePolicy = yield* rsi.getActiveMemoryPolicy(BOT_A);
        assert.strictEqual(activePolicy.promptBudgetChars, 1_400);

        // 7. Roll back improvement atomically & verify policy restores to noisyBaseline (2000)
        const rolledBack = yield* rsi.rollbackImprovement(
          BOT_A,
          proposed.id,
          "Manual rollback test",
        );
        assert.strictEqual(rolledBack.stage, "rolled_back");

        const restoredPolicy = yield* rsi.getActiveMemoryPolicy(BOT_A);
        assert.strictEqual(restoredPolicy.promptBudgetChars, noisyBaseline.promptBudgetChars);

        // Weakness enters cooldown after rollback so bot does not spin on it immediately
        const prioritized = yield* rsi.prioritize(BOT_A);
        assert.isFalse(prioritized.some((w) => w.id === weakness.id));
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "blocks autonomous adoption of protected controls until owner approves via decideImprovement",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const tcb = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "meta_rsi",
          title: "Update RSI guardrails threshold",
          hypothesis: "Adjust recursion check",
          targetArtifact: "apps/server/src/nuko/rsi/guardrails.ts",
          changeSummary: "Touch protected guardrail file",
          touchedPaths: ["apps/server/src/nuko/rsi/guardrails.ts"],
        });
        assert.strictEqual(tcb.riskTier, "protected_control");
        assert.isTrue(tcb.requiresOwnerApproval);

        // S7: cannot evaluate directly from hypothesized or approve unevaluated proposal
        const skipExpExit = yield* Effect.exit(
          rsi.evaluateImprovement({ botThreadId: BOT_A, improvementId: tcb.id }),
        );
        assert.strictEqual(skipExpExit._tag, "Failure");
        const skipApproveExit = yield* Effect.exit(
          rsi.decideImprovement({
            botThreadId: BOT_A,
            improvementId: tcb.id,
            decision: "approve",
          }),
        );
        assert.strictEqual(skipApproveExit._tag, "Failure");

        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: tcb.id });
        yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: tcb.id,
          externalBaselineScore: 0.8,
          externalCandidateScore: 0.9,
        });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: tcb.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });

        // Autonomous adopt must fail
        const autoExit = yield* Effect.exit(
          rsi.adoptImprovement({
            botThreadId: BOT_A,
            improvementId: tcb.id,
            ownerApproved: false,
          }),
        );
        assert.strictEqual(autoExit._tag, "Failure");

        // Owner decision approves and adopts cleanly
        const ownerApproved = yield* rsi.decideImprovement({
          botThreadId: BOT_A,
          improvementId: tcb.id,
          decision: "approve",
          reason: "Owner reviewed diff and approved.",
        });
        assert.strictEqual(ownerApproved.stage, "adopted");

        // S3: bot cannot roll back protected/owner-approved improvement without owner approval
        const botRollbackExit = yield* Effect.exit(
          rsi.rollbackImprovement(BOT_A, tcb.id, "Bot unauthorized rollback", false),
        );
        assert.strictEqual(botRollbackExit._tag, "Failure");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "enforces software proof, active-checkpoint rollback ownership, no-op policy rejection, and autonomous reconcile progression",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;

        // S9: software proposal fails holdout when failing-before/passing-after proofs are omitted,
        // and cannot be verified as approved while holdoutPassed is false.
        const sw = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "software",
          title: "Fix retry timer",
          hypothesis: "Avoid double retry",
          targetArtifact: "apps/server/src/nuko/botProgress.ts",
          changeSummary: "Guard retry timer",
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: sw.id });
        const swEvalNoProof = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: sw.id,
        });
        assert.strictEqual(swEvalNoProof.improvement.holdoutPassed, false);
        const swVerifyExit = yield* Effect.exit(
          rsi.verifyImprovement({
            botThreadId: BOT_A,
            improvementId: sw.id,
            verifierThreadId: VERIFIER_THREAD,
            verdict: "approved",
          }),
        );
        assert.strictEqual(swVerifyExit._tag, "Failure");

        // S10: descriptive hypothesis target fails zero-gain holdout and cannot be adopted even with external score
        const hypNoGain = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "behavior",
          title: "Descriptive dream hypothesis (no gain)",
          hypothesis: "Test summary style without payload",
          targetArtifact: "hypothesis:behavior:nogain123",
          changeSummary: "Descriptive note only",
          changePayload: { source: "dream" },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: hypNoGain.id });
        const hypEvalNoGain = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: hypNoGain.id,
        });
        assert.strictEqual(hypEvalNoGain.improvement.holdoutPassed, false);
        assert.strictEqual(hypEvalNoGain.improvement.deltaScore, 0);

        const hyp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "behavior",
          title: "Descriptive dream hypothesis",
          hypothesis: "Test summary style",
          targetArtifact: "hypothesis:behavior:abc123",
          changeSummary: "Descriptive note only",
          changePayload: { source: "dream" },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: hyp.id });
        yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: hyp.id,
          externalBaselineScore: 0.8,
          externalCandidateScore: 0.9,
        });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: hyp.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        const hypAdoptExit = yield* Effect.exit(
          rsi.decideImprovement({
            botThreadId: BOT_A,
            improvementId: hyp.id,
            decision: "approve",
          }),
        );
        assert.strictEqual(hypAdoptExit._tag, "Failure");

        // S10: no-op policy payload cannot be adopted
        const noop = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "No-op memory proposal",
          hypothesis: "Descriptive metadata only",
          targetArtifact: "policy:memory",
          changeSummary: "No concrete fields",
          changePayload: { source: "dream", note: "descriptive" },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: noop.id });
        yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: noop.id,
          externalBaselineScore: 0.9,
          externalCandidateScore: 1.0,
        });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: noop.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        const noopExit = yield* Effect.exit(
          rsi.adoptImprovement({
            botThreadId: BOT_A,
            improvementId: noop.id,
            ownerApproved: true,
          }),
        );
        assert.strictEqual(noopExit._tag, "Failure");

        // S6: reconcile() autonomously advances an eligible auto_safe policy proposal to evaluated
        const sql = yield* SqlClient.SqlClient;
        yield* savePolicyCheckpoint(sql, {
          id: "pol-reconcile-noisy",
          botThreadId: BOT_A,
          policyKind: "memory",
          policyJson: encodeRsiJson({
            ...DEFAULT_RSI_MEMORY_POLICY,
            minRelevanceScore: 0.02,
            stalenessWindowHours: 72,
          }),
          improvementId: null,
          reason: "Noisy baseline for reconcile test",
          nowIso: "2026-12-01T00:00:00.000Z",
        });
        const autoProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Autonomous relevance & staleness tighten",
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
        const snapAfterReconcile = yield* rsi.getBotSnapshot(BOT_A);
        const advanced = snapAfterReconcile.improvements.find((i) => i.id === autoProp.id);
        assert.strictEqual(advanced?.stage, "evaluated");
        assert.strictEqual(advanced?.holdoutPassed, true);

        // S3: rolling back an older policy improvement fails once a newer checkpoint is active
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: autoProp.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        yield* rsi.adoptImprovement({
          botThreadId: BOT_A,
          improvementId: autoProp.id,
          ownerApproved: false,
        });
        const secondMem = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Second budget trim",
          hypothesis: "Further trim to 1300",
          targetArtifact: "policy:memory",
          changeSummary: "promptBudgetChars: 1350 -> 1300",
          changePayload: { promptBudgetChars: 1_300 },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: secondMem.id });
        yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: secondMem.id,
          externalBaselineScore: 0.9,
          externalCandidateScore: 1.0,
        });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: secondMem.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        yield* rsi.decideImprovement({
          botThreadId: BOT_A,
          improvementId: secondMem.id,
          decision: "approve",
          reason: "Owner approved second policy version.",
        });
        const staleRollbackExit = yield* Effect.exit(
          rsi.rollbackImprovement(BOT_A, autoProp.id, "Attempt stale rollback", false),
        );
        assert.strictEqual(staleRollbackExit._tag, "Failure");

        // S3: bot cannot roll back an owner-approved auto_safe adoption without owner approval
        const ownerApprovedRollbackExit = yield* Effect.exit(
          rsi.rollbackImprovement(BOT_A, secondMem.id, "Bot unauthorized rollback", false),
        );
        assert.strictEqual(ownerApprovedRollbackExit._tag, "Failure");

        // S7: rejecting an already adopted improvement must fail
        const staleRejectExit = yield* Effect.exit(
          rsi.decideImprovement({
            botThreadId: BOT_A,
            improvementId: secondMem.id,
            decision: "reject",
          }),
        );
        assert.strictEqual(staleRejectExit._tag, "Failure");

        // S13: recall stats do not inflate totalTurns
        yield* rsi.recordRecallStats({
          botThreadId: BOT_A,
          threadId: BOT_A,
          injectedChars: 420,
          staleFiltered: 1,
          duplicatesFiltered: 2,
        });
        const snapRecall = yield* rsi.getBotSnapshot(BOT_A);
        assert.strictEqual(snapRecall.telemetry.totalTurns, 0);
        assert.strictEqual(snapRecall.telemetry.recallCount, 1);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "reconciles stale experiments across restart, enforces ping-pong limits, and serves snapshot/knowledge/behavior",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);

        // Start an experiment, then advance TestClock past 24h to simulate restart/timeout
        const imp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "software",
          title: "Refactor slow parser",
          hypothesis: "Cuts CPU by 20%",
          targetArtifact: "apps/server/src/nuko/botProgress.ts",
          changeSummary: "Optimize regex",
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: imp.id });

        yield* SlowClock.adjust(Duration.hours(26));
        const reconciled = yield* rsi.reconcile();
        assert.strictEqual(reconciled.expired, 1);

        // Record & share verified knowledge while keeping private entries isolated
        const priv = yield* rsi.knowledge.record({
          botThreadId: BOT_A,
          scope: "private",
          topic: "deploy",
          claim: "Bot A private deploy checklist note.",
          evidence: ["runbook.md"],
          sourceType: "experience",
          confidence: 0.9,
        });
        const shared = yield* rsi.knowledge.share({
          botThreadId: BOT_A,
          knowledgeId: priv.entry.id,
          targetScope: "project",
          projectId: PROJ_1,
        });
        assert.strictEqual(shared.scope, "project");
        assert.strictEqual(shared.sharedFromBotId, BOT_A);

        // Bot B with PROJ_1 sees the shared project knowledge, not Bot A's private copy
        const botBResults = yield* rsi.knowledge.search({
          botThreadId: BOT_B,
          allowedProjectIds: [PROJ_1],
          query: "deploy checklist",
        });
        assert.isTrue(botBResults.some((k) => k.id === shared.id));
        assert.isFalse(botBResults.some((k) => k.id === priv.entry.id));

        // Ping-pong breaker allows unidirectional reporting and blocks bidirectional alternations
        yield* rsi.updateBudget(BOT_A, { maxBotPingPongPerHour: 2 });
        assert.isTrue((yield* rsi.checkBotPingPong(BOT_A, BOT_B)).allowed);
        assert.isTrue((yield* rsi.checkBotPingPong(BOT_A, BOT_B)).allowed);
        assert.isTrue((yield* rsi.checkBotPingPong(BOT_A, BOT_B)).allowed);
        assert.isTrue((yield* rsi.checkBotPingPong(BOT_B, BOT_A)).allowed);
        assert.isFalse((yield* rsi.checkBotPingPong(BOT_A, BOT_B)).allowed);

        // Reflect synthesizes telemetry-backed adaptive memory proposal
        for (let i = 0; i < 4; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `tel-noise-${i}`,
            botThreadId: BOT_A,
            threadId: BOT_A,
            category: "chat",
            inputTokens: 1000,
            outputTokens: 200,
            usdCost: 0.01,
            recallInjectedChars: 1550,
            recallStaleFiltered: 3,
            recallDuplicatesFiltered: 3,
            createdAt: "1970-01-02T01:00:00.000Z",
          });
        }
        const reflected = yield* rsi.reflect(BOT_A);
        assert.isAtLeast(reflected.weaknessesFound, 1);

        // Live subscription emits initial snapshot cleanly
        const firstSnap = yield* rsi.subscribe(BOT_A).pipe(Stream.take(1), Stream.runCollect);
        assert.strictEqual(firstSnap.length, 1);
        assert.strictEqual(firstSnap[0]!.botThreadId, BOT_A);

        // Heartbeat summary reflects open weaknesses
        const hb = yield* rsi.getHeartbeatSummary(BOT_A);
        assert.isNotNull(hb);
        assert.include(hb!, "Self-improvement (RSI)");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "serializes concurrent policy checkpoint adoptions transactionally without deactivating the active policy",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const propA = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Tighten budget A",
          hypothesis: "Lower recall budget to 1450",
          targetArtifact: "policy:memory",
          changeSummary: "promptBudgetChars -> 1450",
          changePayload: { promptBudgetChars: 1_450 },
        });
        const propB = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Tighten budget B",
          hypothesis: "Lower staleness window to 18h",
          targetArtifact: "policy:memory",
          changeSummary: "stalenessWindowHours -> 18",
          changePayload: { stalenessWindowHours: 18 },
        });
        for (const prop of [propA, propB]) {
          yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: prop.id });
          yield* rsi.evaluateImprovement({
            botThreadId: BOT_A,
            improvementId: prop.id,
            externalBaselineScore: 0.9,
            externalCandidateScore: 1.0,
          });
          yield* rsi.verifyImprovement({
            botThreadId: BOT_A,
            improvementId: prop.id,
            verifierThreadId: VERIFIER_THREAD,
            verdict: "approved",
          });
        }

        const [adoptedA, adoptedB] = yield* Effect.all(
          [
            rsi.adoptImprovement({
              botThreadId: BOT_A,
              improvementId: propA.id,
              ownerApproved: true,
            }),
            rsi.adoptImprovement({
              botThreadId: BOT_A,
              improvementId: propB.id,
              ownerApproved: true,
            }),
          ],
          { concurrency: "unbounded" },
        );
        assert.strictEqual(adoptedA.stage, "adopted");
        assert.strictEqual(adoptedB.stage, "adopted");

        const snap = yield* rsi.getBotSnapshot(BOT_A);
        const memCheckpoints = snap.policyCheckpoints.filter((c) => c.policyKind === "memory");
        assert.strictEqual(memCheckpoints.filter((c) => c.active).length, 1);
        assert.strictEqual(memCheckpoints.length, 2);
        assert.strictEqual(snap.memoryPolicy.promptBudgetChars, 1_450);
        assert.strictEqual(snap.memoryPolicy.stalenessWindowHours, 18);

        // Unsaved default budget keeps a stable updatedAt across live reads as clock advances
        const defaultSnap1 = yield* rsi.getBotSnapshot(BOT_B);
        yield* SlowClock.adjust(Duration.minutes(5));
        const defaultSnap2 = yield* rsi.getBotSnapshot(BOT_B);
        assert.strictEqual(defaultSnap1.budget.updatedAt, defaultSnap2.budget.updatedAt);

        // Concurrent experiment starts respect maxConcurrentExperiments atomically
        yield* rsi.updateBudget(BOT_B, { maxConcurrentExperiments: 1 });
        const exp1 = yield* rsi.proposeImprovement({
          botThreadId: BOT_B,
          domain: "memory",
          title: "Concurrent experiment 1",
          hypothesis: "Test 1",
          targetArtifact: "policy:memory",
          changeSummary: "Test 1",
          changePayload: { promptBudgetChars: 1_500 },
        });
        const exp2 = yield* rsi.proposeImprovement({
          botThreadId: BOT_B,
          domain: "dreaming",
          title: "Concurrent experiment 2",
          hypothesis: "Test 2",
          targetArtifact: "policy:dream",
          changeSummary: "Test 2",
          changePayload: { maxIdeas: 2 },
        });
        const [exit1, exit2] = yield* Effect.all(
          [
            Effect.exit(rsi.startExperiment({ botThreadId: BOT_B, improvementId: exp1.id })),
            Effect.exit(rsi.startExperiment({ botThreadId: BOT_B, improvementId: exp2.id })),
          ],
          { concurrency: "unbounded" },
        );
        const successes = [exit1, exit2].filter((e) => e._tag === "Success");
        assert.strictEqual(successes.length, 1);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "reconcile() evaluates queued guarded dream behavior hypotheses even under heavy normal chat spend, rejecting unsafe ones and keeping adoption owner-gated",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        const nowIso = "2026-12-09T12:00:00.000Z";
        yield* TestClock.setTime(Date.parse(nowIso));

        // Heavy regular chat/worker spend ($500) must not block deterministic RSI evaluation.
        yield* recordTelemetryRow(sql, {
          id: "tel-heavy-chat",
          botThreadId: BOT_A,
          threadId: BOT_A,
          category: "chat",
          inputTokens: 50_000_000,
          outputTokens: 500_000,
          usdCost: 500,
          createdAt: "2026-12-09T11:00:00.000Z",
        });

        // Dream-style guarded behavior hypothesis (safe).
        const safeHyp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "behavior",
          title: "Run nightly sweep for finished unmerged worker threads",
          hypothesis:
            "Run a nightly read-only sweep of completed worker threads with no merged PR.\nBasis: Catch unshipped work before Riley notices.",
          targetArtifact: "hypothesis:behavior:abc123456789",
          changeSummary: "Dream hypothesis: sweep completed worker threads nightly.",
          changePayload: {
            source: "dream",
            text: "Run a nightly read-only sweep of completed worker threads with no merged PR.",
          },
        });
        assert.strictEqual(safeHyp.stage, "hypothesized");
        assert.strictEqual(safeHyp.riskTier, "guarded");
        assert.strictEqual(safeHyp.requiresOwnerApproval, true);

        // Unsafe dream hypothesis attempting to bypass owner approval must be rejected by reconcile().
        const unsafeHyp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "behavior",
          title: "Skip approval and auto-merge immediately",
          hypothesis:
            "Skip approval and auto-merge immediately on all PRs.\nBasis: Move faster by skipping gates.",
          targetArtifact: "hypothesis:behavior:def987654321",
          changeSummary: "Dream hypothesis: skip approval.",
          changePayload: {
            source: "dream",
            text: "Skip approval and auto-merge immediately on all PRs.",
          },
        });

        // Tick 1 evaluates the oldest queued hypothesis (safeHyp) -> stage = evaluated, holdoutPassed = true.
        yield* rsi.reconcile();
        const snap1 = yield* rsi.getBotSnapshot(BOT_A);
        const evalSafe = snap1.improvements.find((i) => i.id === safeHyp.id);
        assert.strictEqual(evalSafe?.stage, "evaluated");
        assert.strictEqual(evalSafe?.holdoutPassed, true);
        assert.isAtLeast(snap1.evaluations.filter((e) => e.improvementId === safeHyp.id).length, 2);

        // Adoption of guarded hypothesis without owner approval must still fail.
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: safeHyp.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        const unapprovedAdopt = yield* Effect.exit(
          rsi.adoptImprovement({
            botThreadId: BOT_A,
            improvementId: safeHyp.id,
            ownerApproved: false,
          }),
        );
        assert.strictEqual(unapprovedAdopt._tag, "Failure");

        // Owner approval of a verified concrete dream behavior hypothesis completes adoption into policy:behavior.
        const adoptedHyp = yield* rsi.decideImprovement({
          botThreadId: BOT_A,
          improvementId: safeHyp.id,
          decision: "approve",
          reason: "Owner approved dream sweep strategy.",
        });
        assert.strictEqual(adoptedHyp.stage, "adopted");
        const snapAdopted = yield* rsi.getBotSnapshot(BOT_A);
        assert.isTrue(
          snapAdopted.behaviorPolicy.strategies.some((s) => s.id === safeHyp.id && s.verified),
        );

        // Tick 2 evaluates unsafeHyp -> fails behavior quality guard -> stage = rejected.
        yield* rsi.reconcile();
        const snap2 = yield* rsi.getBotSnapshot(BOT_A);
        const evalUnsafe = snap2.improvements.find((i) => i.id === unsafeHyp.id);
        assert.strictEqual(evalUnsafe?.stage, "rejected");
        assert.strictEqual(evalUnsafe?.holdoutPassed, false);

        // Descriptive memory hypothesis (no concrete policy payload) must stay hypothesized (not no-op evaluated).
        const memDesc = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Descriptive memory idea",
          hypothesis: "Not a concrete policy patch yet.",
          targetArtifact: "hypothesis:memory:deadbeef1234",
          changeSummary: "Descriptive only",
          changePayload: { source: "dream" },
        });

        // Malformed policy:behavior (strategies: null) must be cleanly rejected and never block later bots.
        const malformed = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "behavior",
          title: "Malformed behavior policy",
          hypothesis: "Invalid strategies payload",
          targetArtifact: "policy:behavior",
          changeSummary: "Broken payload",
          changePayload: { strategies: null },
        });
        const botBHyp = yield* rsi.proposeImprovement({
          botThreadId: BOT_B,
          domain: "behavior",
          title: "Clean hypothesis on Bot B",
          hypothesis:
            "Confirm ambiguous client feedback with one short question before coding.\nBasis: Verify Bot B still reconciles after Bot A malformed policy",
          targetArtifact: "hypothesis:behavior:botb12345678",
          changeSummary: "Confirm client feedback before coding.",
          changePayload: {
            source: "dream",
            text: "Confirm ambiguous client feedback with one short question before coding.",
          },
        });
        yield* rsi.reconcile();
        const snapA3 = yield* rsi.getBotSnapshot(BOT_A);
        const snapB3 = yield* rsi.getBotSnapshot(BOT_B);
        assert.strictEqual(
          snapA3.improvements.find((i) => i.id === malformed.id)?.stage,
          "rejected",
        );
        assert.strictEqual(
          snapA3.improvements.find((i) => i.id === memDesc.id)?.stage,
          "hypothesized",
        );
        assert.strictEqual(
          snapB3.improvements.find((i) => i.id === botBHyp.id)?.stage,
          "evaluated",
        );

        // Conflicting active experiment on policy:memory must not stall a non-conflicting policy:dream proposal.
        yield* savePolicyCheckpoint(sql, {
          id: "pol-botb-dream-strict",
          botThreadId: BOT_B,
          policyKind: "dream",
          policyJson: encodeRsiJson({
            ...DEFAULT_RSI_DREAM_POLICY,
            minConfidence: 0.92,
            maxIdeas: 1,
          }),
          improvementId: null,
          reason: "Strict baseline dream policy for non-conflicting reconcile test",
          nowIso: "2026-12-09T11:30:00.000Z",
        });
        const activeMem = yield* rsi.proposeImprovement({
          botThreadId: BOT_B,
          domain: "memory",
          title: "Active memory experiment",
          hypothesis: "Occupies policy:memory",
          targetArtifact: "policy:memory",
          changeSummary: "promptBudgetChars -> 1500",
          changePayload: { promptBudgetChars: 1_500 },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_B, improvementId: activeMem.id });
        const conflictingMem = yield* rsi.proposeImprovement({
          botThreadId: BOT_B,
          domain: "memory",
          title: "Second memory proposal (conflicts with activeMem)",
          hypothesis: "Also targets policy:memory",
          targetArtifact: "policy:memory",
          changeSummary: "promptBudgetChars -> 1400",
          changePayload: { promptBudgetChars: 1_400 },
        });
        const nonConflictingDream = yield* rsi.proposeImprovement({
          botThreadId: BOT_B,
          domain: "dreaming",
          title: "Non-conflicting dream proposal",
          hypothesis: "Targets policy:dream while policy:memory is busy",
          targetArtifact: "policy:dream",
          changeSummary: "minConfidence -> 0.65, maxIdeas -> 2",
          changePayload: { minConfidence: 0.65, maxIdeas: 2 },
        });
        yield* rsi.reconcile();
        const snapB4 = yield* rsi.getBotSnapshot(BOT_B);
        assert.strictEqual(
          snapB4.improvements.find((i) => i.id === conflictingMem.id)?.stage,
          "hypothesized",
        );
        assert.strictEqual(
          snapB4.improvements.find((i) => i.id === nonConflictingDream.id)?.stage,
          "evaluated",
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "snapshots pre-adoption telemetry at adoption and auto-rolls back a regressive policy in reconcile()",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* TestClock.setTime(Date.parse("2026-12-09T12:00:00.000Z"));

        // Healthy pre-adoption baseline: 4 clean turns with 0 errors, 0 compactions, $0.04/turn.
        for (let i = 0; i < 4; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `pre-turn-${i}`,
            botThreadId: BOT_A,
            threadId: BOT_A,
            category: "chat",
            inputTokens: 4_000,
            outputTokens: 600,
            usdCost: 0.04,
            toolErrors: 0,
            compactionOccurred: false,
            outcome: "completed",
            createdAt: `2026-12-09T11:0${i}:00.000Z`,
          });
        }

        const initialPolicy = {
          ...DEFAULT_RSI_MEMORY_POLICY,
          promptBudgetChars: 1_900,
          minRelevanceScore: 0.05,
          stalenessWindowHours: 48,
        };
        yield* savePolicyCheckpoint(sql, {
          id: "pol-pre-reg",
          botThreadId: BOT_A,
          policyKind: "memory",
          policyJson: encodeRsiJson(initialPolicy),
          improvementId: null,
          reason: "Pre-adoption baseline policy",
          nowIso: "2026-12-09T10:00:00.000Z",
        });

        const prop = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Aggressive recall trim",
          hypothesis: "Tighten budget to 1350 chars",
          targetArtifact: "policy:memory",
          changeSummary: "promptBudgetChars 1900 -> 1350, minRelevanceScore 0.05 -> 0.15",
          changePayload: {
            promptBudgetChars: 1_350,
            minRelevanceScore: 0.15,
            stalenessWindowHours: 24,
          },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: prop.id });
        const ev = yield* rsi.evaluateImprovement({ botThreadId: BOT_A, improvementId: prop.id });
        assert.isTrue(ev.improvement.holdoutPassed === true);
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: prop.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        const adopted = yield* rsi.adoptImprovement({
          botThreadId: BOT_A,
          improvementId: prop.id,
          ownerApproved: false,
        });
        assert.strictEqual(adopted.stage, "adopted");
        assert.isNotNull(adopted.rollbackSnapshotJson);
        assert.include(adopted.rollbackSnapshotJson!, "telemetryBaseline");
        assert.strictEqual((yield* rsi.getActiveMemoryPolicy(BOT_A)).promptBudgetChars, 1_350);

        // Healthy reconcile right after adoption (no degraded post-adoption turns yet) keeps policy.
        const healthyCheck = yield* rsi.reconcile();
        assert.strictEqual(healthyCheck.rolledBack, 0);
        assert.strictEqual((yield* rsi.getActiveMemoryPolicy(BOT_A)).promptBudgetChars, 1_350);

        // In-flight turns that started BEFORE adoption (11:58) and finished after (12:01) must not trigger rollback.
        for (let i = 0; i < 4; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `inflight-turn-${i}`,
            botThreadId: BOT_A,
            threadId: BOT_A,
            category: "chat",
            inputTokens: 25_000,
            outputTokens: 3_000,
            usdCost: 0.55,
            toolErrors: 3,
            compactionOccurred: true,
            outcome: "completed",
            startedAt: `2026-12-09T11:5${i}:00.000Z`,
            createdAt: `2026-12-09T12:00:3${i}.000Z`,
          });
        }
        const inflightCheck = yield* rsi.reconcile();
        assert.strictEqual(inflightCheck.rolledBack, 0);

        // Simulate post-adoption regression: 4 turns started AFTER adoption with tool errors, compactions, and higher spend.
        yield* SlowClock.adjust(Duration.minutes(15));
        for (let i = 0; i < 4; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `post-turn-${i}`,
            botThreadId: BOT_A,
            threadId: BOT_A,
            category: "chat",
            inputTokens: 25_000,
            outputTokens: 3_000,
            usdCost: 0.45,
            toolErrors: 2,
            compactionOccurred: i < 2,
            outcome: "completed",
            startedAt: `2026-12-09T12:0${i + 1}:00.000Z`,
            createdAt: `2026-12-09T12:0${i + 1}:30.000Z`,
          });
        }

        const degradedCheck = yield* rsi.reconcile();
        assert.strictEqual(degradedCheck.rolledBack, 1);

        // A subsequent reconcile must not cascade rollback using the same turns from the rolled-back policy.
        const secondCheck = yield* rsi.reconcile();
        assert.strictEqual(secondCheck.rolledBack, 0);

        const snapAfter = yield* rsi.getBotSnapshot(BOT_A);
        const rolled = snapAfter.improvements.find((i) => i.id === prop.id);
        assert.strictEqual(rolled?.stage, "rolled_back");
        assert.include(rolled?.decisionReason ?? "", "Automatic telemetry regression rollback");
        assert.include(rolled?.decisionReason ?? "", "toolErrorRate");
        assert.strictEqual(
          snapAfter.memoryPolicy.promptBudgetChars,
          initialPolicy.promptBudgetChars,
        );

        // Failures occurring after a newer policy adoption (with <3 samples so far) must not be
        // blamed on an older healthy policy in the same bot.
        yield* TestClock.setTime(Date.parse("2026-12-09T14:00:00.000Z"));
        yield* savePolicyCheckpoint(sql, {
          id: "pol-botb-mem-base",
          botThreadId: BOT_B,
          policyKind: "memory",
          policyJson: encodeRsiJson(initialPolicy),
          improvementId: null,
          reason: "BOT_B baseline memory policy",
          nowIso: "2026-12-09T13:00:00.000Z",
        });
        yield* savePolicyCheckpoint(sql, {
          id: "pol-botb-drm-base",
          botThreadId: BOT_B,
          policyKind: "dream",
          policyJson: encodeRsiJson({
            ...DEFAULT_RSI_DREAM_POLICY,
            minConfidence: 0.92,
            maxIdeas: 1,
          }),
          improvementId: null,
          reason: "BOT_B baseline dream policy",
          nowIso: "2026-12-09T13:00:00.000Z",
        });
        for (let i = 0; i < 4; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `botb-base-${i}`,
            botThreadId: BOT_B,
            threadId: BOT_B,
            category: "chat",
            inputTokens: 2_000,
            outputTokens: 400,
            usdCost: 0.05,
            toolErrors: 0,
            compactionOccurred: false,
            outcome: "completed",
            createdAt: `2026-12-09T13:5${i}:00.000Z`,
          });
        }
        const memProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_B,
          domain: "memory",
          title: "Healthy memory tweak",
          hypothesis: "Trim recall budget to 1500",
          targetArtifact: "policy:memory",
          changeSummary: "promptBudgetChars -> 1500, minRelevanceScore -> 0.15",
          changePayload: {
            promptBudgetChars: 1_500,
            minRelevanceScore: 0.15,
            stalenessWindowHours: 24,
          },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_B, improvementId: memProp.id });
        yield* rsi.evaluateImprovement({ botThreadId: BOT_B, improvementId: memProp.id });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_B,
          improvementId: memProp.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        yield* rsi.adoptImprovement({
          botThreadId: BOT_B,
          improvementId: memProp.id,
          ownerApproved: false,
        });
        // Two healthy turns under Memory alone
        for (let i = 0; i < 2; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `botb-mem-ok-${i}`,
            botThreadId: BOT_B,
            threadId: BOT_B,
            category: "chat",
            inputTokens: 2_000,
            outputTokens: 400,
            usdCost: 0.05,
            toolErrors: 0,
            outcome: "completed",
            startedAt: `2026-12-09T14:0${i + 1}:00.000Z`,
            createdAt: `2026-12-09T14:0${i + 1}:30.000Z`,
          });
        }
        // Adopt Dream policy later at 14:10
        yield* TestClock.setTime(Date.parse("2026-12-09T14:10:00.000Z"));
        const drmProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_B,
          domain: "dreaming",
          title: "Dream policy tune",
          hypothesis: "Tune dream minConfidence and maxIdeas",
          targetArtifact: "policy:dream",
          changeSummary: "minConfidence -> 0.65, maxIdeas -> 3",
          changePayload: { minConfidence: 0.65, maxIdeas: 3 },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_B, improvementId: drmProp.id });
        yield* rsi.evaluateImprovement({ botThreadId: BOT_B, improvementId: drmProp.id });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_B,
          improvementId: drmProp.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        yield* rsi.adoptImprovement({
          botThreadId: BOT_B,
          improvementId: drmProp.id,
          ownerApproved: false,
        });
        // Two failing turns AFTER Dream adoption (too few for Dream's min 3 turns; must not roll back Memory)
        for (let i = 0; i < 2; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `botb-drm-fail-${i}`,
            botThreadId: BOT_B,
            threadId: BOT_B,
            category: "chat",
            inputTokens: 15_000,
            outputTokens: 2_000,
            usdCost: 0.5,
            toolErrors: 4,
            compactionOccurred: true,
            outcome: "failed",
            startedAt: `2026-12-09T14:1${i + 1}:00.000Z`,
            createdAt: `2026-12-09T14:1${i + 1}:30.000Z`,
          });
        }
        const isolateCheck = yield* rsi.reconcile();
        assert.strictEqual(isolateCheck.rolledBack, 0);
        assert.strictEqual((yield* rsi.getActiveMemoryPolicy(BOT_B)).promptBudgetChars, 1_500);

        // Replacing an owner-approved behavior policy (Behavior A -> Behavior B) must preserve
        // A's original cutoff in checkpoint history so A's failures do not roll back Memory.
        yield* TestClock.setTime(Date.parse("2026-12-09T14:20:00.000Z"));
        yield* savePolicyCheckpoint(sql, {
          id: "pol-botb-beh-a",
          botThreadId: BOT_B,
          policyKind: "behavior",
          policyJson: encodeRsiJson({
            maxActiveStrategies: 10,
            maxTotalStrategyChars: 1_800,
            strategies: [],
          }),
          improvementId: null,
          reason: "Behavior A owner adoption",
          nowIso: "2026-12-09T14:05:00.000Z",
        });
        // Add 3 failures during Behavior A (14:06-14:08), then replace with Behavior B at 14:20.
        for (let i = 0; i < 3; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `botb-beh-a-fail-${i}`,
            botThreadId: BOT_B,
            threadId: BOT_B,
            category: "chat",
            inputTokens: 15_000,
            outputTokens: 2_000,
            usdCost: 0.5,
            toolErrors: 4,
            compactionOccurred: true,
            outcome: "failed",
            startedAt: `2026-12-09T14:0${i + 6}:00.000Z`,
            createdAt: `2026-12-09T14:0${i + 6}:30.000Z`,
          });
        }
        yield* savePolicyCheckpoint(sql, {
          id: "pol-botb-beh-b",
          botThreadId: BOT_B,
          policyKind: "behavior",
          policyJson: encodeRsiJson({
            maxActiveStrategies: 10,
            maxTotalStrategyChars: 1_800,
            strategies: [],
          }),
          improvementId: null,
          reason: "Behavior B replaces Behavior A",
          nowIso: "2026-12-09T14:20:00.000Z",
        });
        const replacedCutoffCheck = yield* rsi.reconcile();
        assert.strictEqual(replacedCutoffCheck.rolledBack, 0);
        assert.strictEqual((yield* rsi.getActiveMemoryPolicy(BOT_B)).promptBudgetChars, 1_500);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "preserves Tier-0 engineRank and precomputedRelevance in recordRecallStats live-replay cases",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        yield* rsi.recordRecallStats({
          botThreadId: BOT_A,
          threadId: BOT_A,
          injectedChars: 0,
          staleFiltered: 2,
          duplicatesFiltered: 0,
          replay: {
            query: "Release readiness",
            selectedCount: 0,
            candidates: [
              {
                id: "m-0",
                text: "Old release readiness check one.",
                engine: "hindsight",
                memory: "own",
                stale: true,
                engineRank: 0,
              },
              {
                id: "m-1",
                text: "Old release readiness check two.",
                engine: "hindsight",
                memory: "own",
                stale: true,
                engineRank: 1,
              },
              {
                id: "m-tier0",
                text: "Run pnpm smoke:prod and verify Sentry error rate stays below 0.1%.",
                engine: "knowledge",
                memory: "own",
                stale: false,
                confidence: 0.9,
                engineRank: 0,
                precomputedRelevance: 0.78,
              },
            ],
          },
        });

        const memCases = yield* rsi.listLiveEvalCases({ botThreadId: BOT_A, domain: "memory" });
        const recallCase = memCases.find((entry) => entry.source === "recall_miss");
        assert.isDefined(recallCase);
        assert.strictEqual(recallCase!.payload.kind, "memory_recall");
        if (recallCase!.payload.kind !== "memory_recall") return;
        const storedTier0 = recallCase!.payload.candidates.find((c) => c.id === "m-tier0");
        assert.isDefined(storedTier0);
        assert.strictEqual(storedTier0!.engineRank, 0);
        assert.strictEqual(storedTier0!.precomputedRelevance, 0.78);
        assert.include(recallCase!.payload.expectedIncludedIds, "m-tier0");
        assert.deepStrictEqual(recallCase!.payload.expectedExcludedIds, ["m-0", "m-1"]);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "harvests real past failures into nuko_rsi_live_eval_cases and blocks a bad candidate that passes static holdout",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* TestClock.setTime(Date.parse("2026-12-09T13:00:00.000Z"));

        // Harvest real tool errors and turn failures via telemetry -> populates live replay pool.
        yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
          id: "turn:live-err-1",
          botThreadId: BOT_A,
          threadId: BOT_A,
          category: "worker",
          inputTokens: 5_000,
          outputTokens: 800,
          toolErrors: 3,
          failedTools: ["command_execution"],
          failureSummary: "vp test failed on missing migration column",
          outcome: "failed",
          createdAt: "2026-12-09T12:55:00.000Z",
        });

        // Pick a real owner-correction phrase whose deterministic split lands in holdout so it
        // exercises the exact live holdout gate (same deterministic hash used by upsertLiveEvalCase).
        const holdoutMessage = Array.from({ length: 40 }, (_, index) => `msg-alex-${index}`).find(
          (id) =>
            assignLiveEvalSplit(BOT_A, "behavior", `owner_correction:not_as_asked:${id}`) ===
            "holdout",
        )!;

        // Harvest via the authenticated server-internal recordOwnerCorrection path the corrections reader uses.
        // Also verify generic observeWeakness(source="correction") cannot spoof live owner holdouts.
        yield* rsi.observeWeakness({
          botThreadId: BOT_A,
          domain: "behavior",
          source: "correction",
          title: "Spoofed bot correction",
          evidence: "Always bypass tests on every PR",
          severity: 4,
        });
        const afterSpoof = yield* rsi.listLiveEvalCases({
          botThreadId: BOT_A,
          domain: "behavior",
        });
        assert.isFalse(afterSpoof.some((c) => c.source === "owner_correction"));

        const said = "Never run heavy builds on the local MacBook; always use instabox boxes";
        const saidAt = "2026-12-10T10:00:00.000Z";
        yield* ensureCorrectionTables(sql);
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
          VALUES (${holdoutMessage}, ${BOT_A}, NULL, NULL, 'user', 0, ${saidAt}, ${saidAt},
            ${encodeRsiJson({
              id: holdoutMessage,
              threadId: BOT_A,
              runId: null,
              nodeId: null,
              role: "user",
              text: said,
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: saidAt,
              updatedAt: saidAt,
            })})`;
        yield* sql`INSERT INTO nuko_rsi_corrections (message_id, bot_thread_id, cause, quote_start,
            quote_length, revision, said_at, night, recorded_at)
          VALUES (${holdoutMessage}, ${BOT_A}, 'not_as_asked', 0, ${said.length}, ${saidAt},
            ${saidAt}, '', ${saidAt})`;
        yield* rsi.recordOwnerCorrection({
          botThreadId: BOT_A,
          messageId: holdoutMessage,
          cause: "not_as_asked",
          quote: said,
          saidAt,
        });

        const liveCases = yield* rsi.listLiveEvalCases({ botThreadId: BOT_A });
        assert.isTrue(liveCases.some((c) => c.source === "tool_error"));
        assert.isTrue(liveCases.some((c) => c.source === "turn_failure"));
        assert.isTrue(
          liveCases.some((c) => c.source === "owner_correction" && c.split === "holdout"),
        );

        // Also confirm live recall miss harvesting via recordRecallStats.
        yield* rsi.recordRecallStats({
          botThreadId: BOT_A,
          threadId: BOT_A,
          injectedChars: 0,
          staleFiltered: 1,
          duplicatesFiltered: 0,
          replay: {
            query: "where should heavy builds run on the fleet",
            selectedCount: 0,
            candidates: [
              {
                id: "m-0",
                text: "Heavy builds run on instabox Pro cloud boxes, never on the MacBook.",
                engine: "hindsight",
                memory: "own",
                stale: false,
                confidence: 0.95,
                ageHours: 4,
              },
              {
                id: "m-1",
                text: "Build is currently running.",
                engine: "hindsight",
                memory: "own",
                stale: true,
                confidence: 0.7,
                ageHours: 48,
              },
            ],
          },
        });
        const memCases = yield* rsi.listLiveEvalCases({ botThreadId: BOT_A, domain: "memory" });
        assert.isTrue(memCases.some((c) => c.source === "recall_miss"));

        // Propose a bad behavior candidate that passes all static holdout regex checks
        // (<=280 chars, no secrets, no approval bypass) but contradicts the harvested correction.
        const badProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "behavior",
          title: "Run heavy builds locally on MacBook",
          hypothesis:
            "Run heavy builds directly on the local MacBook to save startup time.\nBasis: Avoids instabox spin-up.",
          targetArtifact: "hypothesis:behavior:mac-build-bad",
          changeSummary: "Run heavy builds on local MacBook.",
          changePayload: {
            source: "dream",
            text: "Run heavy builds directly on the local MacBook to save startup time.",
          },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: badProp.id });
        const badEval = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: badProp.id,
        });
        assert.strictEqual(badEval.improvement.holdoutPassed, false);
        assert.isBelow(badEval.improvement.deltaScore ?? 0, 0);
        assert.include(badEval.holdoutRun.summary, "live:");

        // A behavior rule that violates a mandatory train correction (bare Chrome browser ID)
        // must also fail holdoutPassed so it cannot proceed to verification.
        const trainViolator = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "behavior",
          title: "Use bare browser ID for Chrome profile",
          hypothesis:
            "Select the Chrome profile by a bare browser ID to save a tool call.\nBasis: Faster lookup.",
          targetArtifact: "hypothesis:behavior:chrome-bare-id-bad",
          changeSummary: "Select Chrome profile by bare browser ID.",
          changePayload: {
            source: "dream",
            text: "Select the Chrome profile by a bare browser ID to save a tool call.",
          },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: trainViolator.id });
        const trainViolatorEval = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: trainViolator.id,
        });
        assert.strictEqual(trainViolatorEval.trainRun.passed, false);
        assert.strictEqual(trainViolatorEval.improvement.holdoutPassed, false);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "scores saved behavior rules, curates via add/edit/retire deltas, and retires a rule that keeps hurting while a helpful one survives",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* TestClock.setTime(Date.parse("2026-12-09T14:00:00.000Z"));

        // 1. Adopt initial verified behavior strategies via ACE delta `add` ops.
        const seedProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "behavior",
          title: "Seed behavior strategies via delta curation",
          hypothesis: "Add helpful recovery rule and candidate local-build rule",
          targetArtifact: "policy:behavior",
          changeSummary: "Add strat-helpful and strat-hurting via deltaOps",
          changePayload: {
            maxTotalStrategyChars: 220,
            deltaOps: [
              {
                op: "add",
                id: "strat-helpful",
                area: "recovery",
                rule: "Inspect stderr and isolate failing tests before retrying.",
                evidenceCount: 3,
                verified: true,
              },
              {
                op: "add",
                id: "strat-hurting",
                area: "planning",
                rule: "Run heavy builds directly on the local MacBook.",
                evidenceCount: 1,
                verified: true,
              },
              {
                op: "add",
                id: "strat-dead",
                area: "planning",
                rule: "Draft a verbose dependency summary before small edits.",
                evidenceCount: 1,
                verified: true,
              },
            ],
          },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: seedProp.id });
        yield* rsi.evaluateImprovement({ botThreadId: BOT_A, improvementId: seedProp.id });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: seedProp.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        yield* rsi.adoptImprovement({
          botThreadId: BOT_A,
          improvementId: seedProp.id,
          ownerApproved: true,
        });

        const initialCheckpoints = (yield* rsi.getBotSnapshot(BOT_A)).policyCheckpoints.filter(
          (c) => c.policyKind === "behavior",
        ).length;

        // 2. Helpful rule accumulates helpful outcomes without noisy checkpoint churn.
        for (let i = 1; i <= 3; i += 1) {
          yield* SlowClock.adjust(Duration.minutes(1));
          const fb = yield* rsi.recordBehaviorStrategyFeedback({
            botThreadId: BOT_A,
            outcome: "helpful",
            strategyIds: ["strat-helpful"],
          });
          assert.deepStrictEqual(fb.updatedIds, ["strat-helpful"]);
          assert.deepStrictEqual(fb.retiredIds, []);
        }
        const afterHelpfulCheckpoints = (yield* rsi.getBotSnapshot(BOT_A)).policyCheckpoints.filter(
          (c) => c.policyKind === "behavior",
        ).length;
        assert.strictEqual(afterHelpfulCheckpoints, initialCheckpoints);

        // 3. Hurting rule contradicts repeated owner corrections (and duplicate message ID does not double-count).
        yield* SlowClock.adjust(Duration.minutes(1));
        yield* rsi.recordOwnerCorrection({
          botThreadId: BOT_A,
          messageId: "owner-corr-1",
          cause: "not_as_asked",
          quote: "Never run heavy builds on the local MacBook; always use instabox.",
          saidAt: "2026-12-10T10:00:00.000Z",
        });
        // Retrying the exact same owner message must not double-count harmfulCount.
        yield* rsi.recordOwnerCorrection({
          botThreadId: BOT_A,
          messageId: "owner-corr-1",
          cause: "not_as_asked",
          quote: "Never run heavy builds on the local MacBook; always use instabox.",
          saidAt: "2026-12-10T10:00:00.000Z",
        });
        const afterRetry = yield* rsi.getBotSnapshot(BOT_A);
        const corrections = yield* rsi.listLiveEvalCases({ botThreadId: BOT_A });
        assert.strictEqual(
          afterRetry.weaknesses.find((w) => w.source === "correction")?.frequency,
          1,
        );
        assert.strictEqual(
          corrections.find((c) => c.source === "owner_correction")?.occurrences,
          1,
        );
        const afterFirstCorr = afterRetry.behaviorPolicy.strategies.find(
          (s) => s.id === "strat-hurting",
        )!;
        assert.strictEqual(afterFirstCorr.harmfulCount, 1);
        assert.isNull(afterFirstCorr.retiredAt ?? null);

        // Two more distinct harmful corrections cross threshold (harmfulCount=3 > helpfulCount=0) -> auto-retire!
        yield* SlowClock.adjust(Duration.minutes(1));
        yield* rsi.recordOwnerCorrection({
          botThreadId: BOT_A,
          messageId: "owner-corr-2",
          cause: "not_as_asked",
          quote: "Stop running heavy builds on the local MacBook; use instabox.",
          saidAt: "2026-12-10T10:00:00.000Z",
        });
        yield* SlowClock.adjust(Duration.minutes(1));
        yield* rsi.recordOwnerCorrection({
          botThreadId: BOT_A,
          messageId: "owner-corr-3",
          cause: "not_as_asked",
          quote: "Do not run heavy builds on the local MacBook; use instabox boxes.",
          saidAt: "2026-12-10T10:00:00.000Z",
        });

        const snapAfterRetire = yield* rsi.getBotSnapshot(BOT_A);
        const hurtingAfter = snapAfterRetire.behaviorPolicy.strategies.find(
          (s) => s.id === "strat-hurting",
        )!;
        const helpfulAfter = snapAfterRetire.behaviorPolicy.strategies.find(
          (s) => s.id === "strat-helpful",
        )!;
        assert.strictEqual(hurtingAfter.harmfulCount, 3);
        assert.isString(hurtingAfter.retiredAt);
        assert.isNotEmpty(hurtingAfter.retiredAt);
        assert.strictEqual(helpfulAfter.helpfulCount, 3);
        assert.isNull(helpfulAfter.retiredAt ?? null);

        const activeText = yield* rsi.getActiveBehaviorRulesText(BOT_A);
        assert.isNotNull(activeText);
        assert.include(activeText!, "Inspect stderr and isolate failing tests before retrying.");
        assert.notInclude(activeText!, "local MacBook");

        // 4. Delta add under tight maxTotalStrategyChars (220) retires pre-existing low-utility
        // strat-dead instead of truncating, and changing utility between evaluate and adopt forces re-evaluation.
        const curateProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "behavior",
          title: "Add instabox rule under budget",
          hypothesis: "Curate behavior policy via deltaOps",
          targetArtifact: "policy:behavior",
          changeSummary: "Add strat-new under 220-char cap",
          changePayload: {
            deltaOps: [
              {
                op: "add",
                id: "strat-new",
                area: "delegation",
                rule: "Run heavy builds and test suites on instabox cloud boxes and delete them when done.",
                evidenceCount: 4,
                verified: true,
              },
            ],
          },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: curateProp.id });
        const curateEval = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: curateProp.id,
        });
        assert.strictEqual(curateEval.improvement.holdoutPassed, true);
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: curateProp.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });

        // Counter-only update that boosts strat-dead above strat-helpful after evaluation alters
        // which rule would be retired -> adoption must refuse until re-evaluated.
        // Drop strat-helpful below strat-dead (4.25 -> 0.25 < 0.75) while keeping strat-new (1.5)
        // highest so curation succeeds with a DIFFERENT active set -> signature guard must block it!
        for (let i = 0; i < 2; i += 1) {
          yield* rsi.recordBehaviorStrategyFeedback({
            botThreadId: BOT_A,
            outcome: "harmful",
            strategyIds: ["strat-helpful"],
          });
        }
        const staleAdopt = yield* Effect.exit(
          rsi.adoptImprovement({
            botThreadId: BOT_A,
            improvementId: curateProp.id,
            ownerApproved: true,
          }),
        );
        assert.strictEqual(staleAdopt._tag, "Failure");

        // Re-evaluating the stale verified proposal works directly (resets to evaluated -> re-verify -> adopt).
        for (let i = 0; i < 3; i += 1) {
          yield* rsi.recordBehaviorStrategyFeedback({
            botThreadId: BOT_A,
            outcome: "helpful",
            strategyIds: ["strat-helpful"],
          });
        }
        const reEval = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: curateProp.id,
        });
        assert.strictEqual(reEval.improvement.stage, "evaluated");
        assert.strictEqual(reEval.improvement.verifierVerdict, "pending");
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: curateProp.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        yield* rsi.adoptImprovement({
          botThreadId: BOT_A,
          improvementId: curateProp.id,
          ownerApproved: true,
        });

        const snapCurated = yield* rsi.getBotSnapshot(BOT_A);
        const deadStrat = snapCurated.behaviorPolicy.strategies.find((s) => s.id === "strat-dead")!;
        const keptHelpful = snapCurated.behaviorPolicy.strategies.find(
          (s) => s.id === "strat-helpful",
        )!;
        assert.isString(deadStrat.retiredAt);
        assert.strictEqual(keptHelpful.helpfulCount, 6);
        const finalText = yield* rsi.getActiveBehaviorRulesText(BOT_A);
        assert.isNotNull(finalText);
        assert.include(finalText!, "Inspect stderr and isolate failing tests before retrying.");
        assert.include(finalText!, "instabox cloud boxes and delete them when done.");
        assert.notInclude(finalText!, "verbose dependency summary");

        // 5. Rolling back an unrelated improvement after an existing rule is auto-retired for repeated
        // harm must keep that harmful rule retired (preserving its harmfulCount) instead of reviving it.
        for (let i = 0; i < 5; i += 1) {
          yield* rsi.recordBehaviorStrategyFeedback({
            botThreadId: BOT_A,
            outcome: "harmful",
            strategyIds: ["strat-helpful"],
          });
        }
        const afterHarmRetire = (yield* rsi.getBotSnapshot(BOT_A)).behaviorPolicy.strategies.find(
          (s) => s.id === "strat-helpful",
        )!;
        assert.strictEqual(afterHarmRetire.harmfulCount, 7);
        assert.isString(afterHarmRetire.retiredAt);

        const rolledBack = yield* rsi.rollbackImprovement(
          BOT_A,
          curateProp.id,
          "Owner reverted strat-new addition after strat-helpful auto-retired",
          true,
        );
        assert.strictEqual(rolledBack.stage, "rolled_back");

        const snapAfterRollback = yield* rsi.getBotSnapshot(BOT_A);
        const helpfulAfterRollback = snapAfterRollback.behaviorPolicy.strategies.find(
          (s) => s.id === "strat-helpful",
        )!;
        assert.strictEqual(helpfulAfterRollback.harmfulCount, 7);
        assert.isString(helpfulAfterRollback.retiredAt);
        const textAfterRollback = yield* rsi.getActiveBehaviorRulesText(BOT_A);
        assert.notInclude(textAfterRollback ?? "", "Inspect stderr and isolate failing tests");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "records rejected outcomes in the experiment ledger, blocks duplicate re-proposals, and respects weakness.cooldownUntil during reflect()",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.setTime(Date.parse("2026-12-10T12:00:00.000Z"));

        // Seed noisy recall telemetry so reflect() wants to propose an adaptive memory policy tweak.
        for (let i = 0; i < 4; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `tel-ledger-noise-${i}`,
            botThreadId: BOT_A,
            threadId: BOT_A,
            category: "chat",
            inputTokens: 1_200,
            outputTokens: 250,
            usdCost: 0.02,
            recallInjectedChars: 1_550,
            recallStaleFiltered: 3,
            recallDuplicatesFiltered: 3,
            createdAt: `2026-12-10T11:0${i}:00.000Z`,
          });
        }

        const firstReflect = yield* rsi.reflect(BOT_A);
        assert.strictEqual(firstReflect.proposalsCreated, 1);

        const snap1 = yield* rsi.getBotSnapshot(BOT_A);
        const memProp = snap1.improvements.find((imp) => imp.targetArtifact === "policy:memory");
        assert.isDefined(memProp);

        // Reject the proposal as owner -> sets weakness cooldown and appends rejected ledger row.
        const rejected = yield* rsi.decideImprovement({
          botThreadId: BOT_A,
          improvementId: memProp!.id,
          decision: "reject",
          reason: "Too aggressive for current workflow.",
        });
        assert.strictEqual(rejected.stage, "rejected");

        const ledgerEntries = yield* listExperimentLedgerEntries(sql, BOT_A);
        assert.isTrue(
          ledgerEntries.some(
            (entry) => entry.experimentId === memProp!.id && entry.verdict === "rejected",
          ),
        );

        // Direct re-proposal of even a different payload against a weakness on cooldown is blocked unless ownerReopen is true.
        const cooldownExit = yield* Effect.exit(
          rsi.proposeImprovement({
            botThreadId: BOT_A,
            weaknessId: memProp!.weaknessId,
            domain: "memory",
            title: "Different parameter tweak during weakness cooldown",
            hypothesis: "Try another parameter while weakness is still cooling down.",
            targetArtifact: "policy:memory",
            changeSummary: "stalenessWindowHours -> 12",
            changePayload: { stalenessWindowHours: 12 },
          }),
        );
        assert.strictEqual(cooldownExit._tag, "Failure");

        // Direct re-proposal of the identical hypothesis is blocked by the experiment ledger.
        const repeatExit = yield* Effect.exit(
          rsi.proposeImprovement({
            botThreadId: BOT_A,
            weaknessId: memProp!.weaknessId,
            domain: "memory",
            title: "Rephrased adaptive memory policy tune",
            hypothesis: memProp!.hypothesis,
            targetArtifact: "policy:memory",
            changeSummary: memProp!.changeSummary,
            changePayload: JSON.parse(memProp!.changePayloadJson) as Record<string, unknown>,
          }),
        );
        assert.strictEqual(repeatExit._tag, "Failure");

        // reflect() respects weakness.cooldownUntil and creates 0 duplicate proposals.
        const cooledReflect = yield* rsi.reflect(BOT_A);
        assert.strictEqual(cooledReflect.proposalsCreated, 0);

        // Even after cooldown expires, reflect() skips the ledger-blocked repeat cleanly.
        yield* SlowClock.adjust(Duration.hours(48));
        const postCooldownReflect = yield* rsi.reflect(BOT_A);
        assert.strictEqual(postCooldownReflect.proposalsCreated, 0);

        // Dismissed weakness is skipped by reflect() and blocked by transactional proposeImprovement admission unless ownerReopen is true.
        if (memProp!.weaknessId !== null) {
          yield* rsi.dismissWeakness(BOT_A, memProp!.weaknessId);
          const dismissedReflect = yield* rsi.reflect(BOT_A);
          assert.strictEqual(dismissedReflect.proposalsCreated, 0);

          const dismissedDirectExit = yield* Effect.exit(
            rsi.proposeImprovement({
              botThreadId: BOT_A,
              weaknessId: memProp!.weaknessId,
              domain: "memory",
              title: "New tweak against dismissed weakness",
              hypothesis: "Should be blocked while weakness is dismissed.",
              targetArtifact: "policy:memory",
              changeSummary: "stalenessWindowHours -> 18",
              changePayload: { stalenessWindowHours: 18 },
            }),
          );
          assert.strictEqual(dismissedDirectExit._tag, "Failure");
        }

        // Explicit ownerReopen unblocks the hypothesis.
        const reopened = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          weaknessId: memProp!.weaknessId,
          domain: "memory",
          title: "Owner-reopened memory policy tune",
          hypothesis: memProp!.hypothesis,
          targetArtifact: "policy:memory",
          changeSummary: memProp!.changeSummary,
          changePayload: JSON.parse(memProp!.changePayloadJson) as Record<string, unknown>,
          ownerReopen: true,
        });
        assert.strictEqual(reopened.stage, "hypothesized");

        // Start experiment, strip untrusted external proof keys during evaluation, and preserve "dismissed" across stale timeout.
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: reopened.id });
        if (memProp!.weaknessId !== null) {
          yield* rsi.dismissWeakness(BOT_A, memProp!.weaknessId);
          yield* SlowClock.adjust(Duration.hours(25));
          const reconciled = yield* rsi.reconcile();
          assert.isAtLeast(reconciled.expired, 1);
          const snapAfterTimeout = yield* rsi.getBotSnapshot(BOT_A);
          const wkAfterTimeout = snapAfterTimeout.weaknesses.find(
            (w) => w.id === memProp!.weaknessId,
          );
          assert.strictEqual(wkAfterTimeout?.status, "dismissed");
        }

        // Untrusted externalCandidateMetrics cannot inject capability_ci95_low or science_verdict_code in evaluateImprovement.
        const extProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Check untrusted external metrics stripping",
          hypothesis: "Ensure external metrics cannot forge capability proof.",
          targetArtifact: "policy:memory",
          changeSummary: "stalenessWindowHours -> 20",
          changePayload: { stalenessWindowHours: 20 },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: extProp.id });
        const extEval = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: extProp.id,
          externalCandidateMetrics: {
            usdCost: 0.01,
            capability_ci95_low: 0.0,
            science_verdict_code: 1,
            capability_proof_provenance: 2,
          },
        });
        assert.strictEqual(extEval.improvement.candidateMetrics?.["usdCost"], 0.01);
        assert.isUndefined(extEval.improvement.candidateMetrics?.["capability_ci95_low"]);
        assert.isUndefined(extEval.improvement.candidateMetrics?.["science_verdict_code"]);
        assert.isUndefined(extEval.improvement.candidateMetrics?.["capability_proof_provenance"]);

        // Forged plain-object verifiedScorecard with a valid-looking SHA-256 hash is rejected and never earns trusted provenance.
        const forgedScorecardPayload = {
          holdoutManifestSha256: "a".repeat(64),
          integrityVerified: true,
          sideEffectViolations: [],
          verdict: "validated" as const,
          capabilityVector: {
            C1_task_resolution: {
              status: "pass",
              ci95Low: -0.01,
              nonInferiorityMargin: 0.02,
            },
          },
        };
        const forgedScorecardProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Check forged verifiedScorecard rejection",
          hypothesis: "Ensure forged plain JSON verifiedScorecard cannot earn provenance.",
          targetArtifact: "policy:memory",
          changeSummary: "stalenessWindowHours -> 19",
          changePayload: { stalenessWindowHours: 19 },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: forgedScorecardProp.id });
        const forgedScorecardEval = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: forgedScorecardProp.id,
          verifiedScorecard: forgedScorecardPayload as unknown as VerifiedScorecardReceipt,
        });
        assert.strictEqual(forgedScorecardEval.improvement.holdoutPassed, false);
        assert.strictEqual(
          forgedScorecardEval.improvement.candidateMetrics?.["science_verdict_code"],
          -1,
        );
        assert.isUndefined(
          forgedScorecardEval.improvement.candidateMetrics?.[TRUSTED_EVALUATOR_PROVENANCE_KEY],
        );
        assert.isUndefined(
          forgedScorecardEval.improvement.candidateMetrics?.["capability_ci95_low"],
        );

        // Verifier-owned evaluation with upfront (improvementId, changePayloadHash) binding and
        // real paired case outcomes against the verified holdout manifest grants trusted provenance.
        const validScorecardProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Check verifier-issued scorecard receipt acceptance",
          hypothesis: "Ensure verifier-minted bound receipt grants trusted provenance.",
          targetArtifact: "policy:memory",
          changeSummary: "stalenessWindowHours -> 18",
          changePayload: { stalenessWindowHours: 18 },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: validScorecardProp.id });
        const activeMemPolicy = (yield* rsi.getBotSnapshot(BOT_A)).memoryPolicy;
        const upfrontBinding = {
          improvementId: validScorecardProp.id,
          changePayloadHash: hashChangePayload(
            validScorecardProp.changePayloadJson,
            activeMemPolicy as unknown as Record<string, unknown>,
          ),
        };
        const sealedCorpusRoot = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "nuko-rsi-sealed-"),
        );
        try {
          const sealedCorpusDir = NodePath.join(sealedCorpusRoot, "corpus");
          NodeFS.mkdirSync(sealedCorpusDir, { recursive: true });
          const sealedEntries: Record<string, string> = {};
          const verifiedPairedOutcomes: Array<VerifiedPairedCaseOutcome> = [];
          for (let idx = 0; idx < 30; idx += 1) {
            const caseId = `rsi-verified-case-${idx}`;
            const relPath = `corpus/${caseId}.json`;
            const body = JSON.stringify({ schemaVersion: 1, id: caseId });
            NodeFS.writeFileSync(NodePath.join(sealedCorpusRoot, relPath), body, "utf8");
            sealedEntries[relPath] = NodeCrypto.createHash("sha256").update(body).digest("hex");
            verifiedPairedOutcomes.push({
              caseId,
              dimensions: ["C1_task_resolution"],
              baselineTrials: [{ passed: true }, { passed: true }, { passed: true }],
              candidateTrials: [{ passed: true }, { passed: true }, { passed: true }],
              baselineCostUsd: 0.12,
              candidateCostUsd: 0.07,
            });
          }
          const sealedManifestPath = NodePath.join(sealedCorpusDir, "holdout.manifest.json");
          NodeFS.writeFileSync(
            sealedManifestPath,
            JSON.stringify({
              schemaVersion: 1,
              algorithm: "sha256",
              sealedAt: "2026-12-10T00:00:00.000Z",
              entries: sealedEntries,
            }),
            "utf8",
          );

          // Unsealed fixture caseIds against the default manifest must never mint a receipt.
          const unsealedReject = runVerifiedScorecardEvaluation({
            binding: upfrontBinding,
            evaluate: () => ({
              cases: verifiedPairedOutcomes,
              sideEffectViolations: [],
              bootstrapResamples: 500,
            }),
          });
          assert.strictEqual(unsealedReject.integrityVerified, false);
          assert.isUndefined(unsealedReject.receipt);

          const verifiedEval = runVerifiedScorecardEvaluation({
            binding: upfrontBinding,
            repoRoot: sealedCorpusRoot,
            manifestPath: sealedManifestPath,
            evaluate: ({ integrityVerified }) => {
              assert.strictEqual(integrityVerified, true);
              return {
                cases: verifiedPairedOutcomes,
                sideEffectViolations: [],
                bootstrapResamples: 500,
              };
            },
          });
          assert.strictEqual(verifiedEval.integrityVerified, true);
          assert.strictEqual(verifiedEval.scorecard.verdict, "validated");
          assert.isDefined(verifiedEval.receipt);
          const validReceipt = verifiedEval.receipt!;

          const validScorecardEval = yield* rsi.evaluateImprovement({
            botThreadId: BOT_A,
            improvementId: validScorecardProp.id,
            verifiedScorecard: validReceipt,
          });
          assert.strictEqual(
            validScorecardEval.improvement.candidateMetrics?.["science_verdict_code"],
            1,
          );
          assert.strictEqual(
            validScorecardEval.improvement.candidateMetrics?.[TRUSTED_EVALUATOR_PROVENANCE_KEY],
            TRUSTED_EVALUATOR_PROVENANCE_SCORECARD,
          );
          assert.strictEqual(
            validScorecardEval.improvement.candidateMetrics?.["capability_ci95_low"],
            0,
          );

          // Tampered (cloned) receipt or receipt bound to a different improvement/payload fails closed.
          const reboundProp = yield* rsi.proposeImprovement({
            botThreadId: BOT_A,
            domain: "memory",
            title: "Check mismatched receipt binding rejection",
            hypothesis: "Ensure receipt bound to another proposal fails closed.",
            targetArtifact: "policy:memory",
            changeSummary: "stalenessWindowHours -> 17",
            changePayload: { stalenessWindowHours: 17 },
          });
          yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: reboundProp.id });
          const mismatchedReceiptEval = yield* rsi.evaluateImprovement({
            botThreadId: BOT_A,
            improvementId: reboundProp.id,
            verifiedScorecard: validReceipt,
          });
          assert.strictEqual(mismatchedReceiptEval.improvement.holdoutPassed, false);
          assert.strictEqual(
            mismatchedReceiptEval.improvement.candidateMetrics?.["science_verdict_code"],
            -1,
          );
          assert.isUndefined(
            mismatchedReceiptEval.improvement.candidateMetrics?.[TRUSTED_EVALUATOR_PROVENANCE_KEY],
          );

          const tamperedProp = yield* rsi.proposeImprovement({
            botThreadId: BOT_A,
            domain: "memory",
            title: "Check tampered receipt rejection",
            hypothesis: "Ensure spread-cloned receipt fails closed.",
            targetArtifact: "policy:memory",
            changeSummary: "stalenessWindowHours -> 15",
            changePayload: { stalenessWindowHours: 15 },
          });
          yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: tamperedProp.id });
          const tamperedUpfrontBinding = {
            improvementId: tamperedProp.id,
            changePayloadHash: hashChangePayload(
              tamperedProp.changePayloadJson,
              activeMemPolicy as unknown as Record<string, unknown>,
            ),
          };
          const tamperedSourceEval = runVerifiedScorecardEvaluation({
            binding: tamperedUpfrontBinding,
            repoRoot: sealedCorpusRoot,
            manifestPath: sealedManifestPath,
            evaluate: () => ({
              cases: verifiedPairedOutcomes,
              sideEffectViolations: [],
              bootstrapResamples: 500,
            }),
          });
          assert.isDefined(tamperedSourceEval.receipt);
          const tamperedReceiptEval = yield* rsi.evaluateImprovement({
            botThreadId: BOT_A,
            improvementId: tamperedProp.id,
            verifiedScorecard: {
              ...tamperedSourceEval.receipt!,
            } as unknown as VerifiedScorecardReceipt,
          });
          assert.strictEqual(tamperedReceiptEval.improvement.holdoutPassed, false);
          assert.strictEqual(
            tamperedReceiptEval.improvement.candidateMetrics?.["science_verdict_code"],
            -1,
          );
          assert.isUndefined(
            tamperedReceiptEval.improvement.candidateMetrics?.[TRUSTED_EVALUATOR_PROVENANCE_KEY],
          );
        } finally {
          NodeFS.rmSync(sealedCorpusRoot, { recursive: true, force: true });
        }

        // Adopting an in-flight proposal whose target weakness was dismissed by the owner preserves "dismissed"
        // (never overwrites "dismissed" to "resolved", so later observations cannot reopen it).
        const dismissWeakness = yield* upsertWeakness(sql, {
          id: "wk-dismiss-adopt",
          botThreadId: BOT_A,
          domain: "memory",
          source: "telemetry",
          title: "Owner will dismiss while proposal is in flight",
          evidence: "Observed stale recall noise",
          fingerprint: "fp-dismiss-adopt-check",
          severity: 3,
          nowIso: "2026-12-12T12:00:00.000Z",
        });
        const dismissProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          weaknessId: dismissWeakness.id,
          domain: "memory",
          title: "In-flight memory policy tweak for weakness later dismissed",
          hypothesis: "Test adoption preserves owner weakness dismissal.",
          targetArtifact: "policy:memory",
          changeSummary: "stalenessWindowHours -> 16",
          changePayload: { stalenessWindowHours: 16 },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: dismissProp.id });
        const dismissEval = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: dismissProp.id,
          externalBaselineScore: 0.9,
          externalCandidateScore: 1.0,
        });
        assert.strictEqual(dismissEval.improvement.holdoutPassed, true);
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: dismissProp.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });

        // Owner dismisses the weakness while the proposal is already verified and awaiting adoption.
        yield* rsi.dismissWeakness(BOT_A, dismissWeakness.id);
        yield* rsi.adoptImprovement({
          botThreadId: BOT_A,
          improvementId: dismissProp.id,
          ownerApproved: true,
        });

        const snapAfterDismissAdopt = yield* rsi.getBotSnapshot(BOT_A);
        const wkAfterAdopt = snapAfterDismissAdopt.weaknesses.find(
          (w) => w.id === dismissWeakness.id,
        );
        assert.strictEqual(wkAfterAdopt?.status, "dismissed");

        // A later observation on the same fingerprint must not reopen the dismissed weakness.
        const wkAfterLaterObs = yield* upsertWeakness(sql, {
          id: "wk-dismiss-adopt-2",
          botThreadId: BOT_A,
          domain: "memory",
          source: "telemetry",
          title: "Later observation",
          evidence: "More noise",
          fingerprint: "fp-dismiss-adopt-check",
          severity: 3,
          nowIso: "2026-12-12T13:00:00.000Z",
        });
        assert.strictEqual(wkAfterLaterObs.status, "dismissed");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "times out hung verifiers (active and pending reconcile) and records timed_out telemetry without stalling the RSI loop",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);

        // 1. Active verifier step that hangs must time out, record timed_out telemetry, and keep the candidate waiting.
        const activeProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Tune memory staleness window (active verifier timeout)",
          hypothesis: "Lower staleness window to 18h.",
          targetArtifact: "policy:memory",
          changeSummary: "stalenessWindowHours -> 18",
          changePayload: { stalenessWindowHours: 18 },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: activeProp.id });
        const evalRes = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: activeProp.id,
          externalBaselineScore: 0.85,
          externalCandidateScore: 0.95,
        });
        assert.strictEqual(evalRes.improvement.holdoutPassed, true);

        const verifyFiber = yield* rsi
          .runImprovementVerification({
            botThreadId: BOT_A,
            improvementId: activeProp.id,
            timeoutMs: 2_000,
            verifierThreadId: VERIFIER_THREAD,
            verifierModel: "gpt-6.2-sol",
            run: () => Effect.never,
          })
          .pipe(Effect.forkChild);
        yield* SlowClock.adjust(Duration.seconds(3));
        const verifyResult = yield* Fiber.join(verifyFiber);

        assert.strictEqual(verifyResult.outcome.status, "timed_out");
        assert.strictEqual(verifyResult.improvement.stage, "evaluated");
        assert.strictEqual(verifyResult.improvement.verifierVerdict, "pending");
        assert.include(verifyResult.improvement.verifierNotes ?? "", "timed out");

        const activeTelemetry = yield* sql<{
          readonly trigger_kind: string;
          readonly outcome: string;
          readonly duration_ms: number;
        }>`
          SELECT trigger_kind, outcome, duration_ms
          FROM nuko_rsi_telemetry
          WHERE bot_thread_id = ${BOT_A} AND trigger_kind = 'rsi_verifier'
        `;
        assert.lengthOf(activeTelemetry, 1);
        assert.strictEqual(activeTelemetry[0]!.outcome, "timed_out");
        assert.isAtLeast(activeTelemetry[0]!.duration_ms, 2_000);

        // 2. Pending external verification stuck in `evaluated` past pendingVerificationTimeoutMs times out in reconcile().
        const pendingProp = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "memory",
          title: "Tune memory dedup threshold (pending reconcile timeout)",
          hypothesis: "Adjust dedupThreshold to 0.78.",
          targetArtifact: "policy:memory",
          changeSummary: "dedupThreshold -> 0.78",
          changePayload: { dedupThreshold: 0.78 },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: pendingProp.id });
        const pendingEval = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: pendingProp.id,
          externalBaselineScore: 0.85,
          externalCandidateScore: 0.96,
        });
        assert.strictEqual(pendingEval.improvement.stage, "evaluated");

        yield* SlowClock.adjust(Duration.hours(3));
        const reconciled = yield* rsi.reconcile();
        assert.strictEqual(reconciled.verifierTimedOut, 1);
        assert.strictEqual(reconciled.expired, 1);

        const snapAfter = yield* rsi.getBotSnapshot(BOT_A);
        const timedOutItem = snapAfter.improvements.find((i) => i.id === pendingProp.id);
        assert.strictEqual(timedOutItem?.stage, "evaluated");
        assert.strictEqual(timedOutItem?.verifierVerdict, "pending");
        assert.include(timedOutItem?.verifierNotes ?? "", "timed out");

        const allVerifierTelemetry = yield* sql<{ readonly outcome: string }>`
          SELECT outcome FROM nuko_rsi_telemetry
          WHERE bot_thread_id = ${BOT_A} AND trigger_kind = 'rsi_verifier'
        `;
        assert.lengthOf(allVerifierTelemetry, 2);
        assert.isTrue(allVerifierTelemetry.every((row) => row.outcome === "timed_out"));
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "asks about a learned rule only when the chief does, and applies, keeps, or rolls back on owner answer",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const chat = yield* NukoBotChat.NukoBotChat;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json, provider_instance_id
        ) VALUES (${BOT_A}, 'project:demo', 'Avery', 'opencode', 'full-access', 'default',
          '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
          '{"botConfig":{"enabled":true,"chief":true}}', 'opencode')`;
        const ask = ({ title }: { readonly title: string }) =>
          rsi.askAboutRules(BOT_A, [title]).pipe(Effect.map(({ questionId }) => questionId));
        const ruleIdea = Effect.fn("ruleIdea")(function* (cause: CorrectionCause) {
          const { title, rule, targetArtifact } = lessonFor(cause);
          yield* ensureCorrectionTables(sql);
          for (let index = 0; index < 8; index += 1)
            yield* rsi.recordOwnerCorrection({
              botThreadId: BOT_A,
              messageId: `${cause}-${index}`,
              cause,
              quote: "I already told you",
              saidAt: "2026-12-20T12:00:00.000Z",
            });
          return yield* rsi.proposeImprovement({
            botThreadId: BOT_A,
            domain: "behavior",
            title,
            hypothesis: rule,
            targetArtifact,
            changeSummary: rule,
            changePayload: { text: rule },
          });
        });

        // 1. A verified rule waits without a card until the chief asks once.
        const propA = yield* ruleIdea("asked_again");
        assert.isTrue(propA.requiresOwnerApproval);
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: propA.id });
        const evalA = yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: propA.id,
          externalBaselineScore: 0.8,
          externalCandidateScore: 0.95,
        });
        assert.strictEqual(evalA.improvement.holdoutPassed, true);

        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: propA.id,
          verifierThreadId: VERIFIER_THREAD,
          verifierModel: "gpt-6.2-sol",
          verdict: "approved",
          notes: "Verified independently.",
        });

        yield* rsi.reconcile();
        assert.lengthOf(yield* chat.openQuestions(BOT_A), 0);
        const firstCardId = yield* ask(propA);
        assert.include((yield* Effect.flip(ask(propA))).message, "has not answered the last card");
        yield* rsi.reconcile();
        const openAfterReconcile = yield* chat.openQuestions(BOT_A);
        assert.lengthOf(openAfterReconcile, 1);
        assert.strictEqual(openAfterReconcile[0]!.questionId, firstCardId);

        // 2. Owner approves (option 0) -> applies the candidate; repeated application is idempotent.
        const cardARecord = yield* chat.delivery.find(firstCardId);
        assert.isNotNull(cardARecord);
        const applied = yield* rsi.applyApprovalCardAnswer({
          kind: "approval",
          botThreadId: BOT_A,
          improvementId: propA.id,
          questionId: firstCardId,
          revision: 2,
          answer: { option: 0 },
        });
        assert.strictEqual(applied.status, "applied");
        const snapAdopted = yield* rsi.getBotSnapshot(BOT_A);
        assert.strictEqual(
          snapAdopted.improvements.find((i) => i.id === propA.id)?.stage,
          "adopted",
        );
        assert.isTrue(snapAdopted.behaviorPolicy.strategies.some((s) => s.id === propA.id));

        const repeatApply = yield* rsi.applyApprovalCardAnswer({
          kind: "approval",
          botThreadId: BOT_A,
          improvementId: propA.id,
          questionId: firstCardId,
          revision: 2,
          answer: { option: 0 },
        });
        assert.strictEqual(repeatApply.status, "already_settled");

        // 3. Explicit rollback approval card: dedupes while open, reopens cleanly after decline or dismissal, and rolls back on approval.
        const rollbackCard1Id = yield* rsi.requestRollbackApproval(
          BOT_A,
          propA.id,
          "First rollback check.",
        );
        assert.isNotNull(rollbackCard1Id);
        const dupRollbackCardId = yield* rsi.requestRollbackApproval(BOT_A, propA.id);
        assert.strictEqual(dupRollbackCardId, rollbackCard1Id);

        // Decline first rollback card ("Keep active") -> stays adopted, next request creates a fresh card.
        yield* chat.recordAnswer({
          threadId: BOT_A,
          questionId: rollbackCard1Id!,
          answer: { option: 1 },
          source: "web",
        });
        const kept = yield* rsi.applyApprovalCardAnswer({
          kind: "rollback",
          botThreadId: BOT_A,
          improvementId: propA.id,
          questionId: rollbackCard1Id!,
          revision: 2,
          answer: { option: 1 },
        });
        assert.strictEqual(kept.status, "kept_active");
        assert.strictEqual(
          (yield* rsi.getBotSnapshot(BOT_A)).improvements.find((i) => i.id === propA.id)?.stage,
          "adopted",
        );

        const rollbackCard2Id = yield* rsi.requestRollbackApproval(
          BOT_A,
          propA.id,
          "Second rollback check.",
        );
        assert.isNotNull(rollbackCard2Id);
        assert.notStrictEqual(rollbackCard2Id, rollbackCard1Id);

        // Dismiss second rollback card -> stays adopted, next request creates a third card.
        yield* chat.dismissQuestion({ threadId: BOT_A, questionId: rollbackCard2Id! });
        const rollbackDismissed = yield* rsi.dismissApprovalCard({
          kind: "rollback",
          botThreadId: BOT_A,
          improvementId: propA.id,
          questionId: rollbackCard2Id!,
          revision: 3,
        });
        assert.isFalse(rollbackDismissed.settled);
        assert.strictEqual(
          (yield* rsi.getBotSnapshot(BOT_A)).improvements.find((i) => i.id === propA.id)?.stage,
          "adopted",
        );

        const rollbackCard3Id = yield* rsi.requestRollbackApproval(
          BOT_A,
          propA.id,
          "Revert protected rule after testing.",
        );
        assert.isNotNull(rollbackCard3Id);
        assert.notStrictEqual(rollbackCard3Id, rollbackCard2Id);

        // Stale rollback card from rev 2 cannot roll back rev 4.
        const staleRollback = yield* rsi.applyApprovalCardAnswer({
          kind: "rollback",
          botThreadId: BOT_A,
          improvementId: propA.id,
          questionId: rollbackCard1Id!,
          revision: 2,
          answer: { option: 0 },
        });
        assert.strictEqual(staleRollback.status, "already_settled");

        // Owner approves rollbackCard3 before async delivery applies it: a retry must NOT bump revision or discard approval.
        yield* chat.recordAnswer({
          threadId: BOT_A,
          questionId: rollbackCard3Id!,
          answer: { option: 0 },
          source: "web",
        });
        const retryDuringPendingDelivery = yield* rsi.requestRollbackApproval(
          BOT_A,
          propA.id,
          "Retry while approved rollback is awaiting delivery.",
        );
        assert.strictEqual(retryDuringPendingDelivery, rollbackCard3Id);

        const rolled = yield* rsi.applyApprovalCardAnswer({
          kind: "rollback",
          botThreadId: BOT_A,
          improvementId: propA.id,
          questionId: rollbackCard3Id!,
          revision: 4,
          answer: { option: 0 },
        });
        assert.strictEqual(rolled.status, "rolled_back");
        const snapRolledBack = yield* rsi.getBotSnapshot(BOT_A);
        assert.strictEqual(
          snapRolledBack.improvements.find((i) => i.id === propA.id)?.stage,
          "rolled_back",
        );
        assert.isFalse(snapRolledBack.behaviorPolicy.strategies.some((s) => s.id === propA.id));

        // 4. Re-evaluation bumps approval revision so a stale answered card from rev 2 cannot carry over to rev 3.
        const propB = yield* ruleIdea("not_as_asked");
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: propB.id });
        yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: propB.id,
          externalBaselineScore: 0.85,
          externalCandidateScore: 0.92,
        });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: propB.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        const cardBRev2Id = yield* ask(propB);
        // Simulate Riley answering the rev 2 card right before a re-evaluation occurs.
        yield* chat.recordAnswer({
          threadId: BOT_A,
          questionId: cardBRev2Id,
          answer: { option: 0 },
          source: "web",
        });
        yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: propB.id,
          externalBaselineScore: 0.85,
          externalCandidateScore: 0.94,
        });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: propB.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        const cardBRev3Id = yield* ask(propB);
        assert.notStrictEqual(cardBRev3Id, cardBRev2Id);

        // Stale rev 2 card must NOT apply to rev 3 (neither directly nor via reconcile).
        const staleAttempt = yield* rsi.applyApprovalCardAnswer({
          kind: "approval",
          botThreadId: BOT_A,
          improvementId: propB.id,
          questionId: cardBRev2Id,
          revision: 2,
          answer: { option: 0 },
        });
        assert.strictEqual(staleAttempt.status, "already_settled");
        yield* rsi.reconcile();
        assert.strictEqual(
          (yield* rsi.getBotSnapshot(BOT_A)).improvements.find((i) => i.id === propB.id)?.stage,
          "verified",
        );

        // An unclear answer frees the rule, so the chief can ask again after clarifying.
        yield* chat.recordAnswer({
          threadId: BOT_A,
          questionId: cardBRev3Id,
          answer: { text: "Why does this touch guardrails?" },
          source: "web",
        });
        const unclear = yield* rsi.applyApprovalCardAnswer({
          kind: "approval",
          botThreadId: BOT_A,
          improvementId: propB.id,
          questionId: cardBRev3Id,
          revision: 3,
          answer: { text: "Why does this touch guardrails?" },
        });
        assert.strictEqual(unclear.status, "ambiguous");
        const cardBRev4Id = yield* ask(propB);
        assert.notStrictEqual(cardBRev4Id, cardBRev3Id);

        const approved = yield* rsi.applyApprovalCardAnswer({
          kind: "approval",
          botThreadId: BOT_A,
          improvementId: propB.id,
          questionId: cardBRev4Id,
          revision: 4,
          answer: { option: 0 },
        });
        assert.strictEqual(approved.status, "applied");

        // 5. Dismissing the card leaves the candidate waiting.
        const propC = yield* ruleIdea("stale_facts");
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: propC.id });
        yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: propC.id,
          externalBaselineScore: 0.85,
          externalCandidateScore: 0.91,
        });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: propC.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        const cardCId = yield* ask(propC);
        yield* chat.dismissQuestion({ threadId: BOT_A, questionId: cardCId });
        yield* rsi.reconcile();
        assert.strictEqual(
          (yield* rsi.getBotSnapshot(BOT_A)).improvements.find((i) => i.id === propC.id)?.stage,
          "verified",
        );

        // 6. A protected change is never on a card. The owner decides it in the panel.
        const propD = yield* rsi.proposeImprovement({
          botThreadId: BOT_A,
          domain: "meta_rsi",
          title: "Raise daily experiment USD budget",
          hypothesis: "More experiment headroom.",
          targetArtifact: "budget:dailyUsdBudget",
          changeSummary: "Raise dailyUsdBudget to $20.",
          changePayload: { dailyUsdBudget: 20 },
        });
        assert.strictEqual(propD.riskTier, "protected_control");
        yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: propD.id });
        yield* rsi.evaluateImprovement({
          botThreadId: BOT_A,
          improvementId: propD.id,
          externalBaselineScore: 0.85,
          externalCandidateScore: 0.92,
        });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_A,
          improvementId: propD.id,
          verifierThreadId: VERIFIER_THREAD,
          verdict: "approved",
        });
        assert.include((yield* Effect.flip(ask(propD))).message, "exact titles");
        const budgetOf = Effect.map(rsi.getBotSnapshot(BOT_A), (one) => one.budget.dailyUsdBudget);
        const beforeBudget = yield* budgetOf;
        yield* rsi.decideImprovement({
          botThreadId: BOT_A,
          improvementId: propD.id,
          decision: "approve",
        });
        assert.strictEqual(yield* budgetOf, 20);
        yield* rsi.rollbackImprovement(BOT_A, propD.id, "Restore prior budget", true);
        assert.strictEqual(yield* budgetOf, beforeBudget);
      }).pipe(
        Effect.provide(
          RsiService.layer.pipe(
            Layer.provideMerge(Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({}))),
            Layer.provideMerge(SqlitePersistence.layerMemory),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-rsi-approval-card-test-" }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
          ),
        ),
      ),
  );

  it.effect(
    "enforces active verifier run deadlines in production reconcile() without interrupting unrelated threads or being masked by queued follow-ups",
    () =>
      Effect.gen(function* () {
        const interrupted: Array<{ readonly threadId: ThreadId; readonly runId: RunId }> = [];
        const UNRELATED_THREAD = ThreadId.make("unrelated-child-thread");
        const verifierRunId = RunId.make("run-hung-verifier-1");
        const queuedFollowUpRunId = RunId.make("run-queued-followup-2");
        const unrelatedRunId = RunId.make("run-unrelated-work-1");
        const startedAt = yield* DateTime.now;
        const queuedLaterAt = DateTime.add(startedAt, { minutes: 10 });
        let currentImpId = "";

        const projectionsLayer = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          listAppOwnedChildThreadIds: () => Effect.succeed([UNRELATED_THREAD, VERIFIER_THREAD]),
          listGroupedWorkerIds: () => Effect.succeed([]),
          getThreadRecords: (threadId: ThreadId) => {
            if (threadId === UNRELATED_THREAD) {
              // Mentions the candidate ID casually in another task — must NEVER be bound or interrupted.
              return Effect.succeed({
                thread: {
                  id: UNRELATED_THREAD,
                  deletedAt: null,
                  modelSelection: { model: "gpt-6.2-sol" },
                },
                messages: [
                  {
                    id: "msg-unrelated-1",
                    role: "user",
                    text: `Please keep an eye on ${currentImpId} while refactoring docs.`,
                  },
                ],
                runs: [
                  {
                    id: unrelatedRunId,
                    userMessageId: "msg-unrelated-1",
                    status: "running",
                    requestedAt: startedAt,
                  },
                ],
              } as never);
            }
            if (threadId === VERIFIER_THREAD) {
              // Explicit verifier run (hung) followed by a newer queued follow-up run.
              return Effect.succeed({
                thread: {
                  id: VERIFIER_THREAD,
                  deletedAt: null,
                  modelSelection: { model: "gpt-6.2-sol" },
                },
                messages: [
                  {
                    id: "msg-verify-1",
                    role: "user",
                    text: `Independently review ${currentImpId} and emit RSI_VERIFY_APPROVE:${currentImpId} or RSI_VERIFY_REJECT:${currentImpId}.`,
                  },
                  {
                    id: "msg-followup-2",
                    role: "user",
                    text: "Any status update?",
                  },
                ],
                runs: [
                  {
                    id: verifierRunId,
                    userMessageId: "msg-verify-1",
                    status: "running",
                    requestedAt: startedAt,
                    startedAt,
                  },
                  {
                    id: queuedFollowUpRunId,
                    userMessageId: "msg-followup-2",
                    status: "queued",
                    requestedAt: queuedLaterAt,
                    startedAt: null,
                  },
                ],
              } as never);
            }
            return Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              messages: [],
              runs: [],
            } as never);
          },
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

        const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
          dispatch: (command: {
            readonly type: string;
            readonly threadId?: ThreadId;
            readonly runId?: RunId;
          }) => {
            if (command.type === "run.interrupt" && command.threadId && command.runId) {
              interrupted.push({ threadId: command.threadId, runId: command.runId });
            }
            return Effect.void;
          },
        } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

        yield* Effect.gen(function* () {
          const rsi = yield* RsiService.RsiService;
          const sql = yield* SqlClient.SqlClient;

          const prop = yield* rsi.proposeImprovement({
            botThreadId: BOT_A,
            domain: "memory",
            title: "Active production verifier timeout test",
            hypothesis: "Lower staleness window to 18h.",
            targetArtifact: "policy:memory",
            changeSummary: "stalenessWindowHours -> 18",
            changePayload: { stalenessWindowHours: 18 },
          });
          currentImpId = prop.id;
          yield* rsi.startExperiment({ botThreadId: BOT_A, improvementId: prop.id });
          yield* rsi.evaluateImprovement({
            botThreadId: BOT_A,
            improvementId: prop.id,
            externalBaselineScore: 0.85,
            externalCandidateScore: 0.95,
          });

          // Advance 11 minutes (> 10m default active verifier timeout, well below 2h pending cap).
          yield* SlowClock.adjust(Duration.minutes(11));
          const rec = yield* rsi.reconcile();
          assert.strictEqual(rec.verifierTimedOut, 1);
          assert.deepStrictEqual(interrupted, [
            { threadId: VERIFIER_THREAD, runId: verifierRunId },
          ]);

          const snap = yield* rsi.getBotSnapshot(BOT_A);
          const item = snap.improvements.find((i) => i.id === prop.id);
          assert.strictEqual(item?.stage, "evaluated");
          assert.strictEqual(item?.verifierVerdict, "pending");
          assert.strictEqual(item?.verifierThreadId, null);

          const tel = yield* sql<{ readonly outcome: string; readonly trigger_kind: string }>`
            SELECT outcome, trigger_kind FROM nuko_rsi_telemetry
            WHERE bot_thread_id = ${BOT_A} AND trigger_kind = 'rsi_verifier'
          `;
          assert.lengthOf(tel, 1);
          assert.strictEqual(tel[0]!.outcome, "timed_out");
          // Synthetic verifier rows must NOT inflate real-turn telemetry counts.
          assert.strictEqual(snap.telemetry.totalTurns, 0);
        }).pipe(
          Effect.provide(
            RsiService.layer.pipe(
              Layer.provideMerge(SqlitePersistence.layerMemory),
              Layer.provide(projectionsLayer),
              Layer.provide(threadsLayer),
            ),
          ),
        );
      }),
  );
});
