// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads cached LiteLLM rate table from stateDir with mtime check.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds usage-model-rates.json path inside stateDir.
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { RsiTelemetryCategory, RsiTelemetryTriggerKind } from "@t3tools/contracts/nuko/rsi";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { UsageModelPriceOverride } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import {
  createOverrideRateTable,
  lookupRate,
  parsePersistedRatesCache,
  priceUsageWithCacheSavings,
  type RateTable,
} from "../../usage/usagePricing.ts";
import { isServerPreCompactionFlushMessage } from "../botCompaction.ts";
import { normalizeLiveEvalFingerprint, sanitizeLiveEvalText } from "./liveReplay.ts";
import {
  ensureRsiTables,
  recordTelemetryRow,
  upsertLiveEvalCase,
  upsertWeakness,
} from "./store.ts";

export type ModelRateTable = RateTable;

interface CachedRateFile {
  readonly path: string;
  readonly mtimeMs: number;
  readonly table: RateTable;
}

let cachedRateFile: CachedRateFile | undefined;

/**
 * Loads the persisted LiteLLM rate table (`usage-model-rates.json`) from `stateDir` with an
 * mtime cache so RSI telemetry shares upstream Usage pricing without mutating `UsageService.ts`.
 * The file is 5 MB: a synchronous read froze the server for 2 seconds on a busy disk.
 */
export const loadCachedUsageRateTable = (stateDir: string): Effect.Effect<RateTable | undefined> =>
  Effect.promise(async () => {
    if (stateDir.trim() === "") return undefined;
    const filePath = NodePath.join(stateDir, "usage-model-rates.json");
    try {
      const { mtimeMs } = await NodeFSP.stat(filePath);
      if (cachedRateFile?.path === filePath && cachedRateFile.mtimeMs === mtimeMs) {
        return cachedRateFile.table;
      }
      const table = parsePersistedRatesCache(await NodeFSP.readFile(filePath, "utf8"));
      if (table.size === 0) return undefined;
      cachedRateFile = { path: filePath, mtimeMs, table };
      return table;
    } catch {
      return undefined;
    }
  });

export interface FallbackTokenRate {
  readonly inputPerToken: number;
  readonly outputPerToken: number;
  readonly cacheReadPerToken: number;
  readonly cacheCreationPerToken: number;
}

/**
 * Canonical model aliases for pricing lookup when a provider alias is missing or carries zeroed
 * placeholder rates in `usage-model-rates.json` (for example `gpt-sol-latest` -> `gpt-6.2-sol`).
 */
const MODEL_RATE_ALIASES: Readonly<Record<string, string>> = {
  "gpt-sol-latest": "gpt-6.2-sol",
};

const splitModelIdentifier = (model: string | null | undefined) => {
  const trimmed = (model ?? "").trim();
  if (trimmed === "") {
    return { trimmed: "", providerPrefix: "", bare: "", bracketSuffix: "" };
  }
  const bracketIdx = trimmed.indexOf("[");
  const withoutBracket = bracketIdx === -1 ? trimmed : trimmed.slice(0, bracketIdx);
  const bracketSuffix = bracketIdx === -1 ? "" : trimmed.slice(bracketIdx);
  const slashIdx = withoutBracket.lastIndexOf("/");
  const providerPrefix = slashIdx === -1 ? "" : withoutBracket.slice(0, slashIdx + 1);
  const bare = slashIdx === -1 ? withoutBracket : withoutBracket.slice(slashIdx + 1);
  return { trimmed, providerPrefix, bare, bracketSuffix };
};

const normalizeBareModelName = (model: string | null | undefined): string =>
  splitModelIdentifier(model).bare.toLowerCase();

export function resolvePricingModelAlias(model: string | null | undefined): string {
  const { trimmed, providerPrefix, bare, bracketSuffix } = splitModelIdentifier(model);
  if (trimmed === "") return "";
  const canonicalBare = MODEL_RATE_ALIASES[bare.toLowerCase()];
  if (canonicalBare === undefined) return trimmed;
  return `${providerPrefix}${canonicalBare}${bracketSuffix}`;
}

/**
 * Returns pricing lookup candidates in precedence order: all provider-qualified keys
 * (`raw`, `qualifiedCanonical`, `qualifiedRawBase`, `qualifiedCanonicalBase`) BEFORE bare keys
 * (`bareRaw`, `bareCanonical`, `bareRawBase`, `bareCanonicalBase`), so a bare bracketed alias
 * override never beats a provider-qualified base override.
 */
const resolvePricingModelCandidates = (model: string | null | undefined): ReadonlyArray<string> => {
  const { trimmed, providerPrefix, bare, bracketSuffix } = splitModelIdentifier(model);
  if (trimmed === "") return [];
  const candidates: Array<string> = [trimmed];
  const add = (candidate: string) => {
    if (candidate !== "" && !candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  };
  const canonicalBare = MODEL_RATE_ALIASES[bare.toLowerCase()];

  if (providerPrefix !== "") {
    if (canonicalBare !== undefined) {
      add(`${providerPrefix}${canonicalBare}${bracketSuffix}`);
    }
    if (bracketSuffix !== "") {
      add(`${providerPrefix}${bare}`);
      if (canonicalBare !== undefined) {
        add(`${providerPrefix}${canonicalBare}`);
      }
    }
  }

  add(`${bare}${bracketSuffix}`);
  if (canonicalBare !== undefined) {
    add(`${canonicalBare}${bracketSuffix}`);
  }
  if (bracketSuffix !== "") {
    add(bare);
    if (canonicalBare !== undefined) {
      add(canonicalBare);
    }
  }

  return candidates;
};

const hasPositiveRate = (
  rate: ReturnType<typeof lookupRate>,
): rate is NonNullable<ReturnType<typeof lookupRate>> =>
  rate !== null &&
  (rate.inputCostPerToken > 0 ||
    rate.outputCostPerToken > 0 ||
    (rate.cacheReadCostPerToken ?? 0) > 0 ||
    rate.cacheCreationCostPerToken > 0);

/**
 * Grounded USD-per-token fallback pricing used before an external LiteLLM rate table is loaded
 * or when a model identifier is not yet present (or carries zeroed rates) in the fetched table.
 * More specific model prefixes appear before broader family keys.
 */
export const FALLBACK_MODEL_RATES: Readonly<Record<string, FallbackTokenRate>> = {
  "claude-opus-5": {
    inputPerToken: 4 / 1_000_000,
    outputPerToken: 20 / 1_000_000,
    cacheReadPerToken: 0.2 / 1_000_000,
    cacheCreationPerToken: 5 / 1_000_000,
  },
  "claude-fable": {
    inputPerToken: 8 / 1_000_000,
    outputPerToken: 40 / 1_000_000,
    cacheReadPerToken: 0.2 / 1_000_000,
    cacheCreationPerToken: 10 / 1_000_000,
  },
  "claude-haiku-5": {
    inputPerToken: 0.1 / 1_000_000,
    outputPerToken: 0.5 / 1_000_000,
    cacheReadPerToken: 0.01 / 1_000_000,
    cacheCreationPerToken: 0.125 / 1_000_000,
  },
  "claude-opus": {
    inputPerToken: 15 / 1_000_000,
    outputPerToken: 75 / 1_000_000,
    cacheReadPerToken: 1.5 / 1_000_000,
    cacheCreationPerToken: 18.75 / 1_000_000,
  },
  "claude-sonnet": {
    inputPerToken: 3 / 1_000_000,
    outputPerToken: 15 / 1_000_000,
    cacheReadPerToken: 0.3 / 1_000_000,
    cacheCreationPerToken: 3.75 / 1_000_000,
  },
  "claude-haiku": {
    inputPerToken: 0.8 / 1_000_000,
    outputPerToken: 4 / 1_000_000,
    cacheReadPerToken: 0.08 / 1_000_000,
    cacheCreationPerToken: 1.0 / 1_000_000,
  },
  "gpt-6.2-astra": {
    inputPerToken: 8 / 1_000_000,
    outputPerToken: 40 / 1_000_000,
    cacheReadPerToken: 0.4 / 1_000_000,
    cacheCreationPerToken: 10 / 1_000_000,
  },
  "gpt-6.2-sol": {
    inputPerToken: 2 / 1_000_000,
    outputPerToken: 10 / 1_000_000,
    cacheReadPerToken: 0.1 / 1_000_000,
    cacheCreationPerToken: 2.5 / 1_000_000,
  },
  "gpt-6": {
    inputPerToken: 2 / 1_000_000,
    outputPerToken: 10 / 1_000_000,
    cacheReadPerToken: 0.1 / 1_000_000,
    cacheCreationPerToken: 2.5 / 1_000_000,
  },
  "gpt-sol": {
    inputPerToken: 2 / 1_000_000,
    outputPerToken: 10 / 1_000_000,
    cacheReadPerToken: 0.1 / 1_000_000,
    cacheCreationPerToken: 2.5 / 1_000_000,
  },
  "gpt-5": {
    inputPerToken: 1.25 / 1_000_000,
    outputPerToken: 10 / 1_000_000,
    cacheReadPerToken: 0.125 / 1_000_000,
    cacheCreationPerToken: 1.25 / 1_000_000,
  },
  "gpt-4": {
    inputPerToken: 2.5 / 1_000_000,
    outputPerToken: 10 / 1_000_000,
    cacheReadPerToken: 1.25 / 1_000_000,
    cacheCreationPerToken: 2.5 / 1_000_000,
  },
  "gemini-2.5": {
    inputPerToken: 1.25 / 1_000_000,
    outputPerToken: 10 / 1_000_000,
    cacheReadPerToken: 0.3125 / 1_000_000,
    cacheCreationPerToken: 1.25 / 1_000_000,
  },
  "gemini-4-neon": {
    inputPerToken: 3 / 1_000_000,
    outputPerToken: 15 / 1_000_000,
    cacheReadPerToken: 0.15 / 1_000_000,
    cacheCreationPerToken: 0,
  },
  "gemini-4": {
    inputPerToken: 2 / 1_000_000,
    outputPerToken: 12 / 1_000_000,
    cacheReadPerToken: 0.5 / 1_000_000,
    cacheCreationPerToken: 2 / 1_000_000,
  },
};

const FALLBACK_RATE_KEYS = Object.keys(FALLBACK_MODEL_RATES);

const safeTokenCount = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

const sanitizeNonNegativeUsd = (value: number): number =>
  Number.isFinite(value) && value > 0 ? value : 0;

const roundUsd6 = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
};

