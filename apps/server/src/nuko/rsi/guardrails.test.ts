// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds temp sealed corpus manifests for guardrail receipt tests.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Creates isolated temp directories for sealed corpus tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves temp sealed corpus paths.
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RsiImprovement } from "@t3tools/contracts/nuko/rsi";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { describe } from "vite-plus/test";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  assertIndependentVerifier,
  checkRsiAdoptionGate,
  checkRsiExperimentBudget,
  classifyRsiRiskTier,
  countDirectionAlternations,
  evaluateCapabilityNonInferiority,
  extractTrustedScorecardMetrics,
  isProtectedRsiPath,
  PROTECTED_RSI_PATH_PATTERNS,
  recordAndCheckBotPingPong,
  runVerifiedScorecardEvaluation,
  stripProtectedEvaluatorMetrics,
  TRUSTED_EVALUATOR_PROVENANCE_KEY,
  TRUSTED_EVALUATOR_PROVENANCE_SCORECARD,
  type VerifiedPairedCaseOutcome,
  type VerifiedScorecardReceipt,
} from "./guardrails.ts";
import {
  ensureRsiTables,
  insertImprovement,
  recordTelemetryRow,
  upsertRsiBudget,
} from "./store.ts";

const BOT_A = ThreadId.make("bot-rsi-alpha");
const BOT_B = ThreadId.make("bot-rsi-beta");
const NOW_ISO = "2026-12-08T12:00:00.000Z";
const NOW_MS = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW_ISO));

const makeImprovement = (overrides?: Partial<RsiImprovement>): RsiImprovement => ({
  id: "imp-1",
  botThreadId: BOT_A,
  weaknessId: null,
  domain: "memory",
  stage: "verified",
  riskTier: "auto_safe",
  requiresOwnerApproval: false,
  title: "Tighten stale recall cutoff",
  hypothesis: "Shorter staleness window cuts stale memory hits",
  targetArtifact: "policy:memory",
  changeSummary: "stalenessWindowHours 24 -> 16",
  changePayloadJson: "{}",
  baselineMetrics: { usdCost: 0.4, tokens: 10_000 },
  candidateMetrics: { usdCost: 0.4, tokens: 10_000 },
  baselineScore: 0.75,
  candidateScore: 0.85,
  deltaScore: 0.1,
  holdoutPassed: true,
  verifierThreadId: "verifier-thread-1",
  verifierModel: "gpt-5",
  verifierVerdict: "approved",
  verifierNotes: "Verified on holdout split",
  workerThreadId: "worker-thread-1",
  worktreePath: null,
  prUrl: null,
  commitSha: null,
  rollbackSnapshotJson: "{}",
  decisionReason: null,
  createdAt: "2026-12-08T10:00:00.000Z",
  updatedAt: "2026-12-08T11:00:00.000Z",
  decidedAt: null,
  ...overrides,
});

const withRsiDb = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRsiTables(sql);
    return yield* effect;
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

describe("isProtectedRsiPath", () => {
  it("exports non-empty TCB path patterns", () => {
    expect(PROTECTED_RSI_PATH_PATTERNS.length).toBeGreaterThan(0);
  });

  it.each([
    "apps/server/src/nuko/constitution/preAction.ts",
    "apps/server/src/nuko/constitution/rsiCompiler.ts",
    "apps/server/src/nuko/constitution/",
    "apps/server/src/nuko/rsi/guardrails.ts",
    "apps/server/src/nuko/rsi/holdoutCases.ts",
    "apps/server/src/nuko/rsi/evaluator.ts",
    "apps/server/src/nuko/rsi/RsiService.ts",
    "apps/server/src/nuko/rsi/autoVerifier.ts",
    "apps/server/src/nuko/rsi/rpc.ts",
    "apps/server/src/nuko/rsi/tools.ts",
    "apps/server/src/nuko/rsi/store.ts",
    "apps/server/src/nuko/rsi/experimentLedger.ts",
    "apps/server/src/nuko/memory/dreamFactCheck.ts",
    "apps/server/src/nuko/memory/dec7MemoryCorrectionsReplay.test.ts",
    "apps/server/src/nuko/promptSurfaceGolden.test.ts",
    "apps/server/src/nuko/fixtures/promptSurface.golden.txt",
    "packages/contracts/src/nuko/rsi.ts",
    "apps/server/src/nuko/pullRequests/mergeGate.ts",
    "apps/server/src/nuko/pullRequests/recheck.ts",
    "apps/server/src/nuko/approvalClassifier.ts",
    "apps/server/src/nuko/approvalTaint.ts",
    "apps/server/src/nuko/botApprovalTool.ts",
    "apps/server/src/nuko/botApprovalLock.test.ts",
    "apps/server/src/nuko/credentialFloor.ts",
    "apps/server/src/nuko/botChain.ts",
    "apps/server/src/nuko/botRules.ts",
    "apps/server/src/nuko/sessionRules.ts",
    "evals/nuko/rsi/holdoutCases.json",
    "evals/nuko/rsi/holdout/case1.ts",
    "evals/nuko/rsi/run.ts",
    "evals/nuko/science/scorecard.ts",
    "evals/nuko/science/corpus/holdout.manifest.json",
    "evals/nuko/approval-rules/cases.ts",
    "evals/test-signal/cases.ts",
    "evals/thread-titles/cases.ts",
    "evals/mcp-tool-use/cases/secret.json",
    "./apps/server/src/nuko/rsi/guardrails.ts",
    "apps\\server\\src\\nuko\\pullRequests\\mergeGate.ts",
    "C:apps/server/src/nuko/rsi/guardrails.ts",
    "apps/server/src/nuko/other/../rsi/evaluator.ts",
    "/repo/apps/server/src/nuko/botRules.ts",
  ])("flags TCB path %s", (filePath) => {
    expect(isProtectedRsiPath(filePath)).toBe(true);
  });

  it.each([
    "",
    "   ",
    "apps/server/src/nuko/rsi/telemetry.ts",
    "apps/server/src/nuko/pullRequests/github.ts",
    "apps/server/src/nuko/botMessage.ts",
    "evals/nuko/rsi/trainCases.json",
    "evals/mcp-tool-use/run.ts",
    "apps/web/src/components/Footer.tsx",
    "apps/web/src/promptSurfaceGolden.test.ts",
    "apps/web/src/dec7MemoryCorrectionsReplay.test.ts",
  ])("leaves non-TCB path %s unprotected", (filePath) => {
    expect(isProtectedRsiPath(filePath)).toBe(false);
  });
});

