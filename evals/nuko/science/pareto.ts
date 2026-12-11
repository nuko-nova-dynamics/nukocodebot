import {
  CAPABILITY_DIMENSIONS,
  type CapabilityDimension,
  type CapabilityScorecardV1,
  type ParetoDimensionSummary,
  type ParetoPointV1,
  type WorkloadCategory,
} from "./schema.ts";

export interface FrontierClassification {
  readonly admissibleFrontier: ReadonlyArray<ParetoPointV1>;
  readonly admissibleDominated: ReadonlyArray<{
    readonly point: ParetoPointV1;
    readonly dominatedBy: ReadonlyArray<string>;
  }>;
  readonly excludedInvalid: ReadonlyArray<{
    readonly point: ParetoPointV1;
    readonly reason: "rejected_capability_gate" | "inconclusive_evidence";
  }>;
}

export const EPS_CAP = 0.005;
export const EPS_REL_EFF = 0.02;

/**
 * Returns true only when two Pareto points share the same holdout manifest hash,
 * exact sorted workload set, evaluated case-set coverage, exact evaluated capability coverage,
 * and finite efficiency metrics.
 */
export function areComparableParetoPoints(a: ParetoPointV1, b: ParetoPointV1): boolean {
  if (
    typeof a.holdoutManifestSha256 !== "string" ||
    a.holdoutManifestSha256.trim() === "" ||
    a.holdoutManifestSha256 !== b.holdoutManifestSha256
  ) {
    return false;
  }
  if (a.workloadSlice !== b.workloadSlice) {
    return false;
  }
  if (
    !Array.isArray(a.workloadSlices) ||
    !Array.isArray(b.workloadSlices) ||
    a.workloadSlices.length === 0 ||
    a.workloadSlices.length !== b.workloadSlices.length
  ) {
    return false;
  }
  const aWorkloads = [...new Set(a.workloadSlices)].sort();
  const bWorkloads = [...new Set(b.workloadSlices)].sort();
  if (
    aWorkloads.length !== a.workloadSlices.length ||
    bWorkloads.length !== b.workloadSlices.length ||
    aWorkloads.length !== bWorkloads.length ||
    aWorkloads.some((workload, idx) => workload !== bWorkloads[idx])
  ) {
    return false;
  }
  if (
    typeof a.evaluatedCaseSetSha256 !== "string" ||
    a.evaluatedCaseSetSha256.trim() === "" ||
    a.evaluatedCaseSetSha256 !== b.evaluatedCaseSetSha256 ||
    !Number.isInteger(a.evaluatedCaseCount) ||
    a.evaluatedCaseCount <= 0 ||
    a.evaluatedCaseCount !== b.evaluatedCaseCount
  ) {
    return false;
  }
  if (
    a.efficiency.usdPerResolvedTask === null ||
    b.efficiency.usdPerResolvedTask === null ||
    !Number.isFinite(a.efficiency.usdPerResolvedTask) ||
    !Number.isFinite(b.efficiency.usdPerResolvedTask) ||
    !Number.isFinite(a.efficiency.tokensPerModelCall) ||
    !Number.isFinite(b.efficiency.tokensPerModelCall) ||
    !Number.isFinite(a.efficiency.p95LatencyMs) ||
    !Number.isFinite(b.efficiency.p95LatencyMs)
  ) {
    return false;
  }

  let evaluatedCount = 0;
  for (const dim of CAPABILITY_DIMENSIONS) {
    const aDim = a.capabilityVector[dim] ?? null;
    const bDim = b.capabilityVector[dim] ?? null;
    if ((aDim === null) !== (bDim === null)) {
      return false;
    }
    if (aDim !== null) {
      if (!Number.isFinite(aDim.passRate) || !Number.isFinite(bDim!.passRate)) {
        return false;
      }
      if (
        (aDim.casesTotal !== undefined || bDim!.casesTotal !== undefined) &&
        aDim.casesTotal !== bDim!.casesTotal
      ) {
        return false;
      }
      evaluatedCount += 1;
    }
  }
  return evaluatedCount > 0;
}