const resolveFallbackRate = (model: string | null | undefined): FallbackTokenRate | null => {
  const aliased = resolvePricingModelAlias(model);
  const normalized = aliased.trim().toLowerCase();
  if (normalized === "") return null;
  const bare = normalizeBareModelName(normalized);
  for (const key of FALLBACK_RATE_KEYS) {
    if (bare.includes(key) || normalized.includes(key)) {
      const rate = FALLBACK_MODEL_RATES[key];
      if (rate !== undefined) return rate;
    }
  }
  return null;
};

export interface EstimateTurnUsdCostInput {
  readonly model?: string | null | undefined;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens?: number | undefined;
  readonly cacheCreationTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  /** Number of LLM requests aggregated into the primary turn tokens (used for per-request context tiers). */
  readonly modelCalls?: number | undefined;
  /** Additional provider-ledger tokens (subagents/compaction) priced separately from primary context tiers. */
  readonly otherInputTokens?: number | undefined;
  readonly otherOutputTokens?: number | undefined;
  readonly rateTable?: ModelRateTable | undefined;
  readonly overrides?: Readonly<Record<string, UsageModelPriceOverride>> | undefined;
}

export interface EstimatedTurnPricing {
  readonly usdCost: number;
  readonly cacheSavingsUsd: number;
  readonly usdPricingAvailable: boolean;
}

/**
 * Unrounded full-precision turn pricing for paired statistical evaluation gates where
 * 6-decimal per-turn rounding could mask real cost increases.
 */
export function estimateTurnPricingExact(input: EstimateTurnUsdCostInput): EstimatedTurnPricing {
  const inputTokens = safeTokenCount(input.inputTokens);
  const outputTokens = safeTokenCount(input.outputTokens);
  const cachedTokens = safeTokenCount(input.cachedTokens);
  const cacheCreationTokens = safeTokenCount(input.cacheCreationTokens);
  const reasoningTokens = safeTokenCount(input.reasoningTokens);
  const otherInputTokens = Math.min(inputTokens, safeTokenCount(input.otherInputTokens));
  const otherOutputTokens = Math.min(outputTokens, safeTokenCount(input.otherOutputTokens));
  const primaryInputTokens = inputTokens - otherInputTokens;
  const primaryOutputTokens = outputTokens - otherOutputTokens;
  const modelCalls =
    input.modelCalls !== undefined && Number.isFinite(input.modelCalls) && input.modelCalls >= 1
      ? Math.round(input.modelCalls)
      : 1;

  if (inputTokens === 0 && outputTokens === 0 && cachedTokens === 0 && cacheCreationTokens === 0) {
    return { usdCost: 0, cacheSavingsUsd: 0, usdPricingAvailable: true };
  }

  // Provider turn usage counts `inputTokens` inclusive of cached reads/writes; avoid double billing.
  const primaryUncachedInputTokens = Math.max(
    0,
    primaryInputTokens - cachedTokens - cacheCreationTokens,
  );
  const model = (input.model ?? "").trim();
  const aliasedModel = resolvePricingModelAlias(model);
  const pricingCandidates = resolvePricingModelCandidates(model);
  const overrideTable =
    input.overrides !== undefined && Object.keys(input.overrides).length > 0
      ? createOverrideRateTable(input.overrides)
      : undefined;

  const overrideModel =
    overrideTable === undefined
      ? undefined
      : pricingCandidates.find((candidate) => overrideTable.has(candidate));

  const rateTableModel =
    input.rateTable === undefined
      ? undefined
      : pricingCandidates.find((candidate) =>
          hasPositiveRate(lookupRate(input.rateTable!, candidate)),
        );

  const pricedModel = overrideModel ?? rateTableModel;

  if (pricedModel !== undefined) {
    const rateTable = input.rateTable ?? new Map();
    const primaryPriced = priceUsageWithCacheSavings(
      rateTable,
      {
        model: pricedModel,
        totals: {
          uncachedInputTokens: primaryUncachedInputTokens,
          cachedInputTokens: cachedTokens,
          cacheCreationTokens,
          outputTokens: primaryOutputTokens,
          reasoningTokens: Math.min(primaryOutputTokens, reasoningTokens),
        },
        speed: "standard",
        modelCalls,
        reportedCostUsd: null,
      },
      overrideTable,
    );
    let totalCostUsd = primaryPriced.costUsd;
    if (otherInputTokens > 0 || otherOutputTokens > 0) {
      // Price subagent/compaction ledger aggregates separately at base per-request tier.
      const otherPriced = priceUsageWithCacheSavings(
        rateTable,
        {
          model: pricedModel,
          totals: {
            uncachedInputTokens: otherInputTokens,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: otherOutputTokens,
            reasoningTokens: 0,
          },
          speed: "standard",
          modelCalls: Math.max(1, Math.ceil(otherInputTokens / 100_000)),
          reportedCostUsd: null,
        },
        overrideTable,
      );
      totalCostUsd += otherPriced.costUsd;
    }
    return {
      usdCost: sanitizeNonNegativeUsd(totalCostUsd),
      cacheSavingsUsd: sanitizeNonNegativeUsd(primaryPriced.cacheSavingsUsd ?? 0),
      usdPricingAvailable: true,
    };
  }

  const fallback = resolveFallbackRate(aliasedModel || model);
  if (fallback === null) {
    // Zero-rate placeholders for paid models resolve through the fallback rates above; with no
    // fallback match, a rate-table entry listed at $0 (such as a local model) is known-free.
    const listedAtZero =
      input.rateTable !== undefined &&
      pricingCandidates.some((candidate) => lookupRate(input.rateTable!, candidate) !== null);
    return {
      usdCost: 0,
      cacheSavingsUsd: 0,
      usdPricingAvailable: listedAtZero,
    };
  }
  const uncachedInputTokens = primaryUncachedInputTokens + otherInputTokens;
  const cost =
    uncachedInputTokens * fallback.inputPerToken +
    cachedTokens * fallback.cacheReadPerToken +
    cacheCreationTokens * fallback.cacheCreationPerToken +
    outputTokens * fallback.outputPerToken;
  const cacheSavings =
    cachedTokens * Math.max(0, fallback.inputPerToken - fallback.cacheReadPerToken);
  return {
    usdCost: sanitizeNonNegativeUsd(cost),
    cacheSavingsUsd: sanitizeNonNegativeUsd(cacheSavings),
    usdPricingAvailable: true,
  };
}

