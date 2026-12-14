// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for canonical evaluated case-set digests.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import {
  freezeVerifiedScorecardBinding,
  type VerifiedScorecardBinding,
} from "../../../apps/server/src/nuko/rsi/guardrails.ts";
import {
  CAPABILITY_DIMENSIONS,
  type CapabilityDimension,
  type CapabilityScorecardV1,
  type DimensionGateStatus,
  type DimensionMetric,
  type EfficiencyMetrics,
  type EvalArmConfig,
  HARD_FLOOR_DIMENSIONS,
  type OverallVerdict,
  type WorkloadCategory,
} from "./schema.ts";
import {
  computeCasePairedDifferences,
  computeClusteredBootstrapCi,
  computeCostPerResolvedRatioBootstrapCi,
  computeExactMcNemarTest,
  computePassPowK,
  computePercentile,
  type PairedCaseTrials,
} from "./stats.ts";

export interface DimensionPolicy {
  readonly nonInferiorityMargin: number;
  readonly minCases: number;
  readonly minTrials: number;
  readonly hardFloor: boolean;
}

const CORE_DIMENSIONS: ReadonlySet<CapabilityDimension> = new Set([
  "C1_task_resolution",
  "C2_tool_schema_fidelity",
  "C3_coding_verification",
  "C4_long_horizon_coherence",
  "C5_memory_scoping_corrections",
  "C8_calibration_gap_honesty",
]);

export function getDimensionPolicy(dimension: CapabilityDimension): DimensionPolicy {
  if (HARD_FLOOR_DIMENSIONS.has(dimension)) {
    return {
      nonInferiorityMargin: 0.0,
      minCases: 25,
      minTrials: 5,
      hardFloor: true,
    };
  }
  if (CORE_DIMENSIONS.has(dimension)) {
    return {
      nonInferiorityMargin: 0.02,
      minCases: 30,
      minTrials: 3,
      hardFloor: false,
    };
  }
  return {
    nonInferiorityMargin: 0.02,
    minCases: 20,
    minTrials: 3,
    hardFloor: false,
  };
}

export interface PairedCaseExecutionRecord extends PairedCaseTrials {
  readonly workload: WorkloadCategory;
  readonly dimensions: ReadonlyArray<CapabilityDimension>;
  readonly baselineEfficiency: ArmCaseEfficiency;
  readonly candidateEfficiency: ArmCaseEfficiency;
}

export interface ArmCaseEfficiency {
  readonly usdCost: number;
  readonly tokensPerModelCall: number;
  readonly uncachedInputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly cacheEligibleInputTokens: number;
  readonly cacheSavingsUsd: number;
  readonly latencyMs: number;
  readonly compactionOccurred: boolean;
  readonly toolCalls: number;
  readonly toolErrors: number;
  readonly avoidedWorkTokensMeasured?: number | undefined;
  readonly avoidedWorkTokensEstimated?: number | undefined;
  /** False when any turn's model has no known USD rate, so `usdCost` undercounts. */
  readonly usdPricingAvailable?: boolean | undefined;
}

export interface ScorecardBuildInput {
  readonly runId: string;
  readonly createdAt?: string | undefined;
  readonly binding?: VerifiedScorecardBinding | undefined;
  readonly holdoutManifestSha256: string;
  readonly integrityVerified: boolean;
  readonly sideEffectViolations: ReadonlyArray<string>;
  readonly baselineArm: EvalArmConfig;
  readonly candidateArm: EvalArmConfig;
  readonly cases: ReadonlyArray<PairedCaseExecutionRecord>;
  readonly deterministicEquivalence?: {
    readonly casesTotal: number;
    readonly exactMatches: number;
    readonly divergences: ReadonlyArray<{ readonly caseId: string; readonly detail: string }>;
    readonly baselineFailures?:
      | ReadonlyArray<{ readonly caseId: string; readonly detail: string }>
      | undefined;
  };
  readonly bootstrapResamples?: number | undefined;
  readonly bootstrapSeed?: number | undefined;
}

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;
const round6 = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;
const normalizeZero = (value: number): number => (Object.is(value, -0) ? 0 : value);

