import {
  DEFAULT_RSI_BEHAVIOR_POLICY,
  DEFAULT_RSI_BUDGET_VALUES,
  DEFAULT_RSI_DREAM_POLICY,
  DEFAULT_RSI_MEMORY_POLICY,
  type RsiBotSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  formatRsiDelta,
  formatRsiPercent,
  isRsiAwaitingOwnerDecision,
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
    expect(formatRsiDelta(0)).toBe("0.0%");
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
});