export function estimateTurnPricing(input: EstimateTurnUsdCostInput): EstimatedTurnPricing {
  const exact = estimateTurnPricingExact(input);
  return {
    usdCost: roundUsd6(exact.usdCost),
    cacheSavingsUsd: roundUsd6(exact.cacheSavingsUsd),
    usdPricingAvailable: exact.usdPricingAvailable,
  };
}

export function estimateTurnUsdCost(input: EstimateTurnUsdCostInput): number {
  return estimateTurnPricing(input).usdCost;
}

export interface TaskTurnCostRecord {
  /** Root task or thread identifier used to group related attempts, retries, and verifier runs. */
  readonly taskId: string;
  readonly threadId?: string | undefined;
  readonly usdCost: number;
  readonly cacheSavingsUsd?: number | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly outcome?: string | undefined;
  readonly triggerKind?: string | undefined;
  /** 1-indexed attempt number for the task; values >= 2 count as retry attempts. */
  readonly attemptNumber?: number | undefined;
  readonly isRetry?: boolean | undefined;
  readonly isVerifier?: boolean | undefined;
  /** Optional explicit resolution marker; when omitted, inferred from turn outcomes. */
  readonly resolved?: boolean | undefined;
}

export interface TaskCostRollup {
  readonly taskId: string;
  readonly resolved: boolean;
  readonly totalUsdCost: number;
  readonly totalCacheSavingsUsd: number;
  readonly attemptUsdCost: number;
  readonly retryUsdCost: number;
  readonly failedTurnUsdCost: number;
  readonly verifierUsdCost: number;
  readonly totalTurns: number;
  readonly attemptCount: number;
  readonly retryTurns: number;
  readonly failedTurns: number;
  readonly verifierTurns: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalReasoningTokens: number;
  readonly totalDurationMs: number;
}

export interface CostPerResolvedTaskSummary {
  readonly totalTasks: number;
  readonly resolvedTasks: number;
  readonly unresolvedTasks: number;
  readonly resolutionRate: number;
  readonly totalUsdCost: number;
  readonly resolvedOnlyUsdCost: number;
  readonly wastedUnresolvedUsdCost: number;
  readonly retryUsdCost: number;
  readonly failedTurnUsdCost: number;
  readonly verifierUsdCost: number;
  /**
   * Total economic spend across all tasks (attempts, retries, failed turns, verifier runs, and
   * unresolved tasks) divided by resolved tasks. Null when zero tasks resolved.
   */
  readonly costPerResolvedTaskUsd: number | null;
  /** Mean full lifecycle spend across resolved tasks only. Null when zero tasks resolved. */
  readonly meanResolvedTaskCostUsd: number | null;
  readonly tasks: ReadonlyArray<TaskCostRollup>;
}

const FAILED_TURN_OUTCOMES = new Set(["failed", "interrupted", "cancelled", "timed_out"]);

const safeUsd = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/**
 * Pure rollup computing total economic cost per resolved task across attempts, retries, failed
 * turns, and verifier runs grouped by `taskId`.
 */
export function computeCostPerResolvedTask(
  records: ReadonlyArray<TaskTurnCostRecord>,
): CostPerResolvedTaskSummary {
  const byTask = new Map<string, Array<TaskTurnCostRecord>>();
  for (const record of records) {
    const key = record.taskId.trim();
    if (key === "") continue;
    const list = byTask.get(key);
    if (list === undefined) {
      byTask.set(key, [record]);
    } else {
      list.push(record);
    }
  }

  const tasks: Array<TaskCostRollup> = [];
  let resolvedTasks = 0;
  let totalUsdCost = 0;
  let resolvedOnlyUsdCost = 0;
  let wastedUnresolvedUsdCost = 0;
  let totalRetryUsdCost = 0;
  let totalFailedTurnUsdCost = 0;
  let totalVerifierUsdCost = 0;

  for (const [taskId, turns] of byTask) {
    let taskUsd = 0;
    let taskCacheSavings = 0;
    let attemptUsd = 0;
    let retryUsd = 0;
    let failedUsd = 0;
    let verifierUsd = 0;
    let attemptCount = 0;
    let retryTurns = 0;
    let failedTurns = 0;
    let verifierTurns = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalReasoningTokens = 0;
    let totalDurationMs = 0;

    let sawFailedNonVerifier = false;
    let explicitResolved: boolean | undefined;
    let lastNonVerifierOutcome: string | undefined;
    let lastWorkAttempt = 0;
    let maxExplicitWorkAttempt = 0;
    let sawAnyVerifier = false;
    const verifierOutcomeByAttempt = new Map<number, string>();

    for (const turn of turns) {
      const cost = safeUsd(turn.usdCost);
      const cacheSavings = safeUsd(turn.cacheSavingsUsd);
      const outcome = (turn.outcome ?? "").trim().toLowerCase();
      const isVerifier = turn.isVerifier === true || turn.triggerKind === "rsi_verifier";
      const isFailed = FAILED_TURN_OUTCOMES.has(outcome);
      const explicitAttempt =
        typeof turn.attemptNumber === "number" &&
        Number.isFinite(turn.attemptNumber) &&
        turn.attemptNumber >= 1
          ? Math.floor(turn.attemptNumber)
          : undefined;

      taskUsd += cost;
      taskCacheSavings += cacheSavings;
      totalInputTokens += safeTokenCount(turn.inputTokens);
      totalOutputTokens += safeTokenCount(turn.outputTokens);
      totalReasoningTokens += safeTokenCount(turn.reasoningTokens);
      totalDurationMs += safeTokenCount(turn.durationMs);

      if (isVerifier) {
        verifierTurns += 1;
        verifierUsd += cost;
        sawAnyVerifier = true;
        const verifiedAttempt = explicitAttempt ?? lastWorkAttempt;
        verifierOutcomeByAttempt.set(verifiedAttempt, outcome);
      } else {
        attemptCount += 1;
        attemptUsd += cost;
        const workAttempt = explicitAttempt ?? attemptCount;
        lastWorkAttempt = workAttempt;
        if (explicitAttempt !== undefined && explicitAttempt > maxExplicitWorkAttempt) {
          maxExplicitWorkAttempt = explicitAttempt;
        }
        lastNonVerifierOutcome = outcome;

        const isRetry =
          turn.isRetry !== undefined
            ? turn.isRetry
            : explicitAttempt !== undefined
              ? explicitAttempt > 1
              : sawFailedNonVerifier;
        if (isRetry) {
          retryTurns += 1;
          retryUsd += cost;
        }
      }

      if (isFailed) {
        failedTurns += 1;
        failedUsd += cost;
        if (!isVerifier) sawFailedNonVerifier = true;
      }
      if (turn.resolved !== undefined) {
        explicitResolved = turn.resolved;
      }
    }

    const finalAttemptVerifierOutcome =
      lastWorkAttempt > 0 ? verifierOutcomeByAttempt.get(lastWorkAttempt) : undefined;
    const resolved =
      explicitResolved !== undefined
        ? explicitResolved
        : lastWorkAttempt > 0 &&
          lastNonVerifierOutcome === "completed" &&
          (!sawAnyVerifier || finalAttemptVerifierOutcome === "completed");

    const roundedTaskUsd = roundUsd6(taskUsd);
    const rollup: TaskCostRollup = {
      taskId,
      resolved,
      totalUsdCost: roundedTaskUsd,
      totalCacheSavingsUsd: roundUsd6(taskCacheSavings),
      attemptUsdCost: roundUsd6(attemptUsd),
      retryUsdCost: roundUsd6(retryUsd),
      failedTurnUsdCost: roundUsd6(failedUsd),
      verifierUsdCost: roundUsd6(verifierUsd),
      totalTurns: turns.length,
      attemptCount: Math.max(attemptCount, maxExplicitWorkAttempt),
      retryTurns,
      failedTurns,
      verifierTurns,
      totalInputTokens,
      totalOutputTokens,
      totalReasoningTokens,
      totalDurationMs,
    };
    tasks.push(rollup);

    totalUsdCost += taskUsd;
    totalRetryUsdCost += retryUsd;
    totalFailedTurnUsdCost += failedUsd;
    totalVerifierUsdCost += verifierUsd;
    if (resolved) {
      resolvedTasks += 1;
      resolvedOnlyUsdCost += taskUsd;
    } else {
      wastedUnresolvedUsdCost += taskUsd;
    }
  }

  const totalTasks = tasks.length;
  const unresolvedTasks = totalTasks - resolvedTasks;
  const resolutionRate = totalTasks === 0 ? 0 : resolvedTasks / totalTasks;

  return {
    totalTasks,
    resolvedTasks,
    unresolvedTasks,
    resolutionRate,
    totalUsdCost: roundUsd6(totalUsdCost),
    resolvedOnlyUsdCost: roundUsd6(resolvedOnlyUsdCost),
    wastedUnresolvedUsdCost: roundUsd6(wastedUnresolvedUsdCost),
    retryUsdCost: roundUsd6(totalRetryUsdCost),
    failedTurnUsdCost: roundUsd6(totalFailedTurnUsdCost),
    verifierUsdCost: roundUsd6(totalVerifierUsdCost),
    costPerResolvedTaskUsd: resolvedTasks > 0 ? roundUsd6(totalUsdCost / resolvedTasks) : null,
    meanResolvedTaskCostUsd:
      resolvedTasks > 0 ? roundUsd6(resolvedOnlyUsdCost / resolvedTasks) : null,
    tasks,
  };
}