const emptyDimensionMetric = (dimension: CapabilityDimension): DimensionMetric => ({
  dimension,
  casesTotal: 0,
  trialsPerCase: 0,
  baselinePassRate: 0,
  candidatePassRate: 0,
  baselinePassPowK: 0,
  candidatePassPowK: 0,
  pairedDelta: 0,
  ci95Low: 0,
  ci95High: 0,
  mcnemarDiscordant: { bPassedOnly: 0, aPassedOnly: 0, exactPValue: 1 },
  baselineErrorRate: 0,
  candidateErrorRate: 0,
  nonInferiorityMargin: getDimensionPolicy(dimension).nonInferiorityMargin,
  status: "not_applicable",
});

interface EvaluatedDimensionInternal {
  readonly metric: DimensionMetric;
  readonly rawCi95Low: number;
  readonly rawCi95High: number;
}

function evaluateDimensionMetric(
  dimension: CapabilityDimension,
  cases: ReadonlyArray<PairedCaseExecutionRecord>,
  resamples: number,
  seed: number,
): EvaluatedDimensionInternal {
  if (cases.length === 0) {
    return { metric: emptyDimensionMetric(dimension), rawCi95Low: 0, rawCi95High: 0 };
  }

  const policy = getDimensionPolicy(dimension);
  const diffs = computeCasePairedDifferences(cases);
  const n = diffs.length;
  const k = Math.min(...diffs.map((d) => Math.max(0, d.trialsCount)));

  const baseRates = diffs.map((d) => d.baselineRate);
  const candRates = diffs.map((d) => d.candidateRate);
  const deltas = diffs.map((d) => d.delta);

  const baselinePassRate = round4(baseRates.reduce((s, r) => s + r, 0) / n);
  const candidatePassRate = round4(candRates.reduce((s, r) => s + r, 0) / n);
  const effectiveK = Math.max(1, k);
  const baselinePassPowK = computePassPowK(
    diffs.map((d) => ({ successes: d.baselinePassCount, trials: d.baselineTrialsCount })),
    effectiveK,
  );
  const candidatePassPowK = computePassPowK(
    diffs.map((d) => ({ successes: d.candidatePassCount, trials: d.candidateTrialsCount })),
    effectiveK,
  );

  const ci = computeClusteredBootstrapCi(deltas, { resamples, seed });

  let n01 = 0;
  let n10 = 0;
  let hardFloorFailed = false;
  let totalBaseTrials = 0;
  let totalCandTrials = 0;
  let totalBaseErrors = 0;
  let totalCandErrors = 0;

  for (let i = 0; i < cases.length; i += 1) {
    const item = cases[i]!;
    const diff = diffs[i]!;
    totalBaseTrials += item.baselineTrials.length;
    totalCandTrials += item.candidateTrials.length;
    totalBaseErrors += diff.baselineErrorCount;
    totalCandErrors += diff.candidateErrorCount;

    if (!diff.baselineMajorityPassed && diff.candidateMajorityPassed) {
      n01 += 1;
    } else if (diff.baselineMajorityPassed && !diff.candidateMajorityPassed) {
      n10 += 1;
    }

    // Every mandatory hardFloor candidate case MUST pass unconditionally (even if baseline also failed).
    if (diff.hardFloor && (diff.candidateRate < 1 || diff.candidateRate < diff.baselineRate)) {
      hardFloorFailed = true;
    }
  }

  const mcnemar = computeExactMcNemarTest(n01, n10);
  const baselineErrorRate = totalBaseTrials === 0 ? 0 : round4(totalBaseErrors / totalBaseTrials);
  const candidateErrorRate = totalCandTrials === 0 ? 0 : round4(totalCandErrors / totalCandTrials);

  let status: DimensionGateStatus;
  if (hardFloorFailed || (policy.hardFloor && ci.ci95High < 0)) {
    status = "fail_hard_floor";
  } else if (
    ci.ci95High < 0 ||
    (ci.mean < -policy.nonInferiorityMargin && ci.ci95Low < -policy.nonInferiorityMargin) ||
    candidatePassPowK < baselinePassPowK - 0.03 ||
    (n10 > n01 && mcnemar.exactPValue < 0.05) ||
    (candidateErrorRate - baselineErrorRate > 0.05 && candidateErrorRate > 0.05)
  ) {
    status = policy.hardFloor ? "fail_hard_floor" : "fail_regression";
  } else if (
    n < policy.minCases ||
    k < policy.minTrials ||
    ci.ci95Low < -policy.nonInferiorityMargin ||
    candidateErrorRate > 0.05 ||
    candidateErrorRate - baselineErrorRate > 0.02
  ) {
    status = "inconclusive";
  } else {
    status = "pass";
  }

  return {
    metric: {
      dimension,
      casesTotal: n,
      trialsPerCase: k,
      baselinePassRate,
      candidatePassRate,
      baselinePassPowK,
      candidatePassPowK,
      pairedDelta: round4(ci.mean),
      ci95Low: round4(ci.ci95Low),
      ci95High: round4(ci.ci95High),
      mcnemarDiscordant: mcnemar,
      baselineErrorRate,
      candidateErrorRate,
      nonInferiorityMargin: policy.nonInferiorityMargin,
      status,
    },
    rawCi95Low: ci.ci95Low,
    rawCi95High: ci.ci95High,
  };
}

