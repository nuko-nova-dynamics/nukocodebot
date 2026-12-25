import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  computeBreakEvenRuns,
  evaluateRecipeAmortizationCandidate,
  rankRecipeAmortizationCandidates,
} from "./amortization.ts";

const NICO = ThreadId.make("bot-amort-nico");
const ATLAS = ThreadId.make("bot-amort-atlas");

describe("Amortized Intelligence break-even promoter (N*)", () => {
  it("computes exact break-even N* = C_build / (p_skip * C_llm - C_recipe) and handles drift and non-positive savings", () => {
    // Hourly CI/PR check from R3-H4 Table 3.2: C_build=$0.25, p_skip=0.70, C_llm=$0.08, C_recipe=$0
    // Per-run saving = 0.056 -> N* = ceil(0.25 / 0.056) = ceil(4.4643) = 5 runs
    const hourly = computeBreakEvenRuns({
      buildCostUsd: 0.25,
      skipRate: 0.7,
      llmCostPerRunUsd: 0.08,
      recipeCostPerRunUsd: 0,
    });
    expect(hourly.netSavingsPerRunUsd).toBe(0.056);
    expect(hourly.breakEvenRunsExact).toBe(4.4643);
    expect(hourly.breakEvenRuns).toBe(5);

    // With recipe execution cost and drift cost:
    // 0.70 * 0.08 - 0.004 - 0.002 = 0.050 -> N* = 0.25 / 0.050 = 5
    const withDrift = computeBreakEvenRuns({
      buildCostUsd: 0.25,
      skipRate: 0.7,
      llmCostPerRunUsd: 0.08,
      recipeCostPerRunUsd: 0.004,
      driftCostPerRunUsd: 0.002,
    });
    expect(withDrift.netSavingsPerRunUsd).toBe(0.05);
    expect(withDrift.breakEvenRuns).toBe(5);

    // Non-positive savings (recipe costs more than expected LLM skip saving): never breaks even.
    const negative = computeBreakEvenRuns({
      buildCostUsd: 0.25,
      skipRate: 0.1,
      llmCostPerRunUsd: 0.02,
      recipeCostPerRunUsd: 0.005,
    });
    expect(negative.netSavingsPerRunUsd).toBeLessThanOrEqual(0);
    expect(negative.breakEvenRuns).toBeNull();
    expect(negative.breakEvenRunsExact).toBeNull();
  });

  it("ranks recurring candidates by 14-day net return and filters out one-off, low-frequency, disabled, and already-compiled routines", () => {
    const result = rankRecipeAmortizationCandidates([
      // High-frequency hourly PR check: 168 runs in 7d -> 336 runs in 14d, $0.08/run, p_skip=0.70
      // N* = 5, 14d net = 336 * 0.056 - 0.25 = $18.566
      {
        taskId: "task-hourly-ci",
        title: "Hourly CI & PR Queue Check",
        botThreadId: NICO,
        botName: "Nico",
        observedRuns: 168,
        observationWindowDays: 7,
        avgTokensPerRun: 18_000,
        avgUsdPerRun: 0.08,
        estimatedSkipRate: 0.7,
        scheduleType: "interval",
        enabled: true,
      },
      // Medium-frequency 6-hourly repo audit: 28 runs in 7d -> 56 runs in 14d, $0.18/run, p_skip=0.65
      // N* = ceil(0.25 / 0.117) = 3, 14d net = 56 * 0.117 - 0.25 = $6.302
      {
        taskId: "task-6h-audit",
        title: "6-Hour Dependency Drift Audit",
        botThreadId: ATLAS,
        botName: "Atlas",
        observedRuns: 28,
        observationWindowDays: 7,
        avgTokensPerRun: 35_000,
        avgUsdPerRun: 0.18,
        estimatedSkipRate: 0.65,
        scheduleType: "interval",
        enabled: true,
      },
      // One-off scheduled task: must always be filtered out.
      {
        taskId: "task-one-off",
        title: "One-Time Migration Check",
        botThreadId: NICO,
        botName: "Nico",
        observedRuns: 5,
        observationWindowDays: 7,
        avgTokensPerRun: 50_000,
        avgUsdPerRun: 0.5,
        estimatedSkipRate: 0.8,
        scheduleType: "once",
        enabled: true,
      },
      // Low-frequency cheap routine: 2 runs in 7d -> 4 runs in 14d, $0.04/run, p_skip=0.50 -> saving $0.02/run, N*=13
      // 4 < 1.5 * 13 -> fails to amortize in 14 days!
      {
        taskId: "task-low-freq",
        title: "Twice-Weekly Tiny Ping",
        botThreadId: ATLAS,
        botName: "Atlas",
        observedRuns: 2,
        observationWindowDays: 7,
        avgTokensPerRun: 6_000,
        avgUsdPerRun: 0.04,
        estimatedSkipRate: 0.5,
        scheduleType: "interval",
        enabled: true,
      },
      // Single observed run: insufficient frequency.
      {
        taskId: "task-single-run",
        title: "Rare Monthly Check",
        botThreadId: ATLAS,
        botName: "Atlas",
        observedRuns: 1,
        observationWindowDays: 7,
        avgTokensPerRun: 40_000,
        avgUsdPerRun: 0.4,
        estimatedSkipRate: 0.8,
        scheduleType: "fixed_time",
        enabled: true,
      },
      // Already compiled into a pre-check recipe: excluded.
      {
        taskId: "task-already-bound",
        title: "Already Compiled Health Check",
        botThreadId: NICO,
        botName: "Nico",
        observedRuns: 100,
        observationWindowDays: 7,
        avgTokensPerRun: 20_000,
        avgUsdPerRun: 0.1,
        estimatedSkipRate: 0.8,
        scheduleType: "interval",
        enabled: true,
        alreadyHasPreCheck: true,
      },
      // Disabled routine: excluded.
      {
        taskId: "task-disabled",
        title: "Paused Legacy Check",
        botThreadId: NICO,
        botName: "Nico",
        observedRuns: 50,
        observationWindowDays: 7,
        avgTokensPerRun: 25_000,
        avgUsdPerRun: 0.12,
        estimatedSkipRate: 0.75,
        scheduleType: "interval",
        enabled: false,
      },
    ]);

    expect(result.qualified.map((c) => c.taskId)).toEqual(["task-hourly-ci", "task-6h-audit"]);
    expect(result.qualified[0]?.breakEvenRuns).toBe(5);
    expect(result.qualified[0]?.expectedNetUsdHorizon).toBeCloseTo(18.566, 2);
    expect(result.qualified[1]?.breakEvenRuns).toBe(3);
    expect(result.qualified[1]?.expectedNetUsdHorizon).toBeCloseTo(6.302, 2);

    const rejectedById = new Map(result.rejected.map((c) => [c.taskId, c.rejectionReason]));
    expect(rejectedById.get("task-one-off")).toBe("one_off_schedule");
    expect(rejectedById.get("task-low-freq")).toBe("does_not_amortize_in_horizon");
    expect(rejectedById.get("task-single-run")).toBe("insufficient_frequency");
    expect(rejectedById.get("task-already-bound")).toBe("already_compiled");
    expect(rejectedById.get("task-disabled")).toBe("disabled_routine");
  });

  it("supports token-based break-even evaluation only when USD pricing is unavailable, never for known $0 or USD-losing workloads", () => {
    const localModel = evaluateRecipeAmortizationCandidate({
      taskId: "task-local-poll",
      title: "Local Model Status Poll",
      botThreadId: NICO,
      botName: "Nico",
      observedRuns: 20,
      observationWindowDays: 7,
      avgTokensPerRun: 12_000,
      avgUsdPerRun: null,
      estimatedSkipRate: 0.75,
      buildCostTokens: 15_000,
      scheduleType: "interval",
      enabled: true,
    });
    // Per run saved tokens = 0.75 * 12_000 = 9_000 -> N* = ceil(15_000 / 9_000) = 2 runs
    // 14d expected runs = 40 >= 1.5 * 2 -> amortizes cleanly!
    expect(localModel.amortizes).toBe(true);
    expect(localModel.breakEvenRuns).toBe(2);
    expect(localModel.expectedNetTokensHorizon).toBe(40 * 9_000 - 15_000);

    // Known $0 USD cost (usdPricingAvailable not false) MUST NOT qualify via token fallback.
    const knownZeroUsd = evaluateRecipeAmortizationCandidate({
      taskId: "task-known-zero",
      title: "Known Zero USD Routine",
      botThreadId: NICO,
      botName: "Nico",
      observedRuns: 50,
      observationWindowDays: 7,
      avgTokensPerRun: 20_000,
      avgUsdPerRun: 0,
      estimatedSkipRate: 0.8,
      scheduleType: "interval",
      enabled: true,
    });
    expect(knownZeroUsd.amortizes).toBe(false);
    expect(knownZeroUsd.rejectionReason).toBe("non_positive_savings");

    // Unavailable USD with positive recipe execution cost is USD-losing and MUST NOT qualify via tokens.
    const usdLosing = evaluateRecipeAmortizationCandidate({
      taskId: "task-usd-losing",
      title: "USD Losing Routine",
      botThreadId: NICO,
      botName: "Nico",
      observedRuns: 50,
      observationWindowDays: 7,
      avgTokensPerRun: 20_000,
      avgUsdPerRun: null,
      recipeExecCostUsd: 0.01,
      estimatedSkipRate: 0.8,
      scheduleType: "interval",
      enabled: true,
    });
    expect(usdLosing.amortizes).toBe(false);
    expect(usdLosing.rejectionReason).toBe("non_positive_savings");
  });

  it("guards non-finite inputs, rejects webhook schedules, and preserves full precision before rounding expectedNetUsdHorizon", () => {
    // High-frequency tiny per-run savings: 0.8 * 0.00005 = 0.00004/run (would round to 0 at 4 decimals!).
    // Across 10,000 runs in 14d: 10,000 * 0.00004 - 0.25 = +$0.15 net!
    const highFreqSmall = evaluateRecipeAmortizationCandidate({
      taskId: "task-micro-highfreq",
      title: "Micro Poll",
      botThreadId: NICO,
      botName: "Nico",
      observedRuns: 5_000,
      observationWindowDays: 7,
      avgTokensPerRun: 1_000,
      avgUsdPerRun: 0.00005,
      estimatedSkipRate: 0.8,
      buildCostUsd: 0.25,
      scheduleType: "interval",
      enabled: true,
    });
    expect(highFreqSmall.expectedNetUsdHorizon).toBeCloseTo(0.15, 4);
    expect(highFreqSmall.amortizes).toBe(true);

    // Webhook schedule is always rejected.
    const webhook = evaluateRecipeAmortizationCandidate({
      taskId: "task-webhook",
      title: "Webhook Handler",
      botThreadId: NICO,
      botName: "Nico",
      observedRuns: 100,
      observationWindowDays: 7,
      avgTokensPerRun: 20_000,
      avgUsdPerRun: 0.1,
      estimatedSkipRate: 0.8,
      scheduleType: "webhook",
      enabled: true,
    });
    expect(webhook.amortizes).toBe(false);
    expect(webhook.rejectionReason).toBe("webhook_schedule");

    // Non-finite numeric inputs (NaN / Infinity) never produce NaN outputs.
    const nonFinite = evaluateRecipeAmortizationCandidate({
      taskId: "task-nan",
      title: "NaN Guard",
      botThreadId: ATLAS,
      botName: "Atlas",
      observedRuns: Number.NaN,
      observationWindowDays: Number.POSITIVE_INFINITY,
      horizonDays: Number.NaN,
      avgTokensPerRun: Number.NaN,
      avgUsdPerRun: Number.POSITIVE_INFINITY,
      buildCostUsd: Number.NaN,
      buildCostTokens: Number.NaN,
      recipeExecCostUsd: Number.NaN,
      recipeExecCostTokens: Number.NaN,
      driftCostPerRunUsd: Number.NaN,
      safetyMargin: Number.NaN,
      scheduleType: "interval",
      enabled: true,
    });
    expect(Number.isFinite(nonFinite.horizonDays)).toBe(true);
    expect(Number.isFinite(nonFinite.expectedRunsHorizon)).toBe(true);
    expect(Number.isFinite(nonFinite.expectedNetUsdHorizon)).toBe(true);
    expect(Number.isFinite(nonFinite.expectedNetTokensHorizon)).toBe(true);
    expect(nonFinite.amortizes).toBe(false);
  });
});