/**
 * Returns true when point A and point B are directly comparable (same manifest hash, workload slice,
 * and capability coverage), A is no worse than B on every evaluated capability dimension (within EPS_CAP)
 * and efficiency objective (within EPS_REL_EFF), and strictly better on at least one objective.
 */
export function dominates(a: ParetoPointV1, b: ParetoPointV1): boolean {
  if (!areComparableParetoPoints(a, b)) {
    return false;
  }

  let strictlyBetter = false;

  for (const dim of CAPABILITY_DIMENSIONS) {
    const aDim = a.capabilityVector[dim] ?? null;
    const bDim = b.capabilityVector[dim] ?? null;
    if (aDim === null || bDim === null) continue;
    const aRate = aDim.passRate;
    const bRate = bDim.passRate;
    if (aRate < bRate - EPS_CAP) return false;
    if (aRate > bRate + EPS_CAP) strictlyBetter = true;
  }

  const effPairs: ReadonlyArray<readonly [number, number]> = [
    [a.efficiency.usdPerResolvedTask!, b.efficiency.usdPerResolvedTask!],
    [a.efficiency.tokensPerModelCall, b.efficiency.tokensPerModelCall],
    [a.efficiency.p95LatencyMs, b.efficiency.p95LatencyMs],
  ];

  for (const [aVal, bVal] of effPairs) {
    if (aVal > bVal * (1 + EPS_REL_EFF)) return false;
    if (aVal < bVal * (1 - EPS_REL_EFF)) strictlyBetter = true;
  }

  return strictlyBetter;
}

/**
 * Capability-filtered Pareto frontier computation.
 * Fails closed: ONLY points with `gateVerdict === "validated"` and valid metrics enter dominance checks.
 */
export function computeParetoFrontier(
  points: ReadonlyArray<ParetoPointV1>,
): FrontierClassification {
  const excludedInvalid: Array<{
    readonly point: ParetoPointV1;
    readonly reason: "rejected_capability_gate" | "inconclusive_evidence";
  }> = [];
  const admissible: ParetoPointV1[] = [];

  for (const point of points) {
    if (point.gateVerdict === "validated") {
      admissible.push(point);
    } else if (point.gateVerdict === "inconclusive") {
      excludedInvalid.push({ point, reason: "inconclusive_evidence" });
    } else {
      excludedInvalid.push({ point, reason: "rejected_capability_gate" });
    }
  }

  const admissibleFrontier: ParetoPointV1[] = [];
  const admissibleDominated: Array<{
    readonly point: ParetoPointV1;
    readonly dominatedBy: ReadonlyArray<string>;
  }> = [];

  for (const candidate of admissible) {
    const dominators = admissible
      .filter(
        (other) => other.architectureId !== candidate.architectureId && dominates(other, candidate),
      )
      .map((other) => other.architectureId);
    if (dominators.length === 0) {
      admissibleFrontier.push(candidate);
    } else {
      admissibleDominated.push({ point: candidate, dominatedBy: dominators });
    }
  }

  return { admissibleFrontier, admissibleDominated, excludedInvalid };
}

