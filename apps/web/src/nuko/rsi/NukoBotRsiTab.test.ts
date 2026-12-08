import {
  DEFAULT_RSI_BUDGET_VALUES,
  ProjectId,
  ThreadId,
  type RsiBudgetConfig,
  type RsiHillClimbPoint,
  type RsiImprovement,
  type RsiKnowledgeEntry,
  type RsiPolicyCheckpoint,
  type RsiTelemetryCategorySummary,
  type RsiWeakness,
} from "@t3tools/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("gt-react", async () => await import("gt-react/testing"));

import {
  buildRsiTelemetryShares,
  canApproveOrRejectImprovement,
  collectPendingImprovementIds,
  createBudgetDraft,
  filterRsiImprovements,
  filterRsiKnowledge,
  groupPolicyCheckpoints,
  isBudgetDraftDirty,
  isSafeExternalUrl,
  partitionRsiImprovements,
  sortRsiWeaknesses,
  summarizeKnowledgeCounts,
  validateRsiBudgetDraft,
} from "./NukoBotRsiObservatory";
import {
  classifyHillClimbPointStatus,
  computeHillClimbSeries,
  RsiHillClimbChart,
  sortHillClimbPoints,
} from "./RsiHillClimbChart";

const BOT_ID = ThreadId.make("bot-rsi-ui-test");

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

function makeWeakness(overrides: Partial<RsiWeakness> & { id: string }): RsiWeakness {
  return {
    botThreadId: BOT_ID,
    domain: "behavior",
    source: "dream",
    title: `Weakness ${overrides.id}`,
    evidence: "Observed across 3 recent runs",
    fingerprint: `fp-${overrides.id}`,
    frequency: 2,
    severity: 3,
    priorityScore: 5,
    failureCount: 2,
    status: "open",
    cooldownUntil: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:05:00.000Z",
    ...overrides,
  };
}