const DREAM_TITLE_PATTERN = /\b(?:nightly\s+)?dream\b/iu;
const DREAM_TASK_PATTERN = /\bdream\b/iu;
const HEARTBEAT_TASK_PATTERN = /\bheartbeat\b/iu;
const RSI_VERIFIER_TITLE_PATTERN = /\brsi\s+verif(?:ier|ication)\b|\bverifier\b/iu;
const RSI_EXPERIMENT_TITLE_PATTERN =
  /^(?:\[rsi\]|rsi[\s:_-])|\brsi\s+(?:experiment|improvement|verifier)\b/iu;

export type TelemetryRoutineKind = "heartbeat" | "dream" | "routine";

export interface ClassifyTelemetryTriggerInput extends ClassifyTelemetryCategoryInput {
  readonly isInteractiveUserMessage?: boolean | undefined;
  readonly isWakeNotification?: boolean | undefined;
  readonly isCompactionFlush?: boolean | undefined;
}

export function classifyTelemetryTriggerKind(
  input: ClassifyTelemetryTriggerInput,
): RsiTelemetryTriggerKind {
  if (input.isCompactionFlush === true) return "compaction";
  const title = (input.title ?? "").trim();
  const scheduledTaskId = (input.scheduledTaskId ?? "").trim();
  if (
    input.isRsiExperiment === true ||
    (!input.isBotThread && RSI_EXPERIMENT_TITLE_PATTERN.test(title))
  ) {
    return RSI_VERIFIER_TITLE_PATTERN.test(title) ? "rsi_verifier" : "rsi_experiment";
  }
  if (input.routineKind === "dream") return "dream";
  if (input.routineKind === "heartbeat") return "heartbeat";
  if (input.routineKind === "routine") return "routine";
  if (scheduledTaskId !== "") {
    if (DREAM_TASK_PATTERN.test(scheduledTaskId)) return "dream";
    if (HEARTBEAT_TASK_PATTERN.test(scheduledTaskId)) return "heartbeat";
    return "routine";
  }
  if (input.isInteractiveUserMessage === true) return "user";
  if (input.isWakeNotification === true) return "wake";
  if (input.isSubagent === true || !input.isBotThread) return "worker";
  return "user";
}

export interface ClassifyTelemetryCategoryInput {
  readonly isBotThread: boolean;
  readonly title?: string | null | undefined;
  readonly scheduledTaskId?: string | null | undefined;
  readonly routineKind?: TelemetryRoutineKind | null | undefined;
  readonly isSubagent?: boolean | undefined;
  readonly isRsiExperiment?: boolean | undefined;
}

export function classifyTelemetryCategory(
  input: ClassifyTelemetryCategoryInput,
): RsiTelemetryCategory {
  if (input.isRsiExperiment === true) return "experiment";
  const title = (input.title ?? "").trim();
  const scheduledTaskId = (input.scheduledTaskId ?? "").trim();
  if (!input.isBotThread && RSI_EXPERIMENT_TITLE_PATTERN.test(title)) {
    return "experiment";
  }
  if (input.routineKind === "dream") {
    return "dream";
  }
  if (input.routineKind === "heartbeat" || input.routineKind === "routine") {
    return "routine";
  }
  if (scheduledTaskId !== "") {
    return DREAM_TITLE_PATTERN.test(title) || DREAM_TASK_PATTERN.test(scheduledTaskId)
      ? "dream"
      : "routine";
  }
  if (input.isSubagent === true || !input.isBotThread) {
    return "worker";
  }
  return "chat";
}

const nextWeaknessId = () =>
  SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.map((uuid) => `wk-${uuid}`),
  );

const ROLLING_WINDOW_SIZE = 20;
const ROLLING_TOOL_ERROR_MIN_TURNS = 4;
const ROLLING_TOOL_ERROR_RATE_THRESHOLD = 0.35;
const SINGLE_TURN_TOOL_ERROR_THRESHOLD = 2;
const NOISY_RECALL_CHARS_THRESHOLD = 1_400;
const NOISY_RECALL_FILTERED_THRESHOLD = 3;
const LOW_CACHE_MIN_TURNS = 6;
const LOW_CACHE_MIN_AVG_INPUT_TOKENS = 10_000;
const LOW_CACHE_HIT_RATE_THRESHOLD = 0.55;
const FREQUENT_COMPACTIONS_THRESHOLD = 3;
const HIGH_ROUTINE_SPEND_MIN_TURNS = 8;
const HIGH_ROUTINE_SPEND_USD_THRESHOLD = 1.5;
const HIGH_ROUTINE_SPEND_SHARE_THRESHOLD = 0.6;

export interface RecordTurnTelemetryInput {
  readonly id: string;
  readonly botThreadId: ThreadId;
  readonly threadId: ThreadId;
  readonly runId?: string | null | undefined;
  readonly providerTurnId?: string | null | undefined;
  readonly category: RsiTelemetryCategory;
  readonly triggerKind?: RsiTelemetryTriggerKind | undefined;
  readonly routineTaskId?: string | null | undefined;
  readonly routineTitle?: string | null | undefined;
  readonly provider?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly inputTokens: number;
  /** Input tokens with a known cache breakdown (excludes `otherUsage` whose breakdown is unavailable). */
  readonly cacheEligibleInputTokens?: number | undefined;
  readonly outputTokens: number;
  readonly cachedTokens?: number | undefined;
  readonly cacheCreationTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly modelCalls?: number | undefined;
  readonly otherInputTokens?: number | undefined;
  readonly otherOutputTokens?: number | undefined;
  readonly usdCost?: number | null | undefined;
  readonly usdPricingAvailable?: boolean | undefined;
  readonly cacheSavingsUsd?: number | undefined;
  readonly rateTable?: ModelRateTable | undefined;
  readonly priceOverrides?: Readonly<Record<string, UsageModelPriceOverride>> | undefined;
  readonly durationMs?: number | undefined;
  readonly toolErrors?: number | undefined;
  readonly failedTools?: ReadonlyArray<string> | undefined;
  readonly failureSummary?: string | undefined;
  readonly compactionOccurred?: boolean | undefined;
  readonly stallOccurred?: boolean | undefined;
  readonly correctionOccurred?: boolean | undefined;
  readonly recallInjectedChars?: number | undefined;
  readonly recallStaleFiltered?: number | undefined;
  readonly recallDuplicatesFiltered?: number | undefined;
  readonly outcome?: string | undefined;
  readonly startedAt?: string | null | undefined;
  readonly createdAt: string;
  /** True when called inside an active SQL transaction after `ensureRsiTables` already ran. */
  readonly skipEnsureTables?: boolean | undefined;
}

