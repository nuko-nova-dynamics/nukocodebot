import type { ThreadId } from "@t3tools/contracts/baseSchemas";

const DEFAULT_AMORTIZATION_HORIZON_DAYS = 14;
const DEFAULT_RECIPE_BUILD_COST_USD = 0.25;
const DEFAULT_RECIPE_BUILD_COST_TOKENS = 15_000;
const DEFAULT_RECIPE_EXEC_COST_USD = 0;
const DEFAULT_RECIPE_EXEC_COST_TOKENS = 0;
const DEFAULT_ESTIMATED_SKIP_RATE = 0.65;
const DEFAULT_AMORTIZATION_SAFETY_MARGIN = 1.5;

export type AmortizationScheduleType = "interval" | "fixed_time" | "once" | "webhook";

export type AmortizationRejectionReason =
  | "one_off_schedule"
  | "webhook_schedule"
  | "disabled_routine"
  | "already_compiled"
  | "insufficient_frequency"
  | "non_positive_savings"
  | "does_not_amortize_in_horizon";

export interface BreakEvenInput {
  /** Upfront USD cost to synthesize and verify the recipe (C_build). */
  readonly buildCostUsd: number;
  /** Fraction of runs skipped with nothing to report (p_skip in [0, 1]). */
  readonly skipRate: number;
  /** Average USD cost of one live LLM run (C_llm). */
  readonly llmCostPerRunUsd: number;
  /** Marginal USD cost of one deterministic recipe execution (C_recipe). */
  readonly recipeCostPerRunUsd?: number | undefined;
  /** Optional per-run expected drift maintenance cost (p_drift * C_maint). */
  readonly driftCostPerRunUsd?: number | undefined;
}

export interface BreakEvenResult {
  readonly netSavingsPerRunUsd: number;
  readonly breakEvenRunsExact: number | null;
  readonly breakEvenRuns: number | null;
}

export interface AmortizationCandidateInput {
  readonly taskId: string;
  readonly title: string;
  readonly botThreadId: ThreadId;
  readonly botName: string;
  readonly observedRuns: number;
  readonly observationWindowDays?: number | undefined;
  readonly horizonDays?: number | undefined;
  readonly expectedRunsHorizon?: number | undefined;
  readonly avgTokensPerRun: number;
  /** Average USD cost per LLM run, or null/undefined when USD pricing is unavailable (e.g. local models). */
  readonly avgUsdPerRun?: number | null | undefined;
  /** Explicit flag distinguishing unavailable USD data (`false`) from known `$0` (`true`). */
  readonly usdPricingAvailable?: boolean | undefined;
  readonly estimatedSkipRate?: number | undefined;
  readonly buildCostUsd?: number | undefined;
  readonly buildCostTokens?: number | undefined;
  readonly recipeExecCostUsd?: number | undefined;
  readonly recipeExecCostTokens?: number | undefined;
  readonly driftCostPerRunUsd?: number | undefined;
  readonly safetyMargin?: number | undefined;
  readonly scheduleType?: AmortizationScheduleType | undefined;
  readonly enabled?: boolean | undefined;
  readonly alreadyHasPreCheck?: boolean | undefined;
}

export interface EvaluatedAmortizationCandidate {
  readonly taskId: string;
  readonly title: string;
  readonly botThreadId: ThreadId;
  readonly botName: string;
  readonly amortizes: boolean;
  readonly rejectionReason: AmortizationRejectionReason | null;
  readonly horizonDays: number;
  readonly observedRuns: number;
  readonly expectedRunsHorizon: number;
  readonly skipRate: number;
  readonly avgTokensPerRun: number;
  readonly avgUsdPerRun: number;
  readonly buildCostUsd: number;
  readonly buildCostTokens: number;
  readonly recipeExecCostUsd: number;
  readonly netSavingsPerRunUsd: number;
  readonly netSavingsPerRunTokens: number;
  readonly breakEvenRunsExact: number | null;
  readonly breakEvenRuns: number | null;
  readonly expectedNetUsdHorizon: number;
  readonly expectedNetTokensHorizon: number;
  readonly paybackDays: number | null;
}

export interface RankedAmortizationResult {
  readonly qualified: ReadonlyArray<EvaluatedAmortizationCandidate>;
  readonly rejected: ReadonlyArray<EvaluatedAmortizationCandidate>;
}

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

const finiteOr = (value: number | null | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const clampSkipRate = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
};

/**
 * Computes break-even invocation count:
 *   N* = C_build / (p_skip * C_llm - C_recipe - C_drift)
 * Returns null when net savings per run are non-positive.
 */
