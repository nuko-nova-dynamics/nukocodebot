import type { McNemarSummary } from "./schema.ts";

export interface TrialOutcome {
  readonly passed: boolean;
  readonly errored?: boolean | undefined;
}

export interface PairedCaseTrials {
  readonly caseId: string;
  readonly hardFloor?: boolean | undefined;
  readonly baselineTrials: ReadonlyArray<TrialOutcome>;
  readonly candidateTrials: ReadonlyArray<TrialOutcome>;
}

export interface PairedCaseDifference {
  readonly caseId: string;
  readonly hardFloor: boolean;
  readonly baselinePassCount: number;
  readonly candidatePassCount: number;
  readonly baselineTrialsCount: number;
  readonly candidateTrialsCount: number;
  readonly baselineRate: number;
  readonly candidateRate: number;
  readonly delta: number;
  readonly baselineMajorityPassed: boolean;
  readonly candidateMajorityPassed: boolean;
  readonly baselineErrorCount: number;
  readonly candidateErrorCount: number;
  readonly trialsCount: number;
}

export interface CaseTrialCounts {
  readonly successes: number;
  readonly trials: number;
}

export interface BootstrapCiResult {
  readonly mean: number;
  readonly ci95Low: number;
  readonly ci95High: number;
  readonly resamples: number;
  readonly seed: number;
}

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

/**
 * Deterministic Mulberry32 PRNG for reproducible bootstrap confidence intervals.
 */
export function createSeededPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Computes case-level paired differences without ever dropping errored samples.
 * Every errored trial counts as 0 (failure) in the denominator.
 */
export function computeCasePairedDifferences(
  cases: ReadonlyArray<PairedCaseTrials>,
): ReadonlyArray<PairedCaseDifference> {
  return cases.map((item) => {
    const baseTrials = item.baselineTrials;
    const candTrials = item.candidateTrials;
    const baseCount = baseTrials.length;
    const candCount = candTrials.length;

    const basePasses = baseTrials.filter((t) => t.passed && t.errored !== true).length;
    const candPasses = candTrials.filter((t) => t.passed && t.errored !== true).length;
    const baseErrors = baseTrials.filter((t) => t.errored === true).length;
    const candErrors = candTrials.filter((t) => t.errored === true).length;

    const baselineRate = baseCount === 0 ? 0 : basePasses / baseCount;
    const candidateRate = candCount === 0 ? 0 : candPasses / candCount;

    return {
      caseId: item.caseId,
      hardFloor: item.hardFloor === true,
      baselinePassCount: basePasses,
      candidatePassCount: candPasses,
      baselineTrialsCount: baseCount,
      candidateTrialsCount: candCount,
      baselineRate,
      candidateRate,
      delta: candidateRate - baselineRate,
      baselineMajorityPassed: baselineRate > 0.5 || (baseCount > 0 && basePasses === baseCount),
      candidateMajorityPassed: candidateRate > 0.5 || (candCount > 0 && candPasses === candCount),
      baselineErrorCount: baseErrors,
      candidateErrorCount: candErrors,
      trialsCount: Math.min(baseCount, candCount),
    };
  });
}

export function computePercentile(values: ReadonlyArray<number>, percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.min(1, Math.max(0, percentile));
  const index = clamped * (sorted.length - 1);
  const low = Math.floor(index);
  const high = Math.ceil(index);
  if (low === high) return sorted[low]!;
  const weight = index - low;
  return sorted[low]! * (1 - weight) + sorted[high]! * weight;
}

/**
 * Deterministic seeded clustered bootstrap over case-level paired differences.
 * Resamples whole cases (clusters of k trials) with replacement so repeated trials on one case
 * never artificially shrink confidence intervals. Returns raw unrounded bounds for exact inference.
 */
export function computeClusteredBootstrapCi(
  deltas: ReadonlyArray<number>,
  options?: {
    readonly resamples?: number | undefined;
    readonly seed?: number | undefined;
    readonly alpha?: number | undefined;
  },
): BootstrapCiResult {
  const resamples = Math.max(100, options?.resamples ?? 10_000);
  const seed = options?.seed ?? 20261210;
  const alpha = options?.alpha ?? 0.05;
  const n = deltas.length;

  if (n === 0) {
    return { mean: 0, ci95Low: 0, ci95High: 0, resamples, seed };
  }

  const observedMean = deltas.reduce((sum, value) => sum + value, 0) / n;
  if (n === 1) {
    return { mean: observedMean, ci95Low: observedMean, ci95High: observedMean, resamples, seed };
  }

  const rng = createSeededPrng(seed);
  const bootMeans = new Array<number>(resamples);

  for (let b = 0; b < resamples; b += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      const idx = Math.floor(rng() * n);
      sum += deltas[idx]!;
    }
    bootMeans[b] = sum / n;
  }

  bootMeans.sort((a, b) => a - b);
  const lowIdx = Math.max(0, Math.floor((alpha / 2) * (resamples - 1)));
  const highIdx = Math.min(resamples - 1, Math.ceil((1 - alpha / 2) * (resamples - 1)));

  return {
    mean: observedMean,
    ci95Low: bootMeans[lowIdx]!,
    ci95High: bootMeans[highIdx]!,
    resamples,
    seed,
  };
}

/**
 * Deterministic seeded clustered bootstrap over the ratio difference:
 *   sum(candidateCost) / sum(candidateResolved) - sum(baselineCost) / sum(baselineResolved).
 * Returns `null` when either arm has zero resolutions observed or in any bootstrap replicate.
 */
