import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_RSI_BEHAVIOR_POLICY,
  DEFAULT_RSI_BUDGET_VALUES,
  DEFAULT_RSI_DREAM_POLICY,
  DEFAULT_RSI_MEMORY_POLICY,
  type RsiBotSnapshot,
  type RsiImprovement,
  type RsiPolicyCheckpoint,
} from "@t3tools/contracts/nuko/rsi";
import { describe, expect, it } from "vite-plus/test";

import {
  canApproveOrRejectImprovement,
  canRollbackRsiImprovement,
  formatRsiDelta,
  formatRsiPercent,
  groupPolicyCheckpoints,
  isRsiAwaitingOwnerDecision,
  isRsiBehaviorRuleChange,
  partitionRsiImprovements,
  rsiBehaviorRuleSteps,
  rsiRowCacheHitRate,
  summarizeRsiBehaviorRules,
  summarizeRsiEfficiency,
  summarizeRsiSnapshot,
} from "./rsi.ts";

const BOT_ID = ThreadId.make("bot-rsi-test");

const makeSnapshot = (overrides?: Partial<RsiBotSnapshot>): RsiBotSnapshot => ({
  botThreadId: BOT_ID,
  generatedAt: "2026-12-08T01:00:00.000Z",
  budget: {
    botThreadId: BOT_ID,
    ...DEFAULT_RSI_BUDGET_VALUES,
    updatedAt: "2026-12-08T01:00:00.000Z",
  },
  telemetry: {
    windowHours: 168,
    totalTurns: 12,
    totalTokens: 48_000,
    totalUsdCost: 0.42,
    todayTokens: 12_000,
    todayUsdCost: 0.11,
    avgTurnDurationMs: 2_300,
    toolErrorRate: 0.08,
    compactionCount: 1,
    stallCount: 0,
    recallCount: 6,
    recallAvgInjectedChars: 720,
    recallStaleFiltered: 2,
    recallDuplicatesFiltered: 3,
    byCategory: [],
  },
  memoryPolicy: DEFAULT_RSI_MEMORY_POLICY,
  dreamPolicy: DEFAULT_RSI_DREAM_POLICY,
  behaviorPolicy: DEFAULT_RSI_BEHAVIOR_POLICY,
  policyCheckpoints: [],
  weaknesses: [],
  improvements: [],
  evaluations: [],
  hillClimb: [],
  knowledge: [],
  dreamReports: [],
  ...overrides,
});

function makeImprovement(overrides: Partial<RsiImprovement> & { id: string }): RsiImprovement {
  return {
    botThreadId: BOT_ID,
    weaknessId: null,
    domain: "memory",
    stage: "experimenting",
    riskTier: "auto_safe",
    requiresOwnerApproval: false,
    title: `Improvement ${overrides.id}`,
    hypothesis: "Improves recall quality",
    targetArtifact: "policy:memory",
    changeSummary: "24h -> 16h",
    changePayloadJson: "{}",
    baselineMetrics: null,
    candidateMetrics: null,
    baselineScore: 0.7,
    candidateScore: 0.82,
    deltaScore: 0.12,
    holdoutPassed: true,
    verifierThreadId: "verifier-1",
    verifierModel: "gpt-5",
    verifierVerdict: "approved",
    verifierNotes: null,
    workerThreadId: null,
    worktreePath: null,
    prUrl: null,
    commitSha: null,
    rollbackSnapshotJson: null,
    decisionReason: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:10:00.000Z",
    decidedAt: null,
    ...overrides,
  };
}