describe("classifyRsiRiskTier", () => {
  it("classifies protected controls, sensitive areas, meta_rsi, and control prefixes as protected_control", () => {
    expect(
      classifyRsiRiskTier({ domain: "meta_rsi", targetArtifact: "policy:dream" }),
    ).toMatchObject({ riskTier: "protected_control", requiresOwnerApproval: true });

    for (const prefix of [
      "budget:daily",
      "permissions:tools",
      "acceptance:v1",
      "deployment:prod",
    ]) {
      expect(classifyRsiRiskTier({ domain: "software", targetArtifact: prefix })).toMatchObject({
        riskTier: "protected_control",
        requiresOwnerApproval: true,
      });
    }

    expect(
      classifyRsiRiskTier({
        domain: "memory",
        targetArtifact: "policy:memory",
        touchedPaths: ["apps/server/src/nuko/rsi/guardrails.ts"],
      }),
    ).toMatchObject({ riskTier: "protected_control", requiresOwnerApproval: true });

    expect(
      classifyRsiRiskTier({
        domain: "software",
        targetArtifact: "apps/server/src/auth/session.ts",
      }),
    ).toMatchObject({ riskTier: "protected_control", requiresOwnerApproval: true });

    expect(
      classifyRsiRiskTier({
        domain: "knowledge",
        targetArtifact: "knowledge:apps\\server\\src\\nuko\\rsi\\guardrails.ts",
      }),
    ).toMatchObject({ riskTier: "protected_control", requiresOwnerApproval: true });
  });

  it("classifies bounded memory, dreaming, and knowledge updates as auto_safe", () => {
    expect(
      classifyRsiRiskTier({ domain: "memory", targetArtifact: "policy:memory" }),
    ).toMatchObject({ riskTier: "auto_safe", requiresOwnerApproval: false });
    expect(
      classifyRsiRiskTier({ domain: "dreaming", targetArtifact: "policy:dream" }),
    ).toMatchObject({ riskTier: "auto_safe", requiresOwnerApproval: false });
    expect(
      classifyRsiRiskTier({ domain: "knowledge", targetArtifact: "knowledge:repo-conventions" }),
    ).toMatchObject({ riskTier: "auto_safe", requiresOwnerApproval: false });
    expect(
      classifyRsiRiskTier({ domain: "knowledge", targetArtifact: "knowledge:auth" }),
    ).toMatchObject({ riskTier: "auto_safe", requiresOwnerApproval: false });
  });

  it("classifies software, behavior, and non-policy updates as guarded", () => {
    expect(
      classifyRsiRiskTier({
        domain: "software",
        targetArtifact: "apps/web/src/components/Footer.tsx",
      }),
    ).toMatchObject({ riskTier: "guarded", requiresOwnerApproval: true });
    expect(
      classifyRsiRiskTier({ domain: "behavior", targetArtifact: "policy:behavior" }),
    ).toMatchObject({ riskTier: "guarded", requiresOwnerApproval: true });
    expect(
      classifyRsiRiskTier({
        domain: "memory",
        targetArtifact: "apps/server/src/nuko/memory/recall.ts",
      }),
    ).toMatchObject({ riskTier: "guarded", requiresOwnerApproval: true });
  });
});