export function computeBreakEvenRuns(input: BreakEvenInput): BreakEvenResult {
  const buildCostUsd = Math.max(0, finiteOr(input.buildCostUsd, 0));
  const skipRate = clampSkipRate(input.skipRate);
  const llmCost = Math.max(0, finiteOr(input.llmCostPerRunUsd, 0));
  const recipeCost = Math.max(0, finiteOr(input.recipeCostPerRunUsd, 0));
  const driftCost = Math.max(0, finiteOr(input.driftCostPerRunUsd, 0));

  const netSavingsPerRunUsd = skipRate * llmCost - recipeCost - driftCost;
  if (netSavingsPerRunUsd <= 0) {
    return {
      netSavingsPerRunUsd: round4(netSavingsPerRunUsd),
      breakEvenRunsExact: null,
      breakEvenRuns: null,
    };
  }
  if (buildCostUsd === 0) {
    return {
      netSavingsPerRunUsd: round4(netSavingsPerRunUsd),
      breakEvenRunsExact: 1,
      breakEvenRuns: 1,
    };
  }
  const exact = buildCostUsd / netSavingsPerRunUsd;
  return {
    netSavingsPerRunUsd: round4(netSavingsPerRunUsd),
    breakEvenRunsExact: round4(exact),
    breakEvenRuns: Math.max(1, Math.ceil(exact - 1e-9)),
  };
}

/**
 * Evaluates whether compiling a routine into a deterministic pre-check recipe amortizes
 * over the configured horizon (default 14 days) with a safety margin against frequency drift.
 */
export function evaluateRecipeAmortizationCandidate(
  input: AmortizationCandidateInput,
): EvaluatedAmortizationCandidate {
  const horizonDays = Math.max(
    1,
    Math.round(finiteOr(input.horizonDays, DEFAULT_AMORTIZATION_HORIZON_DAYS)),
  );
  const observationWindowDays = Math.max(1 / 24, finiteOr(input.observationWindowDays, 7));
  const observedRuns = Math.max(0, Math.round(finiteOr(input.observedRuns, 0)));
  const rawExpectedRunsHorizon =
    input.expectedRunsHorizon !== undefined && Number.isFinite(input.expectedRunsHorizon)
      ? Math.max(0, input.expectedRunsHorizon)
      : (observedRuns / observationWindowDays) * horizonDays;
  const expectedRunsHorizon = round4(rawExpectedRunsHorizon);

  const skipRate = clampSkipRate(input.estimatedSkipRate ?? DEFAULT_ESTIMATED_SKIP_RATE);
  const avgTokensPerRun = Math.max(0, Math.round(finiteOr(input.avgTokensPerRun, 0)));
  const usdUnavailable =
    input.usdPricingAvailable === false ||
    input.avgUsdPerRun === null ||
    input.avgUsdPerRun === undefined;
  const avgUsdPerRun = usdUnavailable ? 0 : Math.max(0, finiteOr(input.avgUsdPerRun, 0));
  const buildCostUsd = Math.max(0, finiteOr(input.buildCostUsd, DEFAULT_RECIPE_BUILD_COST_USD));
  const buildCostTokens = Math.max(
    0,
    Math.round(finiteOr(input.buildCostTokens, DEFAULT_RECIPE_BUILD_COST_TOKENS)),
  );
  const recipeExecCostUsd = Math.max(
    0,
    finiteOr(input.recipeExecCostUsd, DEFAULT_RECIPE_EXEC_COST_USD),
  );
  const recipeExecCostTokens = Math.max(
    0,
    Math.round(finiteOr(input.recipeExecCostTokens, DEFAULT_RECIPE_EXEC_COST_TOKENS)),
  );
  const driftCostPerRunUsd = Math.max(0, finiteOr(input.driftCostPerRunUsd, 0));
  const safetyMargin = Math.max(
    1,
    finiteOr(input.safetyMargin, DEFAULT_AMORTIZATION_SAFETY_MARGIN),
  );

  const rawNetSavingsPerRunUsd = skipRate * avgUsdPerRun - recipeExecCostUsd - driftCostPerRunUsd;
  const usdBreakEven = computeBreakEvenRuns({
    buildCostUsd,
    skipRate,
    llmCostPerRunUsd: avgUsdPerRun,
    recipeCostPerRunUsd: recipeExecCostUsd,
    driftCostPerRunUsd,
  });

  const rawNetSavingsPerRunTokens = skipRate * avgTokensPerRun - recipeExecCostTokens;
  const netSavingsPerRunTokens = Math.round(rawNetSavingsPerRunTokens);

  // Only allow token-only fallback when USD pricing is genuinely unavailable AND there is no
  // known USD execution/drift cost. A known $0 or USD-losing routine must NEVER qualify via tokens.
  const hasKnownUsdCost = recipeExecCostUsd > 0 || driftCostPerRunUsd > 0;
  const useTokenOnlyFallback = usdUnavailable && !hasKnownUsdCost && rawNetSavingsPerRunTokens > 0;

  const breakEvenRunsExact = useTokenOnlyFallback
    ? buildCostTokens === 0
      ? 1
      : round4(buildCostTokens / rawNetSavingsPerRunTokens)
    : usdBreakEven.breakEvenRunsExact;
  const breakEvenRuns = useTokenOnlyFallback
    ? buildCostTokens === 0
      ? 1
      : Math.max(1, Math.ceil(buildCostTokens / rawNetSavingsPerRunTokens - 1e-9))
    : usdBreakEven.breakEvenRuns;

  // Compute expected horizon net returns at full floating-point precision before rounding.
  const rawExpectedNetUsdHorizon = rawExpectedRunsHorizon * rawNetSavingsPerRunUsd - buildCostUsd;
  const expectedNetUsdHorizon = round4(rawExpectedNetUsdHorizon);
  const rawExpectedNetTokensHorizon =
    rawExpectedRunsHorizon * rawNetSavingsPerRunTokens - buildCostTokens;
  const expectedNetTokensHorizon = Math.round(rawExpectedNetTokensHorizon);

  const runsPerDay = rawExpectedRunsHorizon / horizonDays;
  const paybackDays =
    breakEvenRuns !== null && runsPerDay > 0 ? round4(breakEvenRuns / runsPerDay) : null;

  let rejectionReason: AmortizationRejectionReason | null = null;
  if (input.scheduleType === "once") {
    rejectionReason = "one_off_schedule";
  } else if (input.scheduleType === "webhook") {
    rejectionReason = "webhook_schedule";
  } else if (input.enabled === false) {
    rejectionReason = "disabled_routine";
  } else if (input.alreadyHasPreCheck === true) {
    rejectionReason = "already_compiled";
  } else if (
    observedRuns < 2 &&
    (input.expectedRunsHorizon === undefined || !Number.isFinite(input.expectedRunsHorizon))
  ) {
    rejectionReason = "insufficient_frequency";
  } else if (breakEvenRuns === null) {
    rejectionReason = "non_positive_savings";
  } else if (
    rawExpectedRunsHorizon < safetyMargin * breakEvenRuns ||
    (!useTokenOnlyFallback && rawExpectedNetUsdHorizon <= 0) ||
    (useTokenOnlyFallback && rawExpectedNetTokensHorizon <= 0)
  ) {
    rejectionReason = "does_not_amortize_in_horizon";
  }

  return {
    taskId: input.taskId,
    title: input.title,
    botThreadId: input.botThreadId,
    botName: input.botName,
    amortizes: rejectionReason === null,
    rejectionReason,
    horizonDays,
    observedRuns,
    expectedRunsHorizon,
    skipRate,
    avgTokensPerRun,
    avgUsdPerRun: round4(avgUsdPerRun),
    buildCostUsd: round4(buildCostUsd),
    buildCostTokens,
    recipeExecCostUsd: round4(recipeExecCostUsd),
    netSavingsPerRunUsd: usdBreakEven.netSavingsPerRunUsd,
    netSavingsPerRunTokens,
    breakEvenRunsExact,
    breakEvenRuns,
    expectedNetUsdHorizon,
    expectedNetTokensHorizon,
    paybackDays,
  };
}