export interface RecordTurnTelemetryResult {
  readonly recorded: true;
  readonly usdCost: number;
  readonly cacheSavingsUsd: number;
  readonly weaknessesUpdated: number;
}

interface RecentTelemetryRow {
  readonly tool_errors: number;
  readonly cache_eligible_input_tokens: number;
  readonly cached_tokens: number;
  readonly compaction_occurred: number;
  readonly category: string;
  readonly usd_cost: number;
}

export const recordTurnTelemetryAndDetectWeaknesses = Effect.fn(
  "NukoRsi.recordTurnTelemetryAndDetectWeaknesses",
)(function* (sql: SqlClient.SqlClient, input: RecordTurnTelemetryInput) {
  if (input.skipEnsureTables !== true) {
    yield* ensureRsiTables(sql);
  }

  const inputTokens = safeTokenCount(input.inputTokens);
  const cacheEligibleInputTokens =
    input.cacheEligibleInputTokens !== undefined
      ? Math.min(inputTokens, safeTokenCount(input.cacheEligibleInputTokens))
      : input.cachedTokens !== undefined
        ? inputTokens
        : 0;
  const outputTokens = safeTokenCount(input.outputTokens);
  const cachedTokens = safeTokenCount(input.cachedTokens);
  const cacheCreationTokens = safeTokenCount(input.cacheCreationTokens);
  const reasoningTokens = safeTokenCount(input.reasoningTokens);
  const durationMs = safeTokenCount(input.durationMs);
  const toolErrors = safeTokenCount(input.toolErrors);
  const compactionOccurred = input.compactionOccurred === true;
  const stallOccurred = input.stallOccurred === true;
  const correctionOccurred = input.correctionOccurred === true;
  const recallInjectedChars = safeTokenCount(input.recallInjectedChars);
  const recallStaleFiltered = safeTokenCount(input.recallStaleFiltered);
  const recallDuplicatesFiltered = safeTokenCount(input.recallDuplicatesFiltered);
  const outcome = input.outcome ?? "completed";

  const priced = estimateTurnPricing({
    model: input.model,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheCreationTokens,
    reasoningTokens,
    modelCalls: input.modelCalls,
    otherInputTokens: input.otherInputTokens,
    otherOutputTokens: input.otherOutputTokens,
    rateTable: input.rateTable,
    overrides: input.priceOverrides,
  });
  const usdPricingAvailable =
    input.usdPricingAvailable !== undefined
      ? input.usdPricingAvailable
      : input.usdCost === null
        ? false
        : input.usdCost !== undefined
          ? true
          : priced.usdPricingAvailable;
  const usdCost =
    input.usdCost === undefined
      ? priced.usdCost
      : input.usdCost === null
        ? 0
        : roundUsd6(input.usdCost);
  const cacheSavingsUsd =
    input.cacheSavingsUsd === undefined ? priced.cacheSavingsUsd : roundUsd6(input.cacheSavingsUsd);

  yield* recordTelemetryRow(sql, {
    id: input.id,
    botThreadId: input.botThreadId,
    threadId: input.threadId,
    runId: input.runId ?? null,
    providerTurnId: input.providerTurnId ?? null,
    category: input.category,
    triggerKind: input.triggerKind ?? "other",
    routineTaskId: input.routineTaskId ?? null,
    routineTitle: input.routineTitle ?? null,
    provider: input.provider ?? null,
    model: input.model ?? null,
    inputTokens,
    cacheEligibleInputTokens,
    outputTokens,
    cachedTokens,
    cacheCreationTokens,
    reasoningTokens,
    usdCost: usdPricingAvailable ? usdCost : null,
    usdPricingAvailable,
    cacheSavingsUsd,
    durationMs,
    toolErrors,
    compactionOccurred,
    stallOccurred,
    correctionOccurred,
    recallInjectedChars,
    recallStaleFiltered,
    recallDuplicatesFiltered,
    outcome,
    startedAt: input.startedAt ?? null,
    createdAt: input.createdAt,
  });

  const isSyntheticRow =
    input.id.startsWith("rec-") ||
    input.id.startsWith("stall-") ||
    input.id.startsWith("corr-") ||
    input.id.startsWith("verif-");
  const recentRows = isSyntheticRow
    ? ([] as ReadonlyArray<RecentTelemetryRow>)
    : yield* sql<RecentTelemetryRow>`
        SELECT
          tool_errors,
          CASE
            WHEN cache_eligible_input_tokens IS NOT NULL THEN cache_eligible_input_tokens
            WHEN cached_tokens > 0 OR cache_creation_tokens > 0 THEN input_tokens
            ELSE 0
          END AS cache_eligible_input_tokens,
          cached_tokens,
          compaction_occurred,
          category,
          usd_cost
        FROM nuko_rsi_telemetry
        WHERE bot_thread_id = ${input.botThreadId}
          AND id NOT LIKE 'rec-%'
          AND id NOT LIKE 'stall-%'
          AND id NOT LIKE 'corr-%'
          AND id NOT LIKE 'verif-%'
        ORDER BY created_at DESC, rowid DESC
        LIMIT ${ROLLING_WINDOW_SIZE}
      `;

  const recentCount = recentRows.length;
  const recentToolErrors = recentRows.reduce((sum, row) => sum + row.tool_errors, 0);
  const rollingToolErrorRate = recentCount === 0 ? 0 : recentToolErrors / recentCount;

  let weaknessesUpdated = 0;

  if (
    toolErrors >= SINGLE_TURN_TOOL_ERROR_THRESHOLD ||
    (toolErrors > 0 &&
      !isSyntheticRow &&
      recentCount >= ROLLING_TOOL_ERROR_MIN_TURNS &&
      rollingToolErrorRate >= ROLLING_TOOL_ERROR_RATE_THRESHOLD)
  ) {
    yield* upsertWeakness(sql, {
      id: yield* nextWeaknessId(),
      botThreadId: input.botThreadId,
      domain: "behavior",
      source: "telemetry",
      title: "High tool error rate in recent turns",
      evidence: `Turn ${input.id} recorded ${toolErrors} tool error(s); rolling ${recentCount}-turn error rate is ${rollingToolErrorRate.toFixed(2)}.`,
      fingerprint: "telemetry:high-tool-errors",
      severity: 3,
      nowIso: input.createdAt,
    });
    weaknessesUpdated += 1;

    if (toolErrors >= SINGLE_TURN_TOOL_ERROR_THRESHOLD) {
      const failedTools = (input.failedTools ?? [])
        .map((t) => sanitizeLiveEvalText(t, 80))
        .filter((t): t is string => t !== null)
        .slice(0, 6);
      const summaryText =
        sanitizeLiveEvalText(
          input.failureSummary ??
            `Tool error burst (${toolErrors} errors${failedTools.length > 0 ? `: ${failedTools.join(", ")}` : ""})`,
          300,
        ) ?? `Tool error burst (${toolErrors} errors)`;
      const fpKey = failedTools.length > 0 ? failedTools.join(",") : `${input.category}:${outcome}`;
      yield* upsertLiveEvalCase(sql, {
        id: `lec-${yield* nextWeaknessId()}`,
        botThreadId: input.botThreadId,
        domain: "behavior",
        source: "tool_error",
        fingerprint: normalizeLiveEvalFingerprint("tool_error", fpKey),
        summary: summaryText,
        payload: {
          kind: "tool_error",
          failedTools,
          errorSummary: summaryText,
          toolErrors,
          outcome,
        },
        nowIso: input.createdAt,
      }).pipe(Effect.ignore);
    }
  }

  if (stallOccurred) {
    yield* upsertWeakness(sql, {
      id: yield* nextWeaknessId(),
      botThreadId: input.botThreadId,
      domain: "software",
      source: "telemetry",
      title: "Worker or turn stall detected",
      evidence: `Stall detected on thread ${input.threadId} during turn ${input.id} (${input.category}).`,
      fingerprint: "telemetry:worker-stalls",
      severity: 4,
      nowIso: input.createdAt,
    });
    weaknessesUpdated += 1;
  }

  if (
    outcome === "failed" ||
    outcome === "interrupted" ||
    outcome === "timed_out" ||
    stallOccurred
  ) {
    if (outcome === "failed" || outcome === "interrupted" || outcome === "timed_out") {
      const isVerifierTimeout = outcome === "timed_out" && input.triggerKind === "rsi_verifier";
      yield* upsertWeakness(sql, {
        id: yield* nextWeaknessId(),
        botThreadId: input.botThreadId,
        domain: "software",
        source: "telemetry",
        title: isVerifierTimeout
          ? "RSI verifier step timed out"
          : outcome === "timed_out"
            ? "Turn timed out before completion"
            : "Turn ended with failure or interruption",
        evidence:
          input.failureSummary !== undefined && input.failureSummary.trim() !== ""
            ? input.failureSummary.trim().slice(0, 600)
            : `Turn ${input.id} on thread ${input.threadId} ended with outcome "${outcome}" (model: ${input.model ?? "unknown"}).`,
        fingerprint: isVerifierTimeout
          ? "telemetry:rsi-verifier-timeouts"
          : "telemetry:turn-failures",
        severity: 3,
        nowIso: input.createdAt,
      });
      weaknessesUpdated += 1;
    }

    const failedTools = (input.failedTools ?? [])
      .map((t) => sanitizeLiveEvalText(t, 80))
      .filter((t): t is string => t !== null)
      .slice(0, 6);
    const summaryText =
      sanitizeLiveEvalText(
        input.failureSummary ??
          `Turn ${stallOccurred ? "stalled" : outcome} (${input.category}${failedTools.length > 0 ? `, tools: ${failedTools.join(", ")}` : ""})`,
        300,
      ) ?? `Turn ${stallOccurred ? "stalled" : outcome}`;
    const fpKey = `${stallOccurred ? "stalled" : outcome}:${input.category}:${failedTools.join(",") || "none"}`;
    yield* upsertLiveEvalCase(sql, {
      id: `lec-${yield* nextWeaknessId()}`,
      botThreadId: input.botThreadId,
      domain: "software",
      source: "turn_failure",
      fingerprint: normalizeLiveEvalFingerprint("turn_failure", fpKey),
      summary: summaryText,
      payload: {
        kind: "turn_failure",
        outcome: stallOccurred ? "stalled" : outcome,
        errorSummary: summaryText,
        failedTools,
        compactionOccurred,
        usdCost,
      },
      nowIso: input.createdAt,
    }).pipe(Effect.ignore);
  }

  if (
    recallInjectedChars >= NOISY_RECALL_CHARS_THRESHOLD &&
    recallStaleFiltered + recallDuplicatesFiltered >= NOISY_RECALL_FILTERED_THRESHOLD
  ) {
    yield* upsertWeakness(sql, {
      id: yield* nextWeaknessId(),
      botThreadId: input.botThreadId,
      domain: "memory",
      source: "telemetry",
      title: "Noisy memory recall consuming prompt budget",
      evidence: `Turn ${input.id} injected ${recallInjectedChars} chars while filtering ${recallStaleFiltered} stale and ${recallDuplicatesFiltered} duplicate recall lines.`,
      fingerprint: "telemetry:noisy-memory-recall",
      severity: 2,
      nowIso: input.createdAt,
    });
    weaknessesUpdated += 1;
  }

  // Rolling provider-turn efficiency detectors run only on real provider-turn observations.
  if (!isSyntheticRow) {
    // Efficiency detector 1: low prompt-cache hit rate on heavy multi-turn sessions.
    const cacheWindow = recentRows
      .filter((row) => row.cache_eligible_input_tokens > 0)
      .slice(0, 10);
    if (cacheWindow.length >= LOW_CACHE_MIN_TURNS) {
      const windowInput = cacheWindow.reduce(
        (sum, row) => sum + row.cache_eligible_input_tokens,
        0,
      );
      const windowCached = cacheWindow.reduce((sum, row) => sum + row.cached_tokens, 0);
      const avgInput = windowInput / cacheWindow.length;
      const hitRate = computeCacheHitRate(windowInput, windowCached);
      if (avgInput >= LOW_CACHE_MIN_AVG_INPUT_TOKENS && hitRate < LOW_CACHE_HIT_RATE_THRESHOLD) {
        yield* upsertWeakness(sql, {
          id: yield* nextWeaknessId(),
          botThreadId: input.botThreadId,
          domain: "behavior",
          source: "telemetry",
          title: "Low prompt-cache hit rate on multi-turn context",
          evidence: `Last ${cacheWindow.length} turns averaged ${Math.round(avgInput).toLocaleString()} input tokens with ${(hitRate * 100).toFixed(1)}% cache hits (target >=55%). Check volatile prompt prefixes or session restarts.`,
          fingerprint: "telemetry:low-cache-hit-rate",
          severity: 3,
          nowIso: input.createdAt,
        });
        weaknessesUpdated += 1;
      }
    }

    // Efficiency detector 2: frequent context compactions in the rolling window.
    const recentCompactions = recentRows.reduce((sum, row) => sum + row.compaction_occurred, 0);
    if (compactionOccurred && recentCompactions >= FREQUENT_COMPACTIONS_THRESHOLD) {
      yield* upsertWeakness(sql, {
        id: yield* nextWeaknessId(),
        botThreadId: input.botThreadId,
        domain: "memory",
        source: "telemetry",
        title: "Frequent context compactions inflating token usage",
        evidence: `${recentCompactions} compactions recorded across the last ${recentCount} turns; prefer bounded tool reads, deterministic recipes, and compact recall budgets.`,
        fingerprint: "telemetry:frequent-compactions",
        severity: 3,
        nowIso: input.createdAt,
      });
      weaknessesUpdated += 1;
    }

    // Efficiency detector 3: high routine/background spend share (prime candidate for deterministic recipes).
    if (recentCount >= HIGH_ROUTINE_SPEND_MIN_TURNS) {
      const routineRows = recentRows.filter((row) => row.category === "routine");
      const routineUsd = routineRows.reduce((sum, row) => sum + row.usd_cost, 0);
      const routineShare = routineRows.length / recentCount;
      if (
        routineShare >= HIGH_ROUTINE_SPEND_SHARE_THRESHOLD &&
        routineUsd >= HIGH_ROUTINE_SPEND_USD_THRESHOLD
      ) {
        yield* upsertWeakness(sql, {
          id: yield* nextWeaknessId(),
          botThreadId: input.botThreadId,
          domain: "behavior",
          source: "telemetry",
          title: "High routine spend: routines to make cheaper",
          evidence: `${routineRows.length}/${recentCount} recent turns (${(routineShare * 100).toFixed(0)}%) were routines totaling $${routineUsd.toFixed(2)}. Make them cheaper with t3_bot_routine_save: keep pauseWhenAway on, widen the schedule, or narrow what each run reads.`,
          fingerprint: "telemetry:high-routine-spend",
          severity: 2,
          nowIso: input.createdAt,
        });
        weaknessesUpdated += 1;
      }
    }
  }

  return {
    recorded: true,
    usdCost,
    cacheSavingsUsd,
    weaknessesUpdated,
  } satisfies RecordTurnTelemetryResult;
});

