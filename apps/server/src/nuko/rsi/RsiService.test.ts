import { DEFAULT_RSI_MEMORY_POLICY, ProjectId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as RsiService from "./RsiService.ts";
import {
  encodeRsiJson,
  ensureRsiTables,
  recordTelemetryRow,
  savePolicyCheckpoint,
} from "./store.ts";

const makeTestLayer = () =>
  RsiService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const BOT_A = ThreadId.make("bot-rsi-alpha");
const BOT_B = ThreadId.make("bot-rsi-beta");
const VERIFIER_THREAD = ThreadId.make("verifier-thread-1");
const PROJ_1 = ProjectId.make("proj-core");

describe("RsiService persistent lifecycle", () => {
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

        // S10: descriptive hypothesis target cannot be adopted directly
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
        yield* rsi.evaluateImprovement({ botThreadId: BOT_A, improvementId: hyp.id });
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
        yield* rsi.evaluateImprovement({ botThreadId: BOT_A, improvementId: secondMem.id });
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

        yield* TestClock.adjust(Duration.hours(26));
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

        // Ping-pong breaker respects hourly budget
        yield* rsi.updateBudget(BOT_A, { maxBotPingPongPerHour: 2 });
        assert.isTrue((yield* rsi.checkBotPingPong(BOT_A, BOT_B)).allowed);
        assert.isTrue((yield* rsi.checkBotPingPong(BOT_A, BOT_B)).allowed);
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
          yield* rsi.evaluateImprovement({ botThreadId: BOT_A, improvementId: prop.id });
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
        yield* TestClock.adjust(Duration.minutes(5));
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
            "Run a nightly read-only sweep of completed worker threads with no merged PR.\nBasis: Catch unshipped work before Julio notices.",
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
        assert.isAtLeast(
          snap1.evaluations.filter((e) => e.improvementId === safeHyp.id).length,
          2,
        );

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
          changeSummary: "maxIdeas -> 2",
          changePayload: { maxIdeas: 2 },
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
});