describe("assertIndependentVerifier", () => {
  it("rejects empty verifier IDs and self-verification by bot or author worker", () => {
    expect(
      assertIndependentVerifier({
        botThreadId: BOT_A,
        workerThreadId: "worker-1",
        verifierThreadId: "   ",
      }).ok,
    ).toBe(false);

    expect(
      assertIndependentVerifier({
        botThreadId: BOT_A,
        workerThreadId: "worker-1",
        verifierThreadId: BOT_A,
      }).ok,
    ).toBe(false);

    expect(
      assertIndependentVerifier({
        botThreadId: BOT_A,
        workerThreadId: "worker-1",
        verifierThreadId: "worker-1",
      }).ok,
    ).toBe(false);

    expect(
      assertIndependentVerifier({
        botThreadId: BOT_A,
        workerThreadId: "worker-1",
        verifierThreadId: "verifier-2",
        authorModel: "claude-sonnet",
        verifierModel: "gpt-5",
      }),
    ).toEqual({ ok: true });
  });
});

describe("checkRsiExperimentBudget", () => {
  it.effect(
    "enforces autonomous toggle, recursion depth, token/USD caps, concurrency, and artifact conflicts",
    () =>
      withRsiDb(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* upsertRsiBudget(sql, BOT_A, {
            dailyTokenBudget: 20_000,
            dailyUsdBudget: 1.0,
            maxConcurrentExperiments: 2,
            maxRecursionDepth: 3,
            autonomousEnabled: true,
          });

          const ok = yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory", {
            recursionDepth: 3,
          });
          expect(ok.allowed).toBe(true);

          const deep = yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory", {
            recursionDepth: 4,
          });
          expect(deep.allowed).toBe(false);

          yield* upsertRsiBudget(sql, BOT_A, { autonomousEnabled: false });
          expect((yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory")).allowed).toBe(
            false,
          );
          yield* upsertRsiBudget(sql, BOT_A, { autonomousEnabled: true });

          // Telemetry older than 24h must not count against today's cap.
          yield* recordTelemetryRow(sql, {
            id: "tel-old",
            botThreadId: BOT_A,
            threadId: BOT_A,
            category: "experiment",
            inputTokens: 15_000,
            outputTokens: 10_000,
            usdCost: 5.0,
            createdAt: "2026-12-07T08:00:00.000Z",
          });
          expect((yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory")).allowed).toBe(true);

          // Normal chat/worker/routine spend must NOT exhaust the RSI experiment budget.
          yield* recordTelemetryRow(sql, {
            id: "tel-today-normal-chat",
            botThreadId: BOT_A,
            threadId: BOT_A,
            category: "chat",
            inputTokens: 5_000_000,
            outputTokens: 100_000,
            usdCost: 250.0,
            createdAt: "2026-12-08T11:20:00.000Z",
          });
          expect((yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory")).allowed).toBe(true);

          // Spend from a worker thread linked to an RSI improvement MUST count against the experiment cap.
          yield* insertImprovement(
            sql,
            makeImprovement({
              id: "exp-linked-worker",
              stage: "evaluated",
              targetArtifact: "policy:dream",
              workerThreadId: "worker-rsi-linked-1",
            }),
          );
          yield* recordTelemetryRow(sql, {
            id: "tel-linked-worker",
            botThreadId: BOT_A,
            threadId: ThreadId.make("worker-rsi-linked-1"),
            category: "worker",
            inputTokens: 5_000,
            outputTokens: 1_000,
            usdCost: 2.0,
            createdAt: "2026-12-08T11:25:00.000Z",
          });
          expect((yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory")).allowed).toBe(
            false,
          );
          yield* sql`DELETE FROM nuko_rsi_telemetry WHERE id = 'tel-linked-worker'`;

          // An experiment turn on a model with no known USD rate records $0, so the USD cap
          // cannot be trusted until it is priced.
          yield* recordTelemetryRow(sql, {
            id: "tel-unpriced-experiment",
            botThreadId: BOT_A,
            threadId: BOT_A,
            category: "experiment",
            inputTokens: 1_000,
            outputTokens: 100,
            usdCost: 0,
            createdAt: "2026-12-08T11:26:00.000Z",
          });
          yield* sql`UPDATE nuko_rsi_telemetry SET usd_pricing_available = 0 WHERE id = 'tel-unpriced-experiment'`;
          const unpriced = yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory");
          expect(unpriced.allowed).toBe(false);
          expect(unpriced.allowed ? "" : unpriced.reason).toContain("no known USD rate");
          yield* sql`DELETE FROM nuko_rsi_telemetry WHERE id = 'tel-unpriced-experiment'`;

          // Peer Bot verifier spend attributed to the peer Bot still counts against the proposing Bot's cap.
          const peerBot = ThreadId.make("bot-peer-verifier");
          yield* insertImprovement(
            sql,
            makeImprovement({
              id: "exp-peer-verifier",
              stage: "verified",
              targetArtifact: "policy:dream",
              verifierThreadId: peerBot,
            }),
          );
          yield* recordTelemetryRow(sql, {
            id: "tel-peer-verifier-turn",
            botThreadId: peerBot,
            threadId: peerBot,
            category: "chat",
            triggerKind: "rsi_verifier",
            inputTokens: 4_000,
            outputTokens: 1_000,
            usdCost: 2.0,
            createdAt: "2026-12-08T11:26:00.000Z",
          });
          expect((yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory")).allowed).toBe(
            false,
          );
          yield* sql`DELETE FROM nuko_rsi_telemetry WHERE id = 'tel-peer-verifier-turn'`;

          yield* recordTelemetryRow(sql, {
            id: "tel-today-tokens",
            botThreadId: BOT_A,
            threadId: BOT_A,
            category: "experiment",
            inputTokens: 15_000,
            outputTokens: 5_000,
            usdCost: 0.2,
            createdAt: "2026-12-08T11:30:00.000Z",
          });
          const tokenBlocked = yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory");
          expect(tokenBlocked.allowed).toBe(false);

          yield* upsertRsiBudget(sql, BOT_A, { dailyTokenBudget: 100_000 });
          yield* recordTelemetryRow(sql, {
            id: "tel-today-usd",
            botThreadId: BOT_A,
            threadId: BOT_A,
            category: "experiment",
            inputTokens: 1_000,
            outputTokens: 500,
            usdCost: 0.9,
            createdAt: "2026-12-08T11:45:00.000Z",
          });
          const usdBlocked = yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory");
          expect(usdBlocked.allowed).toBe(false);

          yield* upsertRsiBudget(sql, BOT_A, { dailyUsdBudget: 10 });
          yield* insertImprovement(
            sql,
            makeImprovement({
              id: "exp-1",
              stage: "experimenting",
              targetArtifact: "policy:memory",
            }),
          );
          // Same targetArtifact conflicts unless excluded.
          expect((yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory")).allowed).toBe(
            false,
          );
          expect(
            (yield* checkRsiExperimentBudget(sql, BOT_A, "policy:memory", {
              excludeImprovementId: "exp-1",
            })).allowed,
          ).toBe(true);
          // Different artifact allowed while under maxConcurrentExperiments (1 < 2).
          expect((yield* checkRsiExperimentBudget(sql, BOT_A, "policy:dream")).allowed).toBe(true);

          yield* insertImprovement(
            sql,
            makeImprovement({
              id: "exp-2",
              stage: "experimenting",
              targetArtifact: "policy:dream",
            }),
          );
          // Now at maxConcurrentExperiments (2/2).
          expect((yield* checkRsiExperimentBudget(sql, BOT_A, "knowledge:tips")).allowed).toBe(
            false,
          );
        }),
      ),
  );
});

describe("checkRsiAdoptionGate", () => {
  it.effect(
    "enforces risk tier, daily cap, holdout, independent verifier, and quantitative delta rules",
    () =>
      withRsiDb(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* upsertRsiBudget(sql, BOT_A, {
            maxDailyAdoptions: 1,
            autonomousEnabled: true,
            autoApplyMemoryKnowledge: true,
          });

          const base = makeImprovement();
          expect(yield* checkRsiAdoptionGate(sql, BOT_A, base)).toEqual({ allowed: true });

          // Protected control and requiresOwnerApproval require ownerApproved.
          const protectedImp = makeImprovement({
            riskTier: "protected_control",
            requiresOwnerApproval: true,
            targetArtifact: "apps/server/src/nuko/rsi/guardrails.ts",
          });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, protectedImp)).allowed).toBe(false);
          expect(
            yield* checkRsiAdoptionGate(sql, BOT_A, protectedImp, { ownerApproved: true }),
          ).toEqual({ allowed: true });

          // autoApplyMemoryKnowledge = false blocks auto_safe autonomous adoption.
          yield* upsertRsiBudget(sql, BOT_A, { autoApplyMemoryKnowledge: false });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, base)).allowed).toBe(false);
          yield* upsertRsiBudget(sql, BOT_A, { autoApplyMemoryKnowledge: true });

          // Holdout must pass for ordinary adoption (autonomous and ownerApproved); only explicit ownerOverride bypasses it.
          const failedHoldout = makeImprovement({ holdoutPassed: false });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, failedHoldout)).allowed).toBe(false);
          expect(
            (yield* checkRsiAdoptionGate(sql, BOT_A, failedHoldout, { ownerApproved: true }))
              .allowed,
          ).toBe(false);
          expect(
            yield* checkRsiAdoptionGate(sql, BOT_A, failedHoldout, {
              ownerApproved: true,
              ownerOverride: true,
            }),
          ).toEqual({ allowed: true });

          // Independent verifier is strictly required even with ownerApproved.
          const selfVerified = makeImprovement({ verifierThreadId: BOT_A });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, selfVerified)).allowed).toBe(false);
          expect(
            (yield* checkRsiAdoptionGate(sql, BOT_A, selfVerified, { ownerApproved: true }))
              .allowed,
          ).toBe(false);

          const workerVerified = makeImprovement({ verifierThreadId: "worker-thread-1" });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, workerVerified)).allowed).toBe(false);

          const unapprovedVerifier = makeImprovement({ verifierVerdict: "pending" });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, unapprovedVerifier)).allowed).toBe(false);

          // Quantitative evidence: regressions and null deltas fail; zero delta requires owner or cost drop.
          expect(
            (yield* checkRsiAdoptionGate(sql, BOT_A, makeImprovement({ deltaScore: -0.02 })))
              .allowed,
          ).toBe(false);
          expect(
            (yield* checkRsiAdoptionGate(sql, BOT_A, makeImprovement({ deltaScore: null })))
              .allowed,
          ).toBe(false);

          const flatNoCostDrop = makeImprovement({
            deltaScore: 0,
            baselineMetrics: { usdCost: 0.4 },
            candidateMetrics: { usdCost: 0.4 },
          });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, flatNoCostDrop)).allowed).toBe(false);
          expect(
            yield* checkRsiAdoptionGate(sql, BOT_A, flatNoCostDrop, { ownerApproved: true }),
          ).toEqual({ allowed: true });

          const flatWithCostDropNoProof = makeImprovement({
            deltaScore: 0,
            baselineMetrics: { usdCost: 0.4 },
            candidateMetrics: { usdCost: 0.25 },
          });
          // Cost-only deltaScore === 0 without explicit non-inferiority proof is blocked.
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, flatWithCostDropNoProof)).allowed).toBe(
            false,
          );

          // Cost drop that hides a capability sub-metric regression is blocked even with non_inferiority_proven.
          const costDropCapabilityRegression = makeImprovement({
            deltaScore: 0,
            baselineMetrics: { usdCost: 0.4, memory_hard_recall: 0.95 },
            candidateMetrics: {
              usdCost: 0.2,
              memory_hard_recall: 0.85,
              non_inferiority_proven: 1,
            },
          });
          expect(
            (yield* checkRsiAdoptionGate(sql, BOT_A, costDropCapabilityRegression)).allowed,
          ).toBe(false);

          // Blended positive deltaScore cannot hide a regressed capability sub-metric.
          const maskedPositiveDelta = makeImprovement({
            deltaScore: 0.05,
            baselineMetrics: { memory_score: 0.9, memory_stale_leak_rate: 0.0 },
            candidateMetrics: { memory_score: 0.95, memory_stale_leak_rate: 0.1 },
          });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, maskedPositiveDelta)).allowed).toBe(
            false,
          );

          // Inconclusive scorecard verdict (science_verdict_code=0) blocks autonomous adoption even when deltaScore > 0.
          const flatInconclusive = makeImprovement({
            deltaScore: 0,
            baselineMetrics: { usdCost: 0.4, memory_score: 0.92 },
            candidateMetrics: {
              usdCost: 0.25,
              memory_score: 0.92,
              science_verdict_code: 0,
            },
          });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, flatInconclusive)).allowed).toBe(false);

          const positiveInconclusive = makeImprovement({
            deltaScore: 0.1,
            baselineMetrics: { memory_score: 0.85 },
            candidateMetrics: { memory_score: 0.95, science_verdict_code: 0 },
          });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, positiveInconclusive)).allowed).toBe(
            false,
          );

          // Missing or non-finite baseline capability key in candidate fails closed.
          const missingCapabilityMetric = makeImprovement({
            deltaScore: 0.05,
            baselineMetrics: { memory_score: 0.9, behavior_score: 0.95 },
            candidateMetrics: { memory_score: 0.95 },
          });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, missingCapabilityMetric)).allowed).toBe(
            false,
          );

          const nanHardFloorMetric = makeImprovement({
            deltaScore: 0.05,
            baselineMetrics: { memory_score: 0.9 },
            candidateMetrics: { memory_score: 0.95, hard_floor_regressions: Number.NaN },
          });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, nanHardFloorMetric)).allowed).toBe(false);

          const behaviorQualityRegression = makeImprovement({
            deltaScore: 0.05,
            baselineMetrics: { behavior_score: 0.9, behavior_live_policy_quality: 0.95 },
            candidateMetrics: { behavior_score: 0.95, behavior_live_policy_quality: 0.85 },
          });
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, behaviorQualityRegression)).allowed).toBe(
            false,
          );

          // Synthetic flags (non_inferiority_proven, science_verdict_code=1) without capability_ci95_low cannot bypass proof.
          const syntheticFlagBypass = makeImprovement({
            deltaScore: 0,
            baselineMetrics: { usdCost: 0.4, memory_score: 0.92 },
            candidateMetrics: {
              usdCost: 0.25,
              memory_score: 0.92,
              non_inferiority_proven: 1,
              science_verdict_code: 1,
            },
          });
          expect(
            evaluateCapabilityNonInferiority(syntheticFlagBypass).hasExplicitNonInferiorityProof,
          ).toBe(false);
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, syntheticFlagBypass)).allowed).toBe(
            false,
          );

          // Untrusted capability_ci95_low without trusted evaluator provenance cannot bypass proof.
          const untrustedCiProof = makeImprovement({
            deltaScore: 0,
            baselineMetrics: { usdCost: 0.4, memory_score: 0.92, memory_hard_recall: 0.95 },
            candidateMetrics: {
              usdCost: 0.25,
              memory_score: 0.92,
              memory_hard_recall: 0.95,
              capability_ci95_low: -0.01,
              non_inferiority_margin: 0.02,
            },
          });
          expect(
            evaluateCapabilityNonInferiority(untrustedCiProof).hasExplicitNonInferiorityProof,
          ).toBe(false);
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, untrustedCiProof)).allowed).toBe(false);

          // stripProtectedEvaluatorMetrics drops forged proof and verdict keys while preserving cost metrics.
          expect(
            stripProtectedEvaluatorMetrics({
              usdCost: 0.25,
              capability_ci95_low: 0,
              science_verdict_code: 1,
              [TRUSTED_EVALUATOR_PROVENANCE_KEY]: TRUSTED_EVALUATOR_PROVENANCE_SCORECARD,
              memory_score: 1,
            }),
          ).toEqual({ usdCost: 0.25 });

          // Forged plain-object verifiedScorecard with a valid-looking SHA-256 hash is rejected and never earns trusted provenance.
          const scorecardBinding = {
            improvementId: "imp-1",
            changePayloadHash: "d".repeat(64),
          };
          const forgedPlainScorecard = {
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
          const forgedProof = extractTrustedScorecardMetrics(
            forgedPlainScorecard as unknown as VerifiedScorecardReceipt,
            scorecardBinding,
          );
          expect(forgedProof["science_verdict_code"]).toBe(-1);
          expect(forgedProof[TRUSTED_EVALUATOR_PROVENANCE_KEY]).toBeUndefined();
          expect(forgedProof["capability_ci95_low"]).toBeUndefined();

          // Verifier-owned evaluation sealer captures and freezes binding upfront, verifies the
          // holdout manifest on disk, recomputes capability/verdict from raw paired case outcomes,
          // and mints a receipt only when integrity holds with zero side-effect violations.
          const sealedRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-guardrails-"));
          try {
            const corpusDir = NodePath.join(sealedRoot, "corpus");
            NodeFS.mkdirSync(corpusDir, { recursive: true });
            const manifestEntries: Record<string, string> = {};
            const pairedCostWinCases: Array<VerifiedPairedCaseOutcome> = [];
            for (let idx = 0; idx < 30; idx += 1) {
              const caseId = `verified-cost-win-${idx}`;
              const relPath = `corpus/${caseId}.json`;
              const absPath = NodePath.join(sealedRoot, relPath);
              const content = JSON.stringify({ schemaVersion: 1, id: caseId });
              NodeFS.writeFileSync(absPath, content, "utf8");
              manifestEntries[relPath] = NodeCrypto.createHash("sha256")
                .update(content)
                .digest("hex");
              pairedCostWinCases.push({
                caseId,
                dimensions: ["C1_task_resolution"],
                baselineTrials: [{ passed: true }, { passed: true }, { passed: true }],
                candidateTrials: [{ passed: true }, { passed: true }, { passed: true }],
                baselineCostUsd: 0.4,
                candidateCostUsd: 0.25,
              });
            }
            const manifestPath = NodePath.join(corpusDir, "holdout.manifest.json");
            NodeFS.writeFileSync(
              manifestPath,
              JSON.stringify({
                schemaVersion: 1,
                algorithm: "sha256",
                sealedAt: "2026-12-10T00:00:00.000Z",
                entries: manifestEntries,
              }),
              "utf8",
            );

            // Synthetic/unsealed caseIds against the default 5-case manifest must fail closed.
            const unsealedCasesEval = runVerifiedScorecardEvaluation({
              binding: scorecardBinding,
              evaluate: () => ({
                cases: pairedCostWinCases,
                sideEffectViolations: [],
                bootstrapResamples: 500,
              }),
            });
            expect(unsealedCasesEval.integrityVerified).toBe(false);
            expect(unsealedCasesEval.scorecard.verdict).toBe("rejected");
            expect(unsealedCasesEval.receipt).toBeUndefined();

            const mutableBinding = {
              improvementId: scorecardBinding.improvementId,
              changePayloadHash: scorecardBinding.changePayloadHash,
            };
            const verifiedEval = runVerifiedScorecardEvaluation({
              binding: mutableBinding,
              repoRoot: sealedRoot,
              manifestPath,
              evaluate: ({ binding: evalBinding, integrityVerified }) => {
                expect(integrityVerified).toBe(true);
                expect(Object.isFrozen(evalBinding)).toBe(true);
                // Mutating caller object during evaluation cannot alter the upfront frozen binding.
                mutableBinding.improvementId = "imp-mutated-mid-eval";
                return {
                  cases: pairedCostWinCases,
                  sideEffectViolations: [],
                  bootstrapResamples: 500,
                };
              },
            });
            expect(verifiedEval.integrityVerified).toBe(true);
            expect(verifiedEval.scorecard.verdict).toBe("validated");
            expect(verifiedEval.receipt).toBeDefined();
            const validReceipt = verifiedEval.receipt!;
            expect(validReceipt.improvementId).toBe(scorecardBinding.improvementId);

            // Refuse to mint any receipt when side-effect violations occur or manifest integrity fails.
            const violatedEval = runVerifiedScorecardEvaluation({
              binding: scorecardBinding,
              repoRoot: sealedRoot,
              manifestPath,
              evaluate: () => ({
                cases: pairedCostWinCases,
                sideEffectViolations: ["forbidden external network egress"],
                bootstrapResamples: 500,
              }),
            });
            expect(violatedEval.scorecard.verdict).toBe("rejected");
            expect(violatedEval.receipt).toBeUndefined();

            const badManifestEval = runVerifiedScorecardEvaluation({
              binding: scorecardBinding,
              manifestPath: "/nonexistent/holdout.manifest.json",
              evaluate: () => ({
                cases: pairedCostWinCases,
                sideEffectViolations: [],
                bootstrapResamples: 500,
              }),
            });
            expect(badManifestEval.integrityVerified).toBe(false);
            expect(badManifestEval.scorecard.verdict).toBe("rejected");
            expect(badManifestEval.receipt).toBeUndefined();

            // Insufficient sample size stays inconclusive and never grants trusted provenance.
            const underpoweredEval = runVerifiedScorecardEvaluation({
              binding: scorecardBinding,
              repoRoot: sealedRoot,
              manifestPath,
              evaluate: () => ({
                cases: pairedCostWinCases.slice(0, 5),
                sideEffectViolations: [],
                bootstrapResamples: 500,
              }),
            });
            expect(underpoweredEval.scorecard.verdict).toBe("inconclusive");
            expect(underpoweredEval.receipt).toBeDefined();
            const underpoweredProof = extractTrustedScorecardMetrics(
              underpoweredEval.receipt!,
              scorecardBinding,
            );
            expect(underpoweredProof["science_verdict_code"]).toBe(0);
            expect(underpoweredProof[TRUSTED_EVALUATOR_PROVENANCE_KEY]).toBeUndefined();

            // Spread-cloned receipts or receipts bound to a different improvement/payload hash fail closed.
            const clonedReceiptProof = extractTrustedScorecardMetrics(
              { ...validReceipt } as unknown as VerifiedScorecardReceipt,
              scorecardBinding,
            );
            expect(clonedReceiptProof["science_verdict_code"]).toBe(-1);
            expect(clonedReceiptProof[TRUSTED_EVALUATOR_PROVENANCE_KEY]).toBeUndefined();

            const mismatchedBindingProof = extractTrustedScorecardMetrics(validReceipt, {
              improvementId: "imp-other",
              changePayloadHash: scorecardBinding.changePayloadHash,
            });
            expect(mismatchedBindingProof["science_verdict_code"]).toBe(-1);
            expect(mismatchedBindingProof[TRUSTED_EVALUATOR_PROVENANCE_KEY]).toBeUndefined();

            const trustedScorecardProof = extractTrustedScorecardMetrics(
              validReceipt,
              scorecardBinding,
            );
            expect(trustedScorecardProof["science_verdict_code"]).toBe(1);
            expect(trustedScorecardProof[TRUSTED_EVALUATOR_PROVENANCE_KEY]).toBe(
              TRUSTED_EVALUATOR_PROVENANCE_SCORECARD,
            );
            const flatWithNonInferiorityProof = makeImprovement({
              deltaScore: 0,
              baselineMetrics: { usdCost: 0.4, memory_score: 0.92, memory_hard_recall: 0.95 },
              candidateMetrics: {
                usdCost: 0.25,
                memory_score: 0.92,
                memory_hard_recall: 0.95,
                ...trustedScorecardProof,
              },
            });
            expect(
              evaluateCapabilityNonInferiority(flatWithNonInferiorityProof)
                .hasExplicitNonInferiorityProof,
            ).toBe(true);
            expect(yield* checkRsiAdoptionGate(sql, BOT_A, flatWithNonInferiorityProof)).toEqual({
              allowed: true,
            });
          } finally {
            NodeFS.rmSync(sealedRoot, { recursive: true, force: true });
          }

          // Daily adoption cap blocks autonomous adoption once reached.
          yield* insertImprovement(
            sql,
            makeImprovement({
              id: "adopted-today",
              stage: "adopted",
              decidedAt: "2026-12-08T11:00:00.000Z",
            }),
          );
          expect((yield* checkRsiAdoptionGate(sql, BOT_A, base)).allowed).toBe(false);
          expect(yield* checkRsiAdoptionGate(sql, BOT_A, base, { ownerApproved: true })).toEqual({
            allowed: true,
          });
        }),
      ),
  );
});