describe("client-runtime RSI helpers", () => {
  it("computes empty summary safely when snapshot is absent", () => {
    expect(summarizeRsiSnapshot(null)).toEqual({
      awaitingApproval: 0,
      activeExperiments: 0,
      openWeaknesses: 0,
      adopted: 0,
      rejectedOrReverted: 0,
      activeKnowledge: 0,
      latestScore: null,
      scoreDelta: null,
      needsAttention: false,
    });
  });

  it("summarizes approvals, active experiments, outcomes, and hill-climbing delta", () => {
    const snapshot = makeSnapshot({
      improvements: [
        {
          id: "imp-1",
          botThreadId: BOT_ID,
          weaknessId: null,
          domain: "meta_rsi",
          stage: "verified",
          riskTier: "protected_control",
          requiresOwnerApproval: true,
          title: "Raise dream confidence threshold",
          hypothesis: "Cuts noise",
          targetArtifact: "policy:dream",
          changeSummary: "0.7 -> 0.8",
          changePayloadJson: "{}",
          baselineMetrics: null,
          candidateMetrics: null,
          baselineScore: 0.72,
          candidateScore: 0.85,
          deltaScore: 0.13,
          holdoutPassed: true,
          verifierThreadId: "verifier-1",
          verifierModel: "gpt-5",
          verifierVerdict: "approved",
          verifierNotes: "Looks clean",
          workerThreadId: null,
          worktreePath: null,
          prUrl: null,
          commitSha: null,
          rollbackSnapshotJson: null,
          decisionReason: null,
          createdAt: "2026-12-08T00:10:00.000Z",
          updatedAt: "2026-12-08T00:30:00.000Z",
          decidedAt: null,
        },
        {
          id: "imp-2",
          botThreadId: BOT_ID,
          weaknessId: null,
          domain: "memory",
          stage: "adopted",
          riskTier: "auto_safe",
          requiresOwnerApproval: false,
          title: "Tighten stale cutoff",
          hypothesis: "Less stale recall",
          targetArtifact: "policy:memory",
          changeSummary: "24h -> 16h",
          changePayloadJson: "{}",
          baselineMetrics: null,
          candidateMetrics: null,
          baselineScore: 0.7,
          candidateScore: 0.82,
          deltaScore: 0.12,
          holdoutPassed: true,
          verifierThreadId: "verifier-2",
          verifierModel: "gpt-5",
          verifierVerdict: "approved",
          verifierNotes: null,
          workerThreadId: null,
          worktreePath: null,
          prUrl: null,
          commitSha: null,
          rollbackSnapshotJson: "{}",
          decisionReason: "auto-adopted",
          createdAt: "2026-12-07T20:00:00.000Z",
          updatedAt: "2026-12-07T20:15:00.000Z",
          decidedAt: "2026-12-07T20:15:00.000Z",
        },
      ],
      evaluations: [
        {
          id: "eval-2",
          botThreadId: BOT_ID,
          improvementId: "imp-1",
          suite: "all",
          split: "holdout",
          baselineScore: 0.8,
          candidateScore: 0.88,
          deltaScore: 0.08,
          passed: true,
          casesPassed: 18,
          casesTotal: 20,
          metrics: {},
          summary: "Improved",
          tokenCost: 0,
          usdCost: 0,
          createdAt: "2026-12-08T00:25:00.000Z",
        },
        {
          id: "eval-1",
          botThreadId: BOT_ID,
          improvementId: null,
          suite: "all",
          split: "train",
          baselineScore: 0.72,
          candidateScore: 0.72,
          deltaScore: 0,
          passed: true,
          casesPassed: 14,
          casesTotal: 20,
          metrics: {},
          summary: "Baseline",
          tokenCost: 0,
          usdCost: 0,
          createdAt: "2026-12-07T18:00:00.000Z",
        },
      ],
    });

    expect(isRsiAwaitingOwnerDecision(snapshot.improvements[0]!)).toBe(true);
    expect(isRsiAwaitingOwnerDecision(snapshot.improvements[1]!)).toBe(false);

    const summary = summarizeRsiSnapshot(snapshot);
    expect(summary.awaitingApproval).toBe(1);
    expect(summary.adopted).toBe(1);
    expect(summary.latestScore).toBe(0.88);
    expect(summary.scoreDelta).toBe(0.16);
    expect(summary.needsAttention).toBe(true);

    expect(formatRsiPercent(0.884)).toBe("88%");
    expect(formatRsiPercent(null)).toBe("-");
    expect(formatRsiDelta(0.125)).toBe("+12.5%");
    expect(formatRsiDelta(-0.04)).toBe("-4.0%");
    expect(formatRsiDelta(0)).toBe("no measurable change");
    expect(formatRsiDelta(0.0001)).toBe("no measurable change");
    expect(formatRsiDelta(0, "sin cambio medible")).toBe("sin cambio medible");
  });

  it("summarizes cache efficiency, avoided work split, and active recipes cleanly", () => {
    expect(summarizeRsiEfficiency(null).cacheHitRate).toBeNull();

    const rich = makeSnapshot({
      telemetry: {
        ...makeSnapshot().telemetry,
        cachedTokens: 84_000,
        cacheCreationTokens: 6_000,
        cacheHitRate: 0.84,
        cacheSavingsUsd: 1.12,
        avoidedWork: {
          totalEvents: 7,
          measuredTokensSaved: 2_400,
          estimatedTokensSaved: 90_000,
          estimatedUsdSaved: 0.22,
          byKind: [],
        },
      },
      recipes: [
        {
          id: "rcp-1",
          botThreadId: BOT_ID,
          name: "Ops diff",
          description: "Checks status",
          status: "adopted",
          version: 2,
          stepCount: 3,
          runCount: 10,
          unchangedCount: 8,
          estimatedTokensSaved: 4_800,
          lastRunAt: "2026-12-08T00:50:00.000Z",
          lastOutcome: "unchanged",
          updatedAt: "2026-12-08T00:50:00.000Z",
        },
      ],
    });
    expect(summarizeRsiEfficiency(rich)).toEqual({
      cacheHitRate: 0.84,
      cachedTokens: 84_000,
      cacheCreationTokens: 6_000,
      cacheSavingsUsd: 1.12,
      avoidedWorkCount: 7,
      measuredTokensSaved: 2_400,
      estimatedTokensSaved: 90_000,
      estimatedUsdSaved: 0.22,
      totalRecipesCount: 1,
      activeRecipesCount: 1,
      recipeUnchangedCount: 8,
    });

    // Missing cacheHitRate with 0 cached tokens stays null (not 0%); recipeTotals overrides capped list length.
    const uncapped = makeSnapshot({
      telemetry: {
        ...makeSnapshot().telemetry,
        cachedTokens: 0,
      },
      recipes: rich.recipes,
      recipeTotals: { totalCount: 41, adoptedCount: 41, unchangedCount: 120 },
    });
    const uncappedSummary = summarizeRsiEfficiency(uncapped);
    expect(uncappedSummary.cacheHitRate).toBeNull();
    expect(uncappedSummary.totalRecipesCount).toBe(41);
    expect(uncappedSummary.activeRecipesCount).toBe(41);
    expect(uncappedSummary.recipeUnchangedCount).toBe(120);
  });

  it("partitions improvements across awaiting, active, adopted, rejected, and rolled_back", () => {
    const items = [
      makeImprovement({
        id: "awaiting",
        stage: "verified",
        riskTier: "protected_control",
        requiresOwnerApproval: true,
      }),
      makeImprovement({ id: "exp", stage: "experimenting" }),
      makeImprovement({ id: "adopted", stage: "adopted" }),
      makeImprovement({ id: "rejected", stage: "rejected" }),
      makeImprovement({ id: "reverted", stage: "rolled_back" }),
    ];

    const partitioned = partitionRsiImprovements(items);
    expect(partitioned.awaitingApproval.map((i) => i.id)).toEqual(["awaiting"]);
    expect(partitioned.activeLearning.map((i) => i.id)).toEqual(["exp"]);
    expect(partitioned.adopted.map((i) => i.id)).toEqual(["adopted"]);
    expect(partitioned.rejected.map((i) => i.id)).toEqual(["rejected"]);
    expect(partitioned.rolledBack.map((i) => i.id)).toEqual(["reverted"]);
    expect(canApproveOrRejectImprovement(items[0]!)).toBe(true);
    expect(canApproveOrRejectImprovement(items[2]!)).toBe(false);
  });

  it("groups policy checkpoints by kind and excludes active version from rollback targets", () => {
    const checkpoints: RsiPolicyCheckpoint[] = [
      {
        botThreadId: BOT_ID,
        policyKind: "memory",
        version: 1,
        policyJson: "{}",
        improvementId: null,
        reason: "initial",
        active: false,
        createdAt: "2026-12-07T10:00:00.000Z",
      },
      {
        botThreadId: BOT_ID,
        policyKind: "memory",
        version: 2,
        policyJson: "{}",
        improvementId: "imp-2",
        reason: "tighten stale cutoff",
        active: true,
        createdAt: "2026-12-08T00:00:00.000Z",
      },
    ];

    const grouped = groupPolicyCheckpoints(checkpoints);
    expect(grouped.memory.activeCheckpoint?.version).toBe(2);
    expect(grouped.memory.priorCheckpoints.map((c) => c.version)).toEqual([1]);
    expect(grouped.dream.activeCheckpoint).toBeNull();
    expect(grouped.behavior.priorCheckpoints).toEqual([]);
  });

  it("splits behavior rules into active and retired in policy order", () => {
    const summary = summarizeRsiBehaviorRules({
      ...DEFAULT_RSI_BEHAVIOR_POLICY,
      strategies: [
        { id: "a", area: "planning", rule: "Plan first", evidenceCount: 2, verified: true },
        {
          id: "b",
          area: "recovery",
          rule: "Retry once",
          evidenceCount: 1,
          verified: false,
          retiredAt: "2026-12-09T00:00:00.000Z",
          retiredReason: "harmful",
        },
        {
          id: "c",
          area: "context",
          rule: "Read notes",
          evidenceCount: 1,
          verified: false,
          retiredAt: null,
        },
      ],
    });
    expect(summary.active.map((s) => s.id)).toEqual(["a", "c"]);
    expect(summary.retired.map((s) => s.id)).toEqual(["b"]);
    expect(summary.maxActive).toBe(DEFAULT_RSI_BEHAVIOR_POLICY.maxActiveStrategies);
  });

  it("tells behavior rule changes apart from other improvements", () => {
    expect(
      isRsiBehaviorRuleChange(
        makeImprovement({ id: "beh", domain: "behavior", targetArtifact: "policy:behavior" }),
      ),
    ).toBe(true);
    expect(isRsiBehaviorRuleChange(makeImprovement({ id: "m" }))).toBe(false);
  });

  it("offers rollback for every learned rule in use, and for the newest policy change only", () => {
    const adopted = (id: string, targetArtifact: string) =>
      makeImprovement({
        id,
        targetArtifact,
        stage: "adopted",
        rollbackSnapshotJson: JSON.stringify({ kind: "policy", policyKind: "behavior" }),
      });
    const strategy = (id: string, retiredAt: string | null) =>
      ({ id, area: "planning", rule: id, evidenceCount: 1, verified: true, retiredAt }) as const;
    const snapshot = makeSnapshot({
      behaviorPolicy: {
        ...DEFAULT_RSI_BEHAVIOR_POLICY,
        strategies: [
          strategy("older-rule", null),
          strategy("newer-rule", null),
          strategy("dropped-rule", "2026-12-08T00:00:00.000Z"),
        ],
      },
      policyCheckpoints: [
        {
          botThreadId: BOT_ID,
          policyKind: "behavior",
          version: 3,
          policyJson: "{}",
          improvementId: "newer-change",
          reason: "adopted",
          active: true,
          createdAt: "2026-12-08T00:00:00.000Z",
        },
      ],
    });
    const rule = "hypothesis:behavior:owner-correction:stale_facts";
    const items = [
      adopted("older-rule", rule),
      adopted("newer-rule", rule),
      adopted("dropped-rule", rule),
      adopted("older-change", "policy:behavior"),
      adopted("newer-change", "policy:behavior"),
      makeImprovement({ id: "no-policy", stage: "adopted" }),
      { ...adopted("newer-rule", rule), stage: "rolled_back" as const },
    ];
    expect(items.map((item) => canRollbackRsiImprovement(item, snapshot))).toEqual([
      true,
      true,
      false,
      false,
      true,
      true,
      false,
    ]);
  });

  it("uses a row's own cache hit rate, else derives it from cached over input tokens", () => {
    expect(rsiRowCacheHitRate({ cacheHitRate: 0.4, cachedTokens: 900, inputTokens: 1_000 })).toBe(
      0.4,
    );
    expect(rsiRowCacheHitRate({ cachedTokens: 750, inputTokens: 1_000 })).toBe(0.75);
    expect(rsiRowCacheHitRate({ cachedTokens: 0, inputTokens: 1_000 })).toBeNull();
  });

  it("lists a behavior rule change's add, edit and retire steps against the saved rules", () => {
    const policy = {
      ...DEFAULT_RSI_BEHAVIOR_POLICY,
      strategies: [
        {
          id: "r1",
          area: "planning" as const,
          rule: "Plan first.",
          evidenceCount: 2,
          verified: true,
        },
        {
          id: "r2",
          area: "planning" as const,
          rule: "Ask early.",
          evidenceCount: 1,
          verified: false,
        },
      ],
    };
    const item = makeImprovement({
      id: "beh",
      domain: "behavior",
      targetArtifact: "policy:behavior",
      changePayloadJson: JSON.stringify({
        deltaOps: [
          { op: "add", id: "r3", area: "recovery", rule: "Run the tests." },
          { op: "edit", id: "r1", rule: "Plan briefly first." },
          { op: "retire", id: "r2", reason: " Rarely helped. " },
          { op: "retire", id: "gone" },
        ],
      }),
    });

    expect(rsiBehaviorRuleSteps(item, policy)).toEqual([
      { op: "add", id: "r3", area: "recovery", rule: "Run the tests." },
      {
        op: "edit",
        id: "r1",
        before: "Plan first.",
        saved: "Plan first.",
        rule: "Plan briefly first.",
        area: null,
        verified: null,
        evidenceCount: null,
      },
      { op: "retire", id: "r2", rule: "Ask early.", reason: "Rarely helped." },
      { op: "retire", id: "gone", rule: null, reason: null },
    ]);
  });

  it("shows no before text for an edit once the change is adopted", () => {
    const policy = {
      ...DEFAULT_RSI_BEHAVIOR_POLICY,
      strategies: [
        {
          id: "r1",
          area: "planning" as const,
          rule: "Plan briefly first.",
          evidenceCount: 2,
          verified: true,
        },
      ],
    };
    const item = makeImprovement({
      id: "beh-adopted",
      stage: "adopted",
      changePayloadJson: JSON.stringify({
        deltaOps: [{ op: "edit", id: "r1", rule: "Plan briefly first.", verified: true }],
      }),
    });
    expect(rsiBehaviorRuleSteps(item, policy)).toEqual([
      {
        op: "edit",
        id: "r1",
        before: null,
        saved: "Plan briefly first.",
        rule: "Plan briefly first.",
        area: null,
        verified: true,
        evidenceCount: null,
      },
    ]);
  });

  it("reads each step against the steps before it, and shows no change for the same text", () => {
    const policy = {
      ...DEFAULT_RSI_BEHAVIOR_POLICY,
      strategies: [
        {
          id: "r1",
          area: "planning" as const,
          rule: "Plan first.",
          evidenceCount: 2,
          verified: true,
        },
      ],
    };
    const item = makeImprovement({
      id: "beh-chain",
      changePayloadJson: JSON.stringify({
        deltaOps: [
          { op: "add", id: "r2", area: "recovery", rule: "Retry once." },
          { op: "edit", id: "r2", verified: true },
          { op: "edit", id: "r1", rule: " Plan first. " },
        ],
      }),
    });
    expect(rsiBehaviorRuleSteps(item, policy)).toEqual([
      { op: "add", id: "r2", area: "recovery", rule: "Retry once." },
      {
        op: "edit",
        id: "r2",
        before: null,
        saved: "Retry once.",
        rule: null,
        area: null,
        verified: true,
        evidenceCount: null,
      },
      {
        op: "edit",
        id: "r1",
        before: null,
        saved: "Plan first.",
        rule: null,
        area: null,
        verified: null,
        evidenceCount: null,
      },
    ]);
  });

  it("has no steps for a proposal without valid deltaOps", () => {
    const policy = DEFAULT_RSI_BEHAVIOR_POLICY;
    for (const changePayloadJson of [
      "{}",
      "not json",
      JSON.stringify({ deltaOps: [{ op: "x" }] }),
    ]) {
      expect(rsiBehaviorRuleSteps(makeImprovement({ id: "p", changePayloadJson }), policy)).toBe(
        null,
      );
    }
  });
});