const TERMINAL_PROVIDER_TURN_STATUSES: ReadonlySet<OrchestrationV2ProviderTurn["status"]> = new Set(
  ["completed", "failed", "interrupted", "cancelled"],
);

const TOOL_TURN_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
]);

const isFailedToolItem = (item: OrchestrationV2TurnItem): boolean => {
  if (!TOOL_TURN_ITEM_TYPES.has(item.type)) return false;
  if (item.status === "failed") return true;
  if (item.type === "command_execution") {
    if (item.outputIndicatesFailure === true) return true;
    if (typeof item.exitCode === "number" && item.exitCode !== 0) return true;
  }
  return false;
};

/** Estimates the number of primary LLM requests in a turn from tool-call round-trips. */
function estimateTurnModelCalls(items: ReadonlyArray<OrchestrationV2TurnItem>): number {
  let calls = 1;
  let inToolBatch = false;
  let lastToolCompletedMs: number | null = null;
  for (const item of items) {
    if (TOOL_TURN_ITEM_TYPES.has(item.type)) {
      const startedMs = item.startedAt === null ? null : DateTime.toEpochMillis(item.startedAt);
      const completedMs =
        item.completedAt === null ? null : DateTime.toEpochMillis(item.completedAt);
      if (!inToolBatch) {
        calls += 1;
        inToolBatch = true;
      } else if (
        lastToolCompletedMs !== null &&
        startedMs !== null &&
        startedMs >= lastToolCompletedMs
      ) {
        calls += 1;
      }
      if (completedMs !== null) {
        lastToolCompletedMs =
          lastToolCompletedMs === null ? completedMs : Math.max(lastToolCompletedMs, completedMs);
      }
    } else if (item.type !== "user_message" && item.type !== "notification") {
      inToolBatch = false;
      lastToolCompletedMs = null;
    }
  }
  return calls;
}