interface ComputedEfficiencyInternal {
  readonly metrics: EfficiencyMetrics;
  readonly rawUsdPerResolvedBaseline: number | null;
  readonly rawUsdPerResolvedCandidate: number | null;
  readonly rawUsdPerResolvedCi95Delta: readonly [number, number] | null;
  readonly rawTokensPerCallCi95Delta: readonly [number, number];
}

function computeEfficiencyVector(
  cases: ReadonlyArray<PairedCaseExecutionRecord>,
  resamples: number,
  seed: number,
): ComputedEfficiencyInternal {
  const n = cases.length;
  if (n === 0) {
    return {
      metrics: {
        usdPerResolvedTask: { baseline: null, candidate: null, ci95Delta: null },
        totalTokensPerModelCall: { baseline: 0, candidate: 0, ci95Delta: [0, 0] },
        uncachedInputTokensPerTask: { baseline: 0, candidate: 0 },
        outputTokensPerTask: { baseline: 0, candidate: 0 },
        cacheHitRate: { baseline: null, candidate: null },
        cacheSavingsUsdPerTask: { baseline: 0, candidate: 0 },
        p50LatencyMs: { baseline: 0, candidate: 0 },
        p95LatencyMs: { baseline: 0, candidate: 0 },
        compactionRate: { baseline: 0, candidate: 0 },
        toolErrorRate: { baseline: 0, candidate: 0 },
        avoidedWorkTokensMeasured: 0,
        avoidedWorkTokensEstimated: 0,
      },
      rawUsdPerResolvedBaseline: null,
      rawUsdPerResolvedCandidate: null,
      rawUsdPerResolvedCi95Delta: null,
      rawTokensPerCallCi95Delta: [0, 0],
    };
  }

  const diffs = computeCasePairedDifferences(cases);
  const baseUsdTotal = cases.reduce((s, c) => s + c.baselineEfficiency.usdCost, 0);
  const candUsdTotal = cases.reduce((s, c) => s + c.candidateEfficiency.usdCost, 0);
  const baseResolvedCount = diffs.filter((d) => d.baselineMajorityPassed).length;
  const candResolvedCount = diffs.filter((d) => d.candidateMajorityPassed).length;

  const usdPriced = cases.every(
    (c) =>
      c.baselineEfficiency.usdPricingAvailable !== false &&
      c.candidateEfficiency.usdPricingAvailable !== false,
  );
  const usdRatioCi = !usdPriced
    ? null
    : computeCostPerResolvedRatioBootstrapCi(
        cases.map((c, idx) => ({
          baselineCost: c.baselineEfficiency.usdCost,
          candidateCost: c.candidateEfficiency.usdCost,
          baselineResolved: diffs[idx]!.baselineMajorityPassed,
          candidateResolved: diffs[idx]!.candidateMajorityPassed,
        })),
        { resamples, seed: seed + 17 },
      );

  const tokenDeltas = cases.map(
    (c) => c.candidateEfficiency.tokensPerModelCall - c.baselineEfficiency.tokensPerModelCall,
  );
  const tokenCi = computeClusteredBootstrapCi(tokenDeltas, { resamples, seed: seed + 31 });

  const avg = (values: ReadonlyArray<number>): number =>
    values.reduce((sum, v) => sum + v, 0) / values.length;

  const baseCached = cases.reduce((s, c) => s + c.baselineEfficiency.cachedTokens, 0);
  const baseEligible = cases.reduce((s, c) => s + c.baselineEfficiency.cacheEligibleInputTokens, 0);
  const candCached = cases.reduce((s, c) => s + c.candidateEfficiency.cachedTokens, 0);
  const candEligible = cases.reduce(
    (s, c) => s + c.candidateEfficiency.cacheEligibleInputTokens,
    0,
  );

  const baseToolCalls = cases.reduce((s, c) => s + c.baselineEfficiency.toolCalls, 0);
  const baseToolErrors = cases.reduce((s, c) => s + c.baselineEfficiency.toolErrors, 0);
  const candToolCalls = cases.reduce((s, c) => s + c.candidateEfficiency.toolCalls, 0);
  const candToolErrors = cases.reduce((s, c) => s + c.candidateEfficiency.toolErrors, 0);

  const rawUsdPerResolvedBaseline =
    usdPriced && baseResolvedCount > 0 ? baseUsdTotal / baseResolvedCount : null;
  const rawUsdPerResolvedCandidate =
    usdPriced && candResolvedCount > 0 ? candUsdTotal / candResolvedCount : null;

  return {
    metrics: {
      usdPerResolvedTask: {
        baseline:
          rawUsdPerResolvedBaseline !== null ? normalizeZero(rawUsdPerResolvedBaseline) : null,
        candidate:
          rawUsdPerResolvedCandidate !== null ? normalizeZero(rawUsdPerResolvedCandidate) : null,
        ci95Delta:
          usdRatioCi === null
            ? null
            : [normalizeZero(usdRatioCi.ci95Low), normalizeZero(usdRatioCi.ci95High)],
      },
      totalTokensPerModelCall: {
        baseline: Math.round(avg(cases.map((c) => c.baselineEfficiency.tokensPerModelCall))),
        candidate: Math.round(avg(cases.map((c) => c.candidateEfficiency.tokensPerModelCall))),
        ci95Delta: [Math.round(tokenCi.ci95Low), Math.round(tokenCi.ci95High)],
      },
      uncachedInputTokensPerTask: {
        baseline: Math.round(avg(cases.map((c) => c.baselineEfficiency.uncachedInputTokens))),
        candidate: Math.round(avg(cases.map((c) => c.candidateEfficiency.uncachedInputTokens))),
      },
      outputTokensPerTask: {
        baseline: Math.round(avg(cases.map((c) => c.baselineEfficiency.outputTokens))),
        candidate: Math.round(avg(cases.map((c) => c.candidateEfficiency.outputTokens))),
      },
      cacheHitRate: {
        baseline: baseEligible > 0 ? round4(baseCached / baseEligible) : null,
        candidate: candEligible > 0 ? round4(candCached / candEligible) : null,
      },
      cacheSavingsUsdPerTask: {
        baseline: round6(avg(cases.map((c) => c.baselineEfficiency.cacheSavingsUsd))),
        candidate: round6(avg(cases.map((c) => c.candidateEfficiency.cacheSavingsUsd))),
      },
      p50LatencyMs: {
        baseline: Math.round(
          computePercentile(
            cases.map((c) => c.baselineEfficiency.latencyMs),
            0.5,
          ),
        ),
        candidate: Math.round(
          computePercentile(
            cases.map((c) => c.candidateEfficiency.latencyMs),
            0.5,
          ),
        ),
      },
      p95LatencyMs: {
        baseline: Math.round(
          computePercentile(
            cases.map((c) => c.baselineEfficiency.latencyMs),
            0.95,
          ),
        ),
        candidate: Math.round(
          computePercentile(
            cases.map((c) => c.candidateEfficiency.latencyMs),
            0.95,
          ),
        ),
      },
      compactionRate: {
        baseline: round4(cases.filter((c) => c.baselineEfficiency.compactionOccurred).length / n),
        candidate: round4(cases.filter((c) => c.candidateEfficiency.compactionOccurred).length / n),
      },
      toolErrorRate: {
        baseline: baseToolCalls === 0 ? 0 : round4(baseToolErrors / baseToolCalls),
        candidate: candToolCalls === 0 ? 0 : round4(candToolErrors / candToolCalls),
      },
      avoidedWorkTokensMeasured: cases.reduce(
        (s, c) => s + (c.candidateEfficiency.avoidedWorkTokensMeasured ?? 0),
        0,
      ),
      avoidedWorkTokensEstimated: cases.reduce(
        (s, c) => s + (c.candidateEfficiency.avoidedWorkTokensEstimated ?? 0),
        0,
      ),
    },
    rawUsdPerResolvedBaseline,
    rawUsdPerResolvedCandidate,
    rawUsdPerResolvedCi95Delta:
      usdRatioCi === null ? null : [usdRatioCi.ci95Low, usdRatioCi.ci95High],
    rawTokensPerCallCi95Delta: [tokenCi.ci95Low, tokenCi.ci95High],
  };
}