function makeKnowledge(overrides: Partial<RsiKnowledgeEntry> & { id: string }): RsiKnowledgeEntry {
  return {
    botThreadId: BOT_ID,
    scope: "private",
    projectId: null,
    topic: `Topic ${overrides.id}`,
    claim: "Verified claim",
    evidence: ["Quoted line"],
    sourceType: "experience",
    sourceRef: null,
    confidence: 0.9,
    effectiveConfidence: 0.85,
    freshnessDays: 30,
    verifiedAt: "2026-12-08T00:00:00.000Z",
    expiresAt: null,
    version: 1,
    status: "active",
    contradictsId: null,
    sharedFromBotId: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

function renderChart(points: readonly RsiHillClimbPoint[], pendingIds?: ReadonlySet<string>) {
  return renderToStaticMarkup(
    createElement(RsiHillClimbChart, {
      points,
      ...(pendingIds === undefined ? {} : { pendingImprovementIds: pendingIds }),
    }),
  );
}

describe("RsiHillClimbChart series and rendering", () => {
  it("handles 0-point empty state safely and renders fallback copy", () => {
    const series = computeHillClimbSeries([]);
    expect(series.sorted).toEqual([]);
    expect(series.latestScore).toBeNull();
    expect(series.overallDelta).toBeNull();
    expect(series.baselinePath).toBe("");
    expect(series.candidatePath).toBe("");

    const html = renderChart([]);
    expect(html).toContain("No evaluation runs recorded yet");
    expect(html).toContain("-");
  });

  it("handles 1-point state cleanly with horizontal baseline and dot tooltip", () => {
    const point: RsiHillClimbPoint = {
      at: "2026-12-08T01:00:00.000Z",
      suite: "memory",
      split: "holdout",
      score: 0.84,
      baselineScore: 0.72,
      deltaScore: 0.12,
      passed: true,
      improvementId: "imp-1",
    };

    const series = computeHillClimbSeries([point]);
    expect(series.plotted).toHaveLength(1);
    expect(series.plotted[0]?.status).toBe("passed");
    expect(series.latestScore).toBe(0.84);
    expect(series.overallDelta).toBe(0.12);

    const html = renderChart([point]);
    expect(html).toContain("84%");
    expect(html).toContain("+12.0%");
    expect(html).toContain('stroke-dasharray="4 4"');
    expect(html).toContain("<title>");
  });

  it("sorts points chronologically, classifies passed/pending/failed dots, and renders SVG paths", () => {
    const points: RsiHillClimbPoint[] = [
      {
        at: "2026-12-08T03:00:00.000Z",
        suite: "all",
        split: "holdout",
        score: 0.88,
        baselineScore: 0.8,
        deltaScore: 0.08,
        passed: true,
        improvementId: "imp-pending",
      },
      {
        at: "2026-12-08T01:00:00.000Z",
        suite: "all",
        split: "train",
        score: 0.72,
        baselineScore: 0.72,
        deltaScore: 0,
        passed: true,
        improvementId: null,
      },
      {
        at: "2026-12-08T02:00:00.000Z",
        suite: "behavior",
        split: "holdout",
        score: 0.65,
        baselineScore: 0.74,
        deltaScore: -0.09,
        passed: false,
        improvementId: "imp-failed",
      },
    ];

    const sorted = sortHillClimbPoints(points);
    expect(sorted.map((p) => p.at)).toEqual([
      "2026-12-08T01:00:00.000Z",
      "2026-12-08T02:00:00.000Z",
      "2026-12-08T03:00:00.000Z",
    ]);

    const pendingIds = new Set(["imp-pending"]);
    expect(classifyHillClimbPointStatus(sorted[0]!, pendingIds)).toBe("passed");
    expect(classifyHillClimbPointStatus(sorted[1]!, pendingIds)).toBe("failed");
    expect(classifyHillClimbPointStatus(sorted[2]!, pendingIds)).toBe("pending");

    const series = computeHillClimbSeries(points, pendingIds);
    expect(series.overallDelta).toBe(0.16);
    expect(series.baselinePath).toContain("M");
    expect(series.candidatePath).toContain("C");
    expect(series.candidateAreaPath).toContain("Z");

    const html = renderChart(points, pendingIds);
    expect(html).toContain("var(--success)");
    expect(html).toContain("var(--destructive)");
    expect(html).toContain("var(--warning)");
    expect(html).toContain("88%");
    expect(html).toContain("+16.0%");
  });
});

describe("NukoBotRsiObservatory view-model helpers", () => {
  it("partitions and filters improvements across awaiting, active, adopted, rejected, and rolled_back", () => {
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

    expect(filterRsiImprovements(items, "all")).toHaveLength(5);
    expect(filterRsiImprovements(items, "awaiting").map((i) => i.id)).toEqual(["awaiting"]);
    expect(filterRsiImprovements(items, "active").map((i) => i.id)).toEqual(["awaiting", "exp"]);
    expect(filterRsiImprovements(items, "adopted").map((i) => i.id)).toEqual(["adopted"]);
    expect(filterRsiImprovements(items, "rejected").map((i) => i.id)).toEqual(["rejected"]);
    expect(filterRsiImprovements(items, "rolled_back").map((i) => i.id)).toEqual(["reverted"]);

    expect(canApproveOrRejectImprovement(items[0]!)).toBe(true);
    expect(canApproveOrRejectImprovement(items[2]!)).toBe(false);
    expect([...collectPendingImprovementIds(items)]).toEqual(["awaiting", "exp"]);
  });

  it("validates external PR URLs against unsafe schemes", () => {
    expect(isSafeExternalUrl("https://github.com/org/repo/pull/42")).toBe(true);
    expect(isSafeExternalUrl("http://localhost:3000/pr/1")).toBe(true);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("/relative/path")).toBe(false);
    expect(isSafeExternalUrl(null)).toBe(false);
  });

  it("sorts weaknesses with open items first ordered by priority, severity, and frequency", () => {
    const weaknesses = [
      makeWeakness({ id: "dismissed-hi", status: "dismissed", priorityScore: 99 }),
      makeWeakness({ id: "open-low", status: "open", priorityScore: 3, severity: 2 }),
      makeWeakness({ id: "open-hi", status: "open", priorityScore: 9, severity: 5 }),
      makeWeakness({ id: "targeted-mid", status: "targeted", priorityScore: 6, severity: 3 }),
    ];

    const sorted = sortRsiWeaknesses(weaknesses);
    expect(sorted.open.map((w) => w.id)).toEqual(["open-hi", "targeted-mid", "open-low"]);
    expect(sorted.settled.map((w) => w.id)).toEqual(["dismissed-hi"]);
    expect(sorted.allOrdered.map((w) => w.id)).toEqual([
      "open-hi",
      "targeted-mid",
      "open-low",
      "dismissed-hi",
    ]);
  });

  it("summarizes and filters knowledge entries by scope and status", () => {
    const entries = [
      makeKnowledge({ id: "k1", scope: "private", status: "active", effectiveConfidence: 0.7 }),
      makeKnowledge({
        id: "k2",
        scope: "project",
        projectId: ProjectId.make("proj-1"),
        status: "contradicted",
        effectiveConfidence: 0.9,
      }),
      makeKnowledge({ id: "k3", scope: "shared", status: "stale", effectiveConfidence: 0.3 }),
      makeKnowledge({ id: "k4", scope: "private", status: "active", effectiveConfidence: 0.95 }),
    ];

    const counts = summarizeKnowledgeCounts(entries);
    expect(counts).toEqual({
      total: 4,
      active: 2,
      stale: 1,
      contradicted: 1,
      retracted: 0,
      byScope: { private: 2, project: 1, shared: 1 },
    });

    expect(filterRsiKnowledge(entries, "private").map((e) => e.id)).toEqual(["k4", "k1"]);
    expect(filterRsiKnowledge(entries, "shared").map((e) => e.id)).toEqual(["k3"]);
    expect(filterRsiKnowledge(entries, "all").map((e) => e.id)).toEqual(["k4", "k1", "k2", "k3"]);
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

  it("computes normalized telemetry spend shares across all six categories", () => {
    const byCategory: RsiTelemetryCategorySummary[] = [
      {
        category: "chat",
        turns: 10,
        inputTokens: 4_000,
        outputTokens: 1_000,
        cachedTokens: 3_000,
        usdCost: 0.3,
        toolErrors: 1,
      },
      {
        category: "dream",
        turns: 2,
        inputTokens: 4_000,
        outputTokens: 1_000,
        cachedTokens: 0,
        usdCost: 0.1,
        toolErrors: 0,
      },
    ];

    const shares = buildRsiTelemetryShares(byCategory);
    expect(shares.rows).toHaveLength(6);
    // cachedTokens is already a subset of inputTokens and must not be double-counted.
    expect(shares.totalTokens).toBe(10_000);
    expect(shares.totalUsdCost).toBeCloseTo(0.4, 5);
    expect(shares.rows.find((row) => row.category === "chat")?.totalTokens).toBe(5_000);
    expect(shares.rows.find((row) => row.category === "chat")?.tokenShare).toBeCloseTo(0.5, 5);
    expect(shares.rows.find((row) => row.category === "dream")?.tokenShare).toBeCloseTo(0.5, 5);
    expect(shares.rows.find((row) => row.category === "eval")?.totalTokens).toBe(0);

    const emptyShares = buildRsiTelemetryShares([]);
    expect(emptyShares.totalTokens).toBe(0);
    expect(emptyShares.rows.every((row) => row.tokenShare === 0)).toBe(true);
  });

  it("validates protected budget drafts and detects dirty state cleanly", () => {
    const budget: RsiBudgetConfig = {
      botThreadId: BOT_ID,
      ...DEFAULT_RSI_BUDGET_VALUES,
      updatedAt: "2026-12-08T01:00:00.000Z",
    };

    const initial = createBudgetDraft(budget);
    expect(isBudgetDraftDirty(initial, budget)).toBe(false);
    expect(validateRsiBudgetDraft(initial)).toEqual({
      ok: true,
      value: { ...DEFAULT_RSI_BUDGET_VALUES },
    });

    const edited = {
      ...initial,
      autonomousEnabled: false,
      dailyUsdBudget: "12.5",
      maxConcurrentExperiments: "3",
    };
    expect(isBudgetDraftDirty(edited, budget)).toBe(true);
    const parsed = validateRsiBudgetDraft(edited);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.autonomousEnabled).toBe(false);
      expect(parsed.value.dailyUsdBudget).toBe(12.5);
      expect(parsed.value.maxConcurrentExperiments).toBe(3);
    }

    const tooLowTokens = validateRsiBudgetDraft({ ...initial, dailyTokenBudget: "500" });
    expect(tooLowTokens).toMatchObject({ ok: false, field: "dailyTokenBudget" });

    const fractionalDepth = validateRsiBudgetDraft({ ...initial, maxRecursionDepth: "2.5" });
    expect(fractionalDepth).toMatchObject({ ok: false, field: "maxRecursionDepth" });

    const tooHighUsd = validateRsiBudgetDraft({ ...initial, dailyUsdBudget: "999" });
    expect(tooHighUsd).toMatchObject({ ok: false, field: "dailyUsdBudget" });

    const lowPingPong = validateRsiBudgetDraft({ ...initial, maxBotPingPongPerHour: "1" });
    expect(lowPingPong).toMatchObject({ ok: false, field: "maxBotPingPongPerHour" });
  });
});