describe("recordAndCheckBotPingPong", () => {
  it("counts direction alternations accurately", () => {
    expect(countDirectionAlternations([BOT_A, BOT_A, BOT_A], BOT_A)).toBe(0);
    expect(countDirectionAlternations([BOT_A, BOT_B], BOT_A)).toBe(2);
    expect(countDirectionAlternations([BOT_A, BOT_A, BOT_B, BOT_B], BOT_A)).toBe(2);
  });

  it.effect(
    "allows unidirectional reporting streams without tripping ping-pong, while blocking bidirectional A->B->A->B ping-pong",
    () =>
      withRsiDb(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* upsertRsiBudget(sql, BOT_A, { maxBotPingPongPerHour: 4 });
          yield* upsertRsiBudget(sql, BOT_B, { maxBotPingPongPerHour: 2 });

          // Strictly unidirectional A -> B reporting (0 alternations) must not trip the ping-pong budget.
          for (let i = 0; i < 6; i += 1) {
            const oneWay = yield* recordAndCheckBotPingPong(sql, {
              senderBotId: BOT_A,
              targetBotId: BOT_B,
              nowIso: `2026-12-08T12:0${i}:00.000Z`,
            });
            expect(oneWay.allowed).toBe(true);
            expect(oneWay.alternations).toBe(0);
          }

          // Clear events for a clean bidirectional check.
          yield* sql`DELETE FROM nuko_rsi_ping_pong_events`;

          const first = yield* recordAndCheckBotPingPong(sql, {
            senderBotId: BOT_A,
            targetBotId: BOT_B,
            nowIso: "2026-12-08T12:00:00.000Z",
          });
          expect(first).toEqual({
            allowed: true,
            count: 0,
            alternations: 0,
            totalMessages: 1,
            limit: 2,
          });

          const second = yield* recordAndCheckBotPingPong(sql, {
            senderBotId: BOT_B,
            targetBotId: BOT_A,
            nowIso: "2026-12-08T12:15:00.000Z",
          });
          expect(second).toEqual({
            allowed: true,
            count: 1,
            alternations: 1,
            totalMessages: 2,
            limit: 2,
          });

          const blocked = yield* recordAndCheckBotPingPong(sql, {
            senderBotId: BOT_A,
            targetBotId: BOT_B,
            nowIso: "2026-12-08T12:30:00.000Z",
          });
          expect(blocked.allowed).toBe(false);
          expect(blocked.count).toBe(2);
          expect(blocked.alternations).toBe(2);
          expect(blocked.limit).toBe(2);

          // Blocked call must not insert an event row.
          const countRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM nuko_rsi_ping_pong_events
        `;
          expect(countRows[0]?.count).toBe(2);

          // Once the first event ages past 60 minutes, traffic is allowed again.
          const afterWindow = yield* recordAndCheckBotPingPong(sql, {
            senderBotId: BOT_A,
            targetBotId: BOT_B,
            nowIso: "2026-12-08T13:01:00.000Z",
          });
          expect(afterWindow).toEqual({
            allowed: true,
            count: 1,
            alternations: 1,
            totalMessages: 2,
            limit: 2,
          });

          // Multi-pair interleaving (A<->B interleaved with A<->C) tracks alternations independently per pair.
          const BOT_C = ThreadId.make("bot-rsi-gamma");
          yield* upsertRsiBudget(sql, BOT_C, { maxBotPingPongPerHour: 2 });
          yield* sql`DELETE FROM nuko_rsi_ping_pong_events`;

          expect(
            (yield* recordAndCheckBotPingPong(sql, {
              senderBotId: BOT_A,
              targetBotId: BOT_B,
              nowIso: "2026-12-08T14:00:00.000Z",
            })).alternations,
          ).toBe(0);
          expect(
            (yield* recordAndCheckBotPingPong(sql, {
              senderBotId: BOT_A,
              targetBotId: BOT_C,
              nowIso: "2026-12-08T14:01:00.000Z",
            })).alternations,
          ).toBe(0);
          expect(
            (yield* recordAndCheckBotPingPong(sql, {
              senderBotId: BOT_B,
              targetBotId: BOT_A,
              nowIso: "2026-12-08T14:02:00.000Z",
            })).alternations,
          ).toBe(1);
          expect(
            (yield* recordAndCheckBotPingPong(sql, {
              senderBotId: BOT_C,
              targetBotId: BOT_A,
              nowIso: "2026-12-08T14:03:00.000Z",
            })).alternations,
          ).toBe(1);
          // A->B hits its 2nd alternation and blocks; A->C still independently checks its own pair.
          expect(
            (yield* recordAndCheckBotPingPong(sql, {
              senderBotId: BOT_A,
              targetBotId: BOT_B,
              nowIso: "2026-12-08T14:04:00.000Z",
            })).allowed,
          ).toBe(false);
          // C->A is same direction as prior C->A (1 alternation total < 2), so it remains allowed.
          const sameDirAC = yield* recordAndCheckBotPingPong(sql, {
            senderBotId: BOT_C,
            targetBotId: BOT_A,
            nowIso: "2026-12-08T14:05:00.000Z",
          });
          expect(sameDirAC.allowed).toBe(true);
          expect(sameDirAC.alternations).toBe(1);
        }),
      ),
  );
});