export function scorecardToParetoPoint(
  scorecard: CapabilityScorecardV1,
  meta: {
    readonly architectureId: string;
    readonly effortProfile: string;
    readonly activeOptimizations: ReadonlyArray<string>;
    readonly workloadSlice?: WorkloadCategory | "all_workloads" | undefined;
  },
): ParetoPointV1 {
  const capVec = {} as Record<CapabilityDimension, ParetoDimensionSummary | null>;
  const evaluatedRates: number[] = [];

  for (const dim of CAPABILITY_DIMENSIONS) {
    const metric = scorecard.capabilityVector[dim];
    if (metric.status === "not_applicable") {
      capVec[dim] = null;
    } else {
      capVec[dim] = {
        passRate: metric.candidatePassRate,
        passPowK: metric.candidatePassPowK,
        ci95: [metric.ci95Low, metric.ci95High],
        casesTotal: metric.casesTotal,
      };
      evaluatedRates.push(metric.candidatePassRate);
    }
  }

  const minCapabilityDimensionRate =
    evaluatedRates.length === 0 ? null : Math.min(...evaluatedRates);
  const meanCapabilityRate =
    evaluatedRates.length === 0
      ? null
      : Math.round((evaluatedRates.reduce((s, v) => s + v, 0) / evaluatedRates.length) * 10_000) /
        10_000;
  const sortedWorkloads = [...new Set(scorecard.workloadSlices)].sort();

  return {
    schemaVersion: 1,
    architectureId: meta.architectureId,
    commitSha: scorecard.candidateArm.gitSha,
    createdAt: scorecard.createdAt,
    model: scorecard.candidateArm.model,
    effortProfile: meta.effortProfile,
    activeOptimizations: [...meta.activeOptimizations],
    workloadSlice:
      meta.workloadSlice ?? (sortedWorkloads.length === 1 ? sortedWorkloads[0]! : "all_workloads"),
    workloadSlices: sortedWorkloads,
    evaluatedCaseSetSha256: scorecard.evaluatedCaseSetSha256,
    evaluatedCaseCount: scorecard.evaluatedCaseCount,
    holdoutManifestSha256: scorecard.holdoutManifestSha256,
    gateVerdict: scorecard.verdict,
    capabilityVector: capVec,
    minCapabilityDimensionRate,
    meanCapabilityRate,
    efficiency: {
      usdPerResolvedTask: scorecard.efficiencyVector.usdPerResolvedTask.candidate,
      usdPerResolvedTaskCi95: scorecard.efficiencyVector.usdPerResolvedTask.ci95Delta,
      tokensPerModelCall: scorecard.efficiencyVector.totalTokensPerModelCall.candidate,
      p50LatencyMs: scorecard.efficiencyVector.p50LatencyMs.candidate,
      p95LatencyMs: scorecard.efficiencyVector.p95LatencyMs.candidate,
      cacheHitRate: scorecard.efficiencyVector.cacheHitRate.candidate,
    },
  };
}

export function formatParetoMarkdown(classification: FrontierClassification): string {
  const fmtRate = (value: number | null): string => (value === null ? "n/a" : value.toFixed(4));
  const fmtUsd = (value: number | null): string =>
    value === null ? "n/a" : `$${value.toFixed(4)}`;

  const lines: string[] = [
    "# Nuko Capability-Filtered Pareto Frontier",
    "",
    "## Admissible Frontier",
    "",
    "| Architecture | Min Cap Floor | Mean Cap | USD/Resolved | Tokens/Call | p95 Latency (ms) |",
    "| --- | --- | --- | --- | --- | --- |",
    ...classification.admissibleFrontier.map(
      (p) =>
        `| ${p.architectureId} | ${fmtRate(p.minCapabilityDimensionRate)} | ${fmtRate(p.meanCapabilityRate)} | ${fmtUsd(p.efficiency.usdPerResolvedTask)} | ${p.efficiency.tokensPerModelCall} | ${p.efficiency.p95LatencyMs} |`,
    ),
    "",
  ];

  if (classification.admissibleDominated.length > 0) {
    lines.push("## Admissible (Dominated)", "");
    for (const item of classification.admissibleDominated) {
      lines.push(`- ${item.point.architectureId}: dominated by ${item.dominatedBy.join(", ")}`);
    }
    lines.push("");
  }

  if (classification.excludedInvalid.length > 0) {
    lines.push("## Excluded (Invalid or Inconclusive)", "");
    for (const item of classification.excludedInvalid) {
      lines.push(
        `- ${item.point.architectureId}: ${item.reason} (verdict=${item.point.gateVerdict})`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}