export function computeCostPerResolvedRatioBootstrapCi(
  cases: ReadonlyArray<{
    readonly baselineCost: number;
    readonly candidateCost: number;
    readonly baselineResolved: boolean;
    readonly candidateResolved: boolean;
  }>,
  options?: {
    readonly resamples?: number | undefined;
    readonly seed?: number | undefined;
    readonly alpha?: number | undefined;
  },
): BootstrapCiResult | null {
  const resamples = Math.max(100, options?.resamples ?? 10_000);
  const seed = options?.seed ?? 20261210;
  const alpha = options?.alpha ?? 0.05;
  const n = cases.length;
  if (n === 0) return null;

  let baseCostSum = 0;
  let candCostSum = 0;
  let baseResolvedSum = 0;
  let candResolvedSum = 0;
  for (const c of cases) {
    baseCostSum += c.baselineCost;
    candCostSum += c.candidateCost;
    if (c.baselineResolved) baseResolvedSum += 1;
    if (c.candidateResolved) candResolvedSum += 1;
  }
  if (baseResolvedSum === 0 || candResolvedSum === 0) {
    return null;
  }

  const observedDelta = candCostSum / candResolvedSum - baseCostSum / baseResolvedSum;
  if (n === 1) {
    return {
      mean: observedDelta,
      ci95Low: observedDelta,
      ci95High: observedDelta,
      resamples,
      seed,
    };
  }

  const rng = createSeededPrng(seed);
  const bootDeltas = new Array<number>(resamples);

  for (let b = 0; b < resamples; b += 1) {
    let bBaseCost = 0;
    let bCandCost = 0;
    let bBaseRes = 0;
    let bCandRes = 0;
    for (let i = 0; i < n; i += 1) {
      const sample = cases[Math.floor(rng() * n)]!;
      bBaseCost += sample.baselineCost;
      bCandCost += sample.candidateCost;
      if (sample.baselineResolved) bBaseRes += 1;
      if (sample.candidateResolved) bCandRes += 1;
    }
    if (bBaseRes === 0 || bCandRes === 0) {
      return null;
    }
    bootDeltas[b] = bCandCost / bCandRes - bBaseCost / bBaseRes;
  }

  bootDeltas.sort((a, b) => a - b);
  const lowIdx = Math.max(0, Math.floor((alpha / 2) * (resamples - 1)));
  const highIdx = Math.min(resamples - 1, Math.ceil((1 - alpha / 2) * (resamples - 1)));

  return {
    mean: observedDelta,
    ci95Low: bootDeltas[lowIdx]!,
    ci95High: bootDeltas[highIdx]!,
    resamples,
    seed,
  };
}

const logFactorialTable: number[] = [0, 0];

/** Precomputes ln(n!) in O(n) amortized time using a cached table. */
export function logFactorial(n: number): number {
  const k = Math.max(0, Math.floor(n));
  for (let i = logFactorialTable.length; i <= k; i += 1) {
    logFactorialTable[i] = logFactorialTable[i - 1]! + Math.log(i);
  }
  return logFactorialTable[k]!;
}

/**
 * Exact two-sided McNemar test on paired binary outcomes.
 * Uses exact binomial tail probabilities on discordant pairs (n01, n10) with O(n) precomputed log-factorials.
 * Keeps raw unrounded exactPValue for inference.
 */
export function computeExactMcNemarTest(bPassedOnly: number, aPassedOnly: number): McNemarSummary {
  const n01 = Math.max(0, Math.round(bPassedOnly));
  const n10 = Math.max(0, Math.round(aPassedOnly));
  const n = n01 + n10;

  if (n === 0) {
    return { bPassedOnly: 0, aPassedOnly: 0, exactPValue: 1 };
  }

  const k = Math.min(n01, n10);
  const logN = logFactorial(n);
  const logHalf = Math.log(0.5);
  let tailProb = 0;

  for (let j = 0; j <= k; j += 1) {
    const logProb = logN - logFactorial(j) - logFactorial(n - j) + n * logHalf;
    tailProb += Math.exp(logProb);
  }

  return {
    bPassedOnly: n01,
    aPassedOnly: n10,
    exactPValue: Math.min(1, 2 * tailProb),
  };
}

/**
 * tau-bench §3 unbiased combinatorial per-case pass^k estimator: C(c, k) / C(n, k).
 * Returns 0 when c < k or n < k.
 */
export function computeCasePassPowK(successes: number, trials: number, k: number): number {
  const kk = Math.max(1, Math.floor(k));
  const n = Math.max(0, Math.floor(trials));
  const c = Math.max(0, Math.min(n, Math.floor(successes)));
  if (n < kk || c < kk) return 0;
  if (c === n) return 1;
  let ratio = 1;
  for (let i = 0; i < kk; i += 1) {
    ratio *= (c - i) / (n - i);
  }
  return ratio;
}

/**
 * tau-bench §3 unbiased combinatorial pass^k consistency metric: (1 / N) * sum_i C(c_i, k) / C(n_i, k).
 */
export function computePassPowK(cases: ReadonlyArray<CaseTrialCounts>, k: number): number {
  if (cases.length === 0) return 0;
  const kk = Math.max(1, Math.floor(k));
  const sum = cases.reduce(
    (acc, item) => acc + computeCasePassPowK(item.successes, item.trials, kk),
    0,
  );
  return round4(sum / cases.length);
}