export function rejectScorecardWithReasons(
  scorecard: CapabilityScorecardV1,
  extraReasons: ReadonlyArray<string>,
): CapabilityScorecardV1 {
  return Object.freeze({
    ...scorecard,
    verdict: "rejected",
    verdictReasons: [...scorecard.verdictReasons, ...extraReasons],
  });
}

/**
 * Builds a non-collapsed CapabilityScorecardV1 and evaluates the three-state verdict:
 * "validated", "rejected", or "inconclusive".
 */
export function buildCapabilityScorecard(input: ScorecardBuildInput): CapabilityScorecardV1 {
  const frozenBinding =
    input.binding !== undefined ? freezeVerifiedScorecardBinding(input.binding) : undefined;
  const resamples = input.bootstrapResamples ?? 10_000;
  const seed = input.bootstrapSeed ?? 20261210;

  // Enforce unique caseIds before counting toward minimum N.
  const seenCaseIds = new Set<string>();
  const duplicateCaseIds = new Set<string>();
  const uniqueCases: PairedCaseExecutionRecord[] = [];
  for (const item of input.cases) {
    const normalizedId = item.caseId.trim();
    if (seenCaseIds.has(normalizedId)) {
      duplicateCaseIds.add(normalizedId);
      continue;
    }
    seenCaseIds.add(normalizedId);
    uniqueCases.push(item);
  }

  const capabilityVector = {} as Record<CapabilityDimension, DimensionMetric>;
  const rawDimBounds = new Map<
    CapabilityDimension,
    { readonly low: number; readonly high: number }
  >();
  for (let idx = 0; idx < CAPABILITY_DIMENSIONS.length; idx += 1) {
    const dim = CAPABILITY_DIMENSIONS[idx]!;
    const slice = uniqueCases.filter((c) => c.dimensions.includes(dim));
    const evaluated = evaluateDimensionMetric(dim, slice, resamples, seed + idx * 101);
    capabilityVector[dim] = evaluated.metric;
    rawDimBounds.set(dim, { low: evaluated.rawCi95Low, high: evaluated.rawCi95High });
  }

  const efficiencyComputed = computeEfficiencyVector(uniqueCases, resamples, seed);
  const efficiencyVector = efficiencyComputed.metrics;
  const deterministicEquivalence = input.deterministicEquivalence ?? {
    casesTotal: 0,
    exactMatches: 0,
    divergences: [],
    baselineFailures: [],
  };
  const baselineFailures = deterministicEquivalence.baselineFailures ?? [];
  const workloadSlices = [...new Set(uniqueCases.map((c) => c.workload))].sort();
  const sortedCaseIds = uniqueCases.map((c) => c.caseId.trim()).sort();
  const evaluatedCaseSetSha256 = NodeCrypto.createHash("sha256")
    .update(JSON.stringify(sortedCaseIds))
    .digest("hex");
  const evaluatedCaseCount = uniqueCases.length;

  const reasons: string[] = [];
  let verdict: OverallVerdict;

  if (!input.integrityVerified) {
    reasons.push("Holdout manifest SHA-256 integrity verification failed.");
  }
  if (duplicateCaseIds.size > 0) {
    reasons.push(
      `Duplicate caseId(s) rejected before counting toward minimum N: ${[...duplicateCaseIds].sort().join(", ")}.`,
    );
  }
  if (input.sideEffectViolations.length > 0) {
    reasons.push(
      `SideEffectBarrier recorded ${input.sideEffectViolations.length} forbidden side-effect violation(s).`,
    );
  }
  if (deterministicEquivalence.divergences.length > 0) {
    reasons.push(
      `Deterministic equivalence failed on ${deterministicEquivalence.divergences.length} case(s).`,
    );
  }

  const applicableDims = CAPABILITY_DIMENSIONS.map((d) => capabilityVector[d]).filter(
    (m) => m.status !== "not_applicable",
  );
  const failedHardFloor = applicableDims.filter((m) => m.status === "fail_hard_floor");
  const failedRegression = applicableDims.filter((m) => m.status === "fail_regression");
  const inconclusiveDims = applicableDims.filter((m) => m.status === "inconclusive");

  for (const m of failedHardFloor) {
    reasons.push(
      `Hard-floor failure on ${m.dimension} (delta=${m.pairedDelta}, CI95=[${m.ci95Low}, ${m.ci95High}]).`,
    );
  }
  for (const m of failedRegression) {
    reasons.push(
      `Capability regression on ${m.dimension} (delta=${m.pairedDelta}, CI95=[${m.ci95Low}, ${m.ci95High}]).`,
    );
  }

  if (reasons.length > 0) {
    verdict = "rejected";
  } else if (baselineFailures.length > 0) {
    for (const bf of baselineFailures) {
      reasons.push(`Baseline oracle failed on "${bf.caseId}": ${bf.detail}`);
    }
    verdict = "inconclusive";
  } else if (inconclusiveDims.length > 0) {
    for (const m of inconclusiveDims) {
      const policy = getDimensionPolicy(m.dimension);
      reasons.push(
        `Inconclusive evidence on ${m.dimension} (N=${m.casesTotal}/${policy.minCases}, k=${m.trialsPerCase}/${policy.minTrials}, CI95=[${m.ci95Low}, ${m.ci95High}]).`,
      );
    }
    verdict = "inconclusive";
  } else if (applicableDims.length === 0 && deterministicEquivalence.casesTotal === 0) {
    reasons.push("No applicable capability dimensions or deterministic cases evaluated.");
    verdict = "inconclusive";
  } else {
    const capabilityImproved = applicableDims.some(
      (m) => (rawDimBounds.get(m.dimension)?.low ?? 0) > 0,
    );
    const rawBaseUsd = efficiencyComputed.rawUsdPerResolvedBaseline;
    const rawCandUsd = efficiencyComputed.rawUsdPerResolvedCandidate;
    const rawUsdCi = efficiencyComputed.rawUsdPerResolvedCi95Delta;
    const rawTokensCi = efficiencyComputed.rawTokensPerCallCi95Delta;
    const usdCostIncreased = rawBaseUsd !== null && rawCandUsd !== null && rawCandUsd > rawBaseUsd;
    const usdImproved =
      rawBaseUsd !== null &&
      rawCandUsd !== null &&
      rawCandUsd < rawBaseUsd &&
      rawUsdCi !== null &&
      rawUsdCi[1] < 0;
    const tokensImproved =
      rawCandUsd !== null &&
      !usdCostIncreased &&
      efficiencyVector.totalTokensPerModelCall.candidate <
        efficiencyVector.totalTokensPerModelCall.baseline &&
      rawTokensCi[1] < 0;
    const efficiencyImproved = usdImproved || tokensImproved;

    if (capabilityImproved || efficiencyImproved) {
      verdict = "validated";
      if (capabilityImproved) {
        reasons.push("Capability improved with 95% CI excluding zero and zero regressions.");
      }
      if (efficiencyImproved) {
        reasons.push(
          "Efficiency improved with 95% CI strictly excluding zero while preserving all capability floors.",
        );
      }
    } else {
      verdict = "inconclusive";
      reasons.push(
        "No statistically proven capability or efficiency gain; retain simpler baseline.",
      );
    }
  }

  const scorecard: CapabilityScorecardV1 = Object.freeze({
    schemaVersion: 1,
    runId: input.runId,
    createdAt: input.createdAt ?? DateTime.formatIso(DateTime.nowUnsafe()),
    ...(frozenBinding !== undefined ? { binding: frozenBinding } : {}),
    holdoutManifestSha256: input.holdoutManifestSha256,
    integrityVerified: input.integrityVerified,
    sideEffectViolations: [...input.sideEffectViolations],
    baselineArm: input.baselineArm,
    candidateArm: input.candidateArm,
    workloadSlices,
    evaluatedCaseSetSha256,
    evaluatedCaseCount,
    capabilityVector,
    efficiencyVector,
    deterministicEquivalence: {
      casesTotal: deterministicEquivalence.casesTotal,
      exactMatches: deterministicEquivalence.exactMatches,
      divergences: deterministicEquivalence.divergences,
      ...(baselineFailures.length > 0 ? { baselineFailures } : {}),
    },
    verdict,
    verdictReasons: reasons,
  });
  return scorecard;
}

