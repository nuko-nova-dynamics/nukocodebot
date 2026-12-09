import { expect, it } from "@effect/vitest";
import { type RsiImprovement, ThreadId } from "@t3tools/contracts";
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
  isProtectedRsiPath,
  PROTECTED_RSI_PATH_PATTERNS,
  recordAndCheckBotPingPong,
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
    "apps/server/src/nuko/rsi/rpc.ts",
    "apps/server/src/nuko/rsi/tools.ts",
    "apps/server/src/nuko/rsi/store.ts",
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
    "evals/mcp-tool-use/cases/secret.json",
    "./apps/server/src/nuko/rsi/guardrails.ts",
    "apps\\server\\src\\nuko\\pullRequests\\mergeGate.ts",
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

          const flatWithCostDrop = makeImprovement({
            deltaScore: 0,
            baselineMetrics: { usdCost: 0.4 },
            candidateMetrics: { usdCost: 0.25 },
          });
          expect(yield* checkRsiAdoptionGate(sql, BOT_A, flatWithCostDrop)).toEqual({
            allowed: true,
          });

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
  it.effect(
    "uses canonical pair keys, enforces the lower hourly limit without inserting, and resets after 1h",
    () =>
      withRsiDb(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* upsertRsiBudget(sql, BOT_A, { maxBotPingPongPerHour: 4 });
          yield* upsertRsiBudget(sql, BOT_B, { maxBotPingPongPerHour: 2 });

          const first = yield* recordAndCheckBotPingPong(sql, {
            senderBotId: BOT_A,
            targetBotId: BOT_B,
            nowIso: "2026-12-08T12:00:00.000Z",
          });
          expect(first).toEqual({ allowed: true, count: 1, limit: 2 });

          const second = yield* recordAndCheckBotPingPong(sql, {
            senderBotId: BOT_B,
            targetBotId: BOT_A,
            nowIso: "2026-12-08T12:15:00.000Z",
          });
          expect(second).toEqual({ allowed: true, count: 2, limit: 2 });

          const blocked = yield* recordAndCheckBotPingPong(sql, {
            senderBotId: BOT_A,
            targetBotId: BOT_B,
            nowIso: "2026-12-08T12:30:00.000Z",
          });
          expect(blocked.allowed).toBe(false);
          expect(blocked.count).toBe(2);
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
          expect(afterWindow).toEqual({ allowed: true, count: 2, limit: 2 });
        }),
      ),
  );
});