/**
 * Ranks candidate routines by expected net 14-day USD return (with token return and lower N*
 * as deterministic tie-breakers) and filters out one-off or non-amortizing workloads.
 */
export function rankRecipeAmortizationCandidates(
  candidates: ReadonlyArray<AmortizationCandidateInput>,
): RankedAmortizationResult {
  const qualified: Array<EvaluatedAmortizationCandidate> = [];
  const rejected: Array<EvaluatedAmortizationCandidate> = [];

  for (const candidate of candidates) {
    const evaluated = evaluateRecipeAmortizationCandidate(candidate);
    if (evaluated.amortizes) {
      qualified.push(evaluated);
    } else {
      rejected.push(evaluated);
    }
  }

  qualified.sort((a, b) => {
    if (b.expectedNetUsdHorizon !== a.expectedNetUsdHorizon) {
      return b.expectedNetUsdHorizon - a.expectedNetUsdHorizon;
    }
    if (b.expectedNetTokensHorizon !== a.expectedNetTokensHorizon) {
      return b.expectedNetTokensHorizon - a.expectedNetTokensHorizon;
    }
    const aN = a.breakEvenRuns ?? Number.MAX_SAFE_INTEGER;
    const bN = b.breakEvenRuns ?? Number.MAX_SAFE_INTEGER;
    if (aN !== bN) return aN - bN;
    return a.taskId.localeCompare(b.taskId);
  });

  return { qualified, rejected };
}