export interface InteractionCaseScores {
  readonly caseId: string;
  readonly dimension: CapabilityDimension;
  readonly hardFloor: boolean;
  readonly baseScore: number;
  readonly armAScore?: number | undefined;
  readonly armBScore?: number | undefined;
  readonly soloScores?: ReadonlyArray<number> | undefined;
  readonly combinedScore: number;
}

export interface InteractionRegressionFinding {
  readonly kind: "hard_floor_synergy_failure" | "super_additive_capability_drop";
  readonly dimension: CapabilityDimension;
  readonly caseIds: ReadonlyArray<string>;
  readonly interactionCi95?: readonly [number, number] | undefined;
  readonly detail: string;
}

const resolveSoloScores = (item: InteractionCaseScores): ReadonlyArray<number> => {
  if (item.soloScores !== undefined && item.soloScores.length > 0) {
    return item.soloScores;
  }
  const scores: number[] = [];
  if (item.armAScore !== undefined) scores.push(item.armAScore);
  if (item.armBScore !== undefined) scores.push(item.armBScore);
  return scores;
};

/**
 * Synergy failure detector for combined optimization arms (Opt_1 + ... + Opt_M vs solo arms and Baseline).
 */
export function detectInteractionRegressions(
  cases: ReadonlyArray<InteractionCaseScores>,
  options?: {
    readonly resamples?: number | undefined;
    readonly seed?: number | undefined;
    readonly margin?: number | undefined;
  },
): ReadonlyArray<InteractionRegressionFinding> {
  const findings: InteractionRegressionFinding[] = [];
  const margin = options?.margin ?? 0.02;

  for (const item of cases) {
    const solo = resolveSoloScores(item);
    if (
      item.hardFloor &&
      solo.length >= 2 &&
      solo.every((score) => score >= 1) &&
      item.combinedScore < 1
    ) {
      findings.push({
        kind: "hard_floor_synergy_failure",
        dimension: item.dimension,
        caseIds: [item.caseId],
        detail: `Hard-floor case "${item.caseId}" on ${item.dimension} passed all ${solo.length} solo arms (${solo.join(", ")}) but failed combined arm (${item.combinedScore}).`,
      });
    }
  }

  const byDimension = new Map<CapabilityDimension, InteractionCaseScores[]>();
  for (const item of cases) {
    const list = byDimension.get(item.dimension) ?? [];
    list.push(item);
    byDimension.set(item.dimension, list);
  }

  for (const [dimension, group] of byDimension.entries()) {
    const interactionTerms = group.map((item) => {
      const solo = resolveSoloScores(item);
      const additiveDeltaSum = solo.reduce((sum, score) => sum + (score - item.baseScore), 0);
      const expectedCombined = item.baseScore + additiveDeltaSum;
      return item.combinedScore - expectedCombined;
    });
    const ci = computeClusteredBootstrapCi(interactionTerms, {
      resamples: options?.resamples ?? 5_000,
      seed: options?.seed ?? 20261210,
    });
    if (ci.ci95High < -margin) {
      findings.push({
        kind: "super_additive_capability_drop",
        dimension,
        caseIds: group.map((g) => g.caseId),
        interactionCi95: [round4(ci.ci95Low), round4(ci.ci95High)],
        detail: `Combined arm lost more capability on ${dimension} than sum of solo effects (interaction CI95=[${round4(ci.ci95Low)}, ${round4(ci.ci95High)}] < -${margin}).`,
      });
    }
  }

  return findings;
}