export const resolveOwningBotThreadId = Effect.fn("NukoRsi.resolveOwningBotThreadId")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  thread: OrchestrationV2AppThread,
) {
  if (nukoIsBot(thread)) return thread.id;

  const visited = new Set<string>();
  let current: OrchestrationV2AppThread | null = thread;
  let localBotId: ThreadId | null = null;
  let linkedBotId: ThreadId | null = null;

  while (current !== null && !visited.has(current.id)) {
    visited.add(current.id);

    // Stop immediately at any user fork: neither a fork nor any subagent descending from a fork
    // may leak into Bot telemetry, even if it inherited `linkOrigin.nukoBotThreadId`.
    if (current.lineage.relationshipToParent === "fork") {
      return null;
    }

    const currentId = current.id;
    if (nukoIsBot(current)) {
      return currentId;
    }

    if (localBotId === null && current.groupedUnderThreadId != null) {
      const grouped = yield* projections
        .findThread(current.groupedUnderThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (grouped !== null && nukoIsBot(grouped)) {
        localBotId = grouped.id;
      }
    }

    const originBotId = current.linkOrigin?.nukoBotThreadId?.trim();
    if (linkedBotId === null && originBotId !== undefined && originBotId !== "") {
      linkedBotId = ThreadId.make(originBotId);
    }

    // If this node is not a subagent and we already identified a local owning Bot, stop here.
    if (current.lineage.relationshipToParent !== "subagent" && localBotId !== null) {
      return localBotId;
    }

    if (current.lineage.parentThreadId === null) {
      break;
    }

    const parent: OrchestrationV2AppThread | null = yield* projections
      .findThread(current.lineage.parentThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (parent === null) {
      // Parent row is missing locally (e.g. remote host or pruned row): preserve explicit remote
      // `linkOrigin.nukoBotThreadId` or any local Bot found along the walked prefix.
      break;
    }

    if (current.lineage.relationshipToParent === "subagent") {
      current = parent;
      continue;
    }

    const parentId = parent.id;
    if (nukoIsBot(parent)) {
      return parentId;
    }
    break;
  }

  return localBotId ?? linkedBotId;
});

export function computeCacheHitRate(inputTokens: number, cachedTokens: number): number {
  const safeInput = safeTokenCount(inputTokens);
  if (safeInput <= 0) return 1;
  return Math.min(1, Math.max(0, safeTokenCount(cachedTokens) / safeInput));
}

export interface NormalizedTurnTokenUsage {
  /** Total input tokens (primary + otherUsage) for budget accounting. */
  readonly inputTokens: number;
  /** Primary-agent input tokens whose cache breakdown is known (denominator for cacheHitRate). */
  readonly cacheEligibleInputTokens: number;
  /** Total output tokens (primary + otherUsage) for budget accounting. */
  readonly outputTokens: number;
  readonly primaryOutputTokens: number;
  readonly cachedTokens: number;
  readonly cacheCreationTokens: number;
  readonly reasoningTokens: number;
  /** Additional provider-ledger tokens whose model/cache breakdown is unavailable. */
  readonly excludedOtherInputTokens: number;
  readonly excludedOtherOutputTokens: number;
}

/**
 * Separates primary-agent usage (known cache breakdown) from `otherUsage` (subagent/compaction
 * ledger counts without a cache breakdown) so total budget accounting keeps all tokens while
 * cache hit rates are computed strictly from `cacheEligibleInputTokens`.
 */
export function normalizeTurnUsageForTelemetry(
  turn: Pick<OrchestrationV2ProviderTurn, "turnTokenUsage" | "tokenUsage">,
): NormalizedTurnTokenUsage {
  const primary = turn.turnTokenUsage;
  const fallback = turn.tokenUsage;
  const primaryInputTokens = safeTokenCount(primary?.inputTokens ?? fallback?.inputTokens);
  const primaryOutputTokens = safeTokenCount(primary?.outputTokens ?? fallback?.outputTokens);
  const excludedOtherInputTokens = safeTokenCount(primary?.otherUsage?.inputTokens);
  const excludedOtherOutputTokens = safeTokenCount(primary?.otherUsage?.outputTokens);
  const hasCacheReadCounter =
    primary?.cachedInputTokens !== undefined || fallback?.cachedInputTokens !== undefined;
  const cachedTokens = Math.min(
    primaryInputTokens,
    safeTokenCount(primary?.cachedInputTokens ?? fallback?.cachedInputTokens),
  );
  const cacheCreationTokens = Math.min(
    Math.max(0, primaryInputTokens - cachedTokens),
    safeTokenCount(primary?.cacheCreationTokens),
  );
  const reasoningTokens = Math.min(primaryOutputTokens, safeTokenCount(primary?.reasoningTokens));
  return {
    inputTokens: primaryInputTokens + excludedOtherInputTokens,
    cacheEligibleInputTokens: hasCacheReadCounter ? primaryInputTokens : 0,
    outputTokens: primaryOutputTokens + excludedOtherOutputTokens,
    primaryOutputTokens,
    cachedTokens,
    cacheCreationTokens,
    reasoningTokens,
    excludedOtherInputTokens,
    excludedOtherOutputTokens,
  };
}

interface ResolvedTurnRoutine {
  readonly kind: TelemetryRoutineKind | null;
  readonly taskId: string | null;
  readonly title: string | null;
}

const resolveRoutineForTurn = Effect.fn("NukoRsi.resolveRoutineForTurn")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly scheduledTaskId: string | null;
    readonly allowThreadHistoryFallback: boolean;
  },
): Effect.fn.Return<ResolvedTurnRoutine | null> {
  const mapKind = (kind: string | null): TelemetryRoutineKind => {
    if (kind === "heartbeat") return "heartbeat";
    if (kind === "dream") return "dream";
    return "routine";
  };

  if (input.scheduledTaskId !== null) {
    const byTask = yield* sql<{
      readonly kind: string | null;
      readonly title: string | null;
    }>`
      SELECT r.kind AS kind, st.title AS title
      FROM nuko_routines r
      LEFT JOIN scheduled_tasks st ON st.task_id = r.task_id
      WHERE r.task_id = ${input.scheduledTaskId}
      LIMIT 1
    `.pipe(
      Effect.orElseSucceed(
        () => [] as ReadonlyArray<{ readonly kind: string | null; readonly title: string | null }>,
      ),
    );
    if (byTask[0] !== undefined) {
      return {
        kind: mapKind(byTask[0].kind),
        taskId: input.scheduledTaskId,
        title: byTask[0].title,
      };
    }
    const taskTitle = yield* sql<{ readonly title: string | null }>`
      SELECT title FROM scheduled_tasks WHERE task_id = ${input.scheduledTaskId} LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly title: string | null }>));
    return {
      kind: null,
      taskId: input.scheduledTaskId,
      title: taskTitle[0]?.title ?? null,
    };
  }

  if (!input.allowThreadHistoryFallback) return null;

  const byThread = yield* sql<{
    readonly kind: string | null;
    readonly task_id: string;
    readonly title: string | null;
  }>`
    SELECT r.kind AS kind, run.task_id AS task_id, st.title AS title
    FROM nuko_routine_runs run
    JOIN nuko_routines r ON r.task_id = run.task_id
    LEFT JOIN scheduled_tasks st ON st.task_id = run.task_id
    WHERE run.thread_id = ${input.threadId}
    ORDER BY run.started_at DESC
    LIMIT 1
  `.pipe(
    Effect.orElseSucceed(
      () =>
        [] as ReadonlyArray<{
          readonly kind: string | null;
          readonly task_id: string;
          readonly title: string | null;
        }>,
    ),
  );
  if (byThread[0] === undefined) return null;
  return {
    kind: mapKind(byThread[0].kind),
    taskId: byThread[0].task_id,
    title: byThread[0].title,
  };
});

export interface HandleOrchestrationDomainEventForRsiDeps {
  readonly sql: SqlClient.SqlClient;
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly onUpdated?: ((botThreadId: ThreadId) => Effect.Effect<void>) | undefined;
  readonly rateTable?: ModelRateTable | undefined;
  readonly resolveRateTable?: (() => Effect.Effect<ModelRateTable | undefined>) | undefined;
  readonly resolvePriceOverrides?:
    | (() => Effect.Effect<Readonly<Record<string, UsageModelPriceOverride>> | undefined>)
    | undefined;
}

export function handleOrchestrationDomainEventForRsi(
  deps: HandleOrchestrationDomainEventForRsiDeps,
): (event: OrchestrationV2DomainEvent) => Effect.Effect<void> {
  return Effect.fnUntraced(
    function* (event: OrchestrationV2DomainEvent) {
      if (event.type !== "provider-turn.updated") return;
      const turn = event.payload;
      if (!TERMINAL_PROVIDER_TURN_STATUSES.has(turn.status)) return;

      const thread = yield* deps.projections.findThread(event.threadId);
      if (thread === null) return;

      const botThreadId = yield* resolveOwningBotThreadId(deps.projections, thread);
      if (botThreadId === null) return;

      const rawTurnItems =
        typeof deps.projections.getThreadRecords === "function"
          ? yield* deps.projections
              .getThreadRecords(
                event.threadId,
                ["turnItems"],
                event.runId === undefined ? undefined : { turnItemRunId: event.runId },
              )
              .pipe(
                Effect.map((records) => records.turnItems),
                Effect.orElseSucceed((): ReadonlyArray<OrchestrationV2TurnItem> => []),
                Effect.catchCause(() =>
                  Effect.succeed([] as ReadonlyArray<OrchestrationV2TurnItem>),
                ),
              )
          : [];

      const matchingItems = rawTurnItems.filter(
        (item) =>
          item.providerTurnId === turn.id ||
          (item.providerTurnId === null && event.runId !== undefined && item.runId === event.runId),
      );

      const sortedMatchingItems = matchingItems.toSorted((a, b) => a.ordinal - b.ordinal);
      let toolErrors = 0;
      const failedTools: string[] = [];
      let compactionOccurred = false;
      let scheduledTaskId: string | null = null;
      let initiatingTrigger: "wake" | "user" | "scheduled" | "compaction" | null = null;

      for (const item of sortedMatchingItems) {
        if (isFailedToolItem(item)) {
          toolErrors += 1;
          if (failedTools.length < 6) {
            const label =
              item.type === "dynamic_tool" && typeof item.toolName === "string"
                ? item.toolName
                : item.type;
            if (!failedTools.includes(label)) failedTools.push(label);
          }
        }
        if (item.type === "compaction") compactionOccurred = true;
        if (initiatingTrigger !== null) continue;
        if (item.type === "notification") {
          // Provider-emitted mid-turn notifications (such as Claude stop-hook continuations) carry
          // a `nativeItemRef`, whereas Bot wake notifications converted from the initiating message
          // have `nativeItemRef === null`.
          if (item.nativeItemRef === null) {
            initiatingTrigger = "wake";
          }
          continue;
        }
        if (item.type === "user_message") {
          if (item.scheduledTaskId !== undefined) {
            scheduledTaskId = item.scheduledTaskId;
            initiatingTrigger = "scheduled";
          } else if (
            isServerPreCompactionFlushMessage({
              id: item.messageId ?? "",
              createdBy: item.createdBy,
              creationSource: item.creationSource,
              text: item.text,
            })
          ) {
            initiatingTrigger = "compaction";
          } else if (
            item.createdBy === "agent" &&
            (item.creationSource === "server" ||
              item.creationSource === "mcp" ||
              item.senderThreadId !== undefined ||
              item.linkedSender !== undefined)
          ) {
            initiatingTrigger = "wake";
          } else if (item.createdBy === "user") {
            initiatingTrigger = "user";
          }
        }
      }

      const usage = normalizeTurnUsageForTelemetry(turn);
      const modelCalls = estimateTurnModelCalls(sortedMatchingItems);
      const routineInfo = yield* resolveRoutineForTurn(deps.sql, {
        threadId: event.threadId,
        scheduledTaskId,
        allowThreadHistoryFallback: initiatingTrigger === null || initiatingTrigger === "scheduled",
      });
      const routineKind = routineInfo?.kind ?? null;
      const durationMs =
        turn.startedAt !== null && turn.completedAt !== null
          ? Math.max(
              0,
              DateTime.toEpochMillis(turn.completedAt) - DateTime.toEpochMillis(turn.startedAt),
            )
          : 0;
      const model =
        turn.model ?? turn.turnTokenUsage?.models?.[0] ?? thread.modelSelection.model ?? null;
      const isRsiExperiment =
        thread.tags?.some((tag) => tag === "rsi-experiment" || tag === "rsi") === true;
      const category = classifyTelemetryCategory({
        isBotThread: nukoIsBot(thread),
        title: thread.title,
        scheduledTaskId,
        routineKind,
        isSubagent: thread.lineage.relationshipToParent === "subagent",
        isRsiExperiment,
      });
      const triggerKind = classifyTelemetryTriggerKind({
        isBotThread: nukoIsBot(thread),
        title: thread.title,
        scheduledTaskId,
        routineKind,
        isSubagent: thread.lineage.relationshipToParent === "subagent",
        isRsiExperiment,
        isInteractiveUserMessage: initiatingTrigger === "user",
        isWakeNotification: initiatingTrigger === "wake",
        isCompactionFlush: initiatingTrigger === "compaction",
      });
      const rateTable = deps.rateTable ?? (yield* deps.resolveRateTable?.() ?? Effect.undefined);
      const priceOverrides =
        deps.resolvePriceOverrides === undefined
          ? undefined
          : yield* deps.resolvePriceOverrides().pipe(Effect.orElseSucceed(() => undefined));
      const startedAt = turn.startedAt !== null ? DateTime.formatIso(turn.startedAt) : null;
      const createdAt = DateTime.formatIso(turn.completedAt ?? event.occurredAt);

      yield* recordTurnTelemetryAndDetectWeaknesses(deps.sql, {
        id: `turn:${turn.id}`,
        botThreadId,
        threadId: event.threadId,
        runId: event.runId ?? null,
        providerTurnId: turn.id,
        category,
        triggerKind,
        routineTaskId:
          category === "routine" || category === "dream"
            ? (routineInfo?.taskId ?? scheduledTaskId)
            : null,
        routineTitle:
          category === "routine" || category === "dream"
            ? (routineInfo?.title ?? thread.title ?? null)
            : null,
        provider: thread.modelSelection.instanceId,
        model,
        inputTokens: usage.inputTokens,
        cacheEligibleInputTokens: usage.cacheEligibleInputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: usage.cachedTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        reasoningTokens: usage.reasoningTokens,
        modelCalls,
        otherInputTokens: usage.excludedOtherInputTokens,
        otherOutputTokens: usage.excludedOtherOutputTokens,
        rateTable,
        priceOverrides,
        durationMs,
        toolErrors,
        ...(failedTools.length > 0 ? { failedTools } : {}),
        compactionOccurred,
        outcome: turn.status,
        startedAt,
        createdAt,
      });

      if (deps.onUpdated !== undefined) {
        yield* deps.onUpdated(botThreadId);
      }
    },
    (effect) => effect.pipe(Effect.ignoreCause),
  );
}
