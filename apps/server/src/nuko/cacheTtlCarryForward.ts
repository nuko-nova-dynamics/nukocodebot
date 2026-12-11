import type {
  OrchestrationV2ProviderTurnTokenUsage,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { IdleCompactionRecords } from "../orchestration-v2/IdleCompaction.ts";

const MAX_TRACKED_THREADS = 2_048;

interface CarriedCacheTtlEntry {
  readonly providerThreadId: ProviderThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerSessionId: string | null;
  readonly nativeThreadRefId: string | null;
  readonly compactionBoundary: number;
  readonly ttlMs: number;
}

interface CompactionBoundaryEntry {
  readonly ordinal: number;
  readonly completedAtMs: number | null;
}

const carriedByThread = new Map<ThreadId, CarriedCacheTtlEntry>();
const compactionBoundaryByThread = new Map<ThreadId, CompactionBoundaryEntry>();

const setBoundedMap = <K, V>(map: Map<K, V>, key: K, value: V): void => {
  // Refresh insertion order for bounded LRU eviction.
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_TRACKED_THREADS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
};

const toEpochMsOrNull = (value: DateTime.Utc | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const ms = DateTime.toEpochMillis(value);
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Clears any carried prompt-cache TTL for a thread and, when called on a `/compact` run,
 * records the compaction boundary so earlier pre-compaction turns/runs cannot re-seed it.
 */
export const nukoClearCarriedPromptCacheTtl = (
  threadId: ThreadId,
  compactionRunOrdinal?: number,
  compactionCompletedAt?: DateTime.Utc | null,
): void => {
  carriedByThread.delete(threadId);
  const nextOrdinal =
    typeof compactionRunOrdinal === "number" &&
    Number.isFinite(compactionRunOrdinal) &&
    compactionRunOrdinal > 0
      ? compactionRunOrdinal
      : 0;
  const completedAtMs = toEpochMsOrNull(compactionCompletedAt);
  if (nextOrdinal > 0 || completedAtMs !== null) {
    const existing = compactionBoundaryByThread.get(threadId);
    const mergedOrdinal = Math.max(existing?.ordinal ?? 0, nextOrdinal);
    const mergedCompletedAtMs =
      completedAtMs !== null &&
      (existing?.completedAtMs === null ||
        existing?.completedAtMs === undefined ||
        completedAtMs > existing.completedAtMs)
        ? completedAtMs
        : (existing?.completedAtMs ?? null);
    setBoundedMap(compactionBoundaryByThread, threadId, {
      ordinal: mergedOrdinal,
      completedAtMs: mergedCompletedAtMs,
    });
  }
};

/** Backwards-compatible alias for clearing carried prompt-cache TTL on a thread. */
export const clearCarriedPromptCacheTtl = nukoClearCarriedPromptCacheTtl;

/** Test-only reset for the in-memory prompt-cache TTL carry-forward state. */
export const resetCarriedPromptCacheTtlsForTest = (): void => {
  carriedByThread.clear();
  compactionBoundaryByThread.clear();
};

/** Reads the currently carried prompt-cache TTL for a thread, if any. */
export const getCarriedPromptCacheTtl = (threadId: ThreadId): number | undefined =>
  carriedByThread.get(threadId)?.ttlMs;

const extractObservedTtlMs = (usage: OrchestrationV2ProviderTurnTokenUsage): number | undefined => {
  if (
    typeof usage.promptCacheTtlMs === "number" &&
    Number.isFinite(usage.promptCacheTtlMs) &&
    usage.promptCacheTtlMs > 0
  ) {
    return usage.promptCacheTtlMs;
  }
  if (usage.promptCacheExpiresAt === undefined) return undefined;
  const expiresAtMs = Date.parse(usage.promptCacheExpiresAt);
  const updatedAtMs = Date.parse(usage.updatedAt);
  if (!Number.isFinite(expiresAtMs) || !Number.isFinite(updatedAtMs)) return undefined;
  // Conservative lower bound (updatedAt >= requestedAt) so TTL is never overestimated.
  const remainingMs = expiresAtMs - updatedAtMs;
  return remainingMs > 0 ? remainingMs : undefined;
};

const MIN_FULL_CACHE_HIT_RATIO = 0.9;

/**
 * A turn served predominantly from Claude's prompt cache reports zero cache-creation tokens (so
 * upstream leaves `promptCacheTtlMs` and `promptCacheExpiresAt` undefined), yet it reads >= 90%
 * of its input from cache and refreshes the cache lifetime on the server side. Partial hits
 * (e.g. 100 cached tokens out of 230,000) do not qualify.
 */
const isCacheHitTurn = (usage: OrchestrationV2ProviderTurnTokenUsage): boolean => {
  if (
    typeof usage.cachedInputTokens !== "number" ||
    !Number.isFinite(usage.cachedInputTokens) ||
    usage.cachedInputTokens <= 0
  ) {
    return false;
  }
  const denominator =
    typeof usage.inputTokens === "number" &&
    Number.isFinite(usage.inputTokens) &&
    usage.inputTokens > 0
      ? usage.inputTokens
      : typeof usage.usedTokens === "number" &&
          Number.isFinite(usage.usedTokens) &&
          usage.usedTokens > 0
        ? usage.usedTokens
        : 0;
  if (denominator <= 0) return false;
  return usage.cachedInputTokens / denominator >= MIN_FULL_CACHE_HIT_RATIO;
};

const latestCompactionInHistory = (
  runs: IdleCompactionRecords["runs"],
  messages: IdleCompactionRecords["messages"],
): CompactionBoundaryEntry => {
  if (runs.length === 0 || messages.length === 0) return { ordinal: 0, completedAtMs: null };
  const compactMessageIds = new Set<string>();
  for (const message of messages) {
    if (message.text.trim().toLowerCase() === "/compact") {
      compactMessageIds.add(message.id);
    }
  }
  if (compactMessageIds.size === 0) return { ordinal: 0, completedAtMs: null };
  let maxOrdinal = 0;
  let completedAtMs: number | null = null;
  for (const run of runs) {
    if (compactMessageIds.has(run.userMessageId) && run.ordinal > maxOrdinal) {
      maxOrdinal = run.ordinal;
      completedAtMs =
        toEpochMsOrNull(run.completedAt) ??
        toEpochMsOrNull(run.startedAt) ??
        toEpochMsOrNull(run.requestedAt);
    }
  }
  return { ordinal: maxOrdinal, completedAtMs };
};

/**
 * Observes upstream cache TTL and carries it forward across 100%-cache-hit turns using request-start
 * `startedAt` (never `updatedAt`). Scoped to session + compaction boundary; fails safe (`null`) if unknown.
 */
export const nukoCarryPromptCacheWindow = (input: {
  readonly thread: Pick<IdleCompactionRecords["thread"], "id" | "providerInstanceId">;
  readonly providerThread: Pick<
    IdleCompactionRecords["providerThreads"][number],
    "id" | "providerInstanceId" | "providerSessionId" | "nativeThreadRef"
  >;
  readonly latestRun: Pick<IdleCompactionRecords["runs"][number], "id" | "ordinal">;
  readonly runs: IdleCompactionRecords["runs"];
  readonly messages: IdleCompactionRecords["messages"];
  readonly providerTurns: IdleCompactionRecords["providerTurns"];
  readonly endMs: number;
  readonly nowMs: number;
  readonly leadMs: number;
}): { readonly runId: RunId; readonly startMs: number; readonly endMs: number } | null => {
  const turnsWithUsage = input.providerTurns
    .filter(
      (
        turn,
      ): turn is IdleCompactionRecords["providerTurns"][number] & {
        readonly tokenUsage: OrchestrationV2ProviderTurnTokenUsage;
      } => turn.providerThreadId === input.providerThread.id && turn.tokenUsage !== undefined,
    )
    .toSorted(
      (left, right) =>
        Date.parse(right.tokenUsage.updatedAt) - Date.parse(left.tokenUsage.updatedAt),
    );
  const latestTurn = turnsWithUsage[0];
  if (latestTurn === undefined) return null;

  const threadId = input.thread.id;
  const providerThreadId = input.providerThread.id;
  const providerInstanceId = input.providerThread.providerInstanceId;
  const providerSessionId = input.providerThread.providerSessionId ?? null;
  const nativeThreadRefId =
    latestTurn.nativeThreadRef?.nativeId ?? input.providerThread.nativeThreadRef?.nativeId ?? null;

  const recordedBoundary = compactionBoundaryByThread.get(threadId);
  const historyCompaction = latestCompactionInHistory(input.runs, input.messages);
  const mergedOrdinal = Math.max(recordedBoundary?.ordinal ?? 0, historyCompaction.ordinal);
  const recordedAtMs = recordedBoundary?.completedAtMs ?? null;
  const historyAtMs = historyCompaction.completedAtMs;
  const mergedCompletedAtMs =
    recordedAtMs !== null && historyAtMs !== null
      ? Math.max(recordedAtMs, historyAtMs)
      : (recordedAtMs ?? historyAtMs);
  const effectiveBoundary: CompactionBoundaryEntry = {
    ordinal: mergedOrdinal,
    completedAtMs: mergedCompletedAtMs,
  };
  if (
    mergedOrdinal > (recordedBoundary?.ordinal ?? 0) ||
    mergedCompletedAtMs !== (recordedBoundary?.completedAtMs ?? null)
  ) {
    setBoundedMap(compactionBoundaryByThread, threadId, effectiveBoundary);
  }

  // Never seed or carry forward from a run or usage row at or before a known compaction boundary.
  const latestUpdatedMs = Date.parse(latestTurn.tokenUsage.updatedAt);
  if (
    input.latestRun.ordinal <= effectiveBoundary.ordinal ||
    (effectiveBoundary.completedAtMs !== null &&
      (!Number.isFinite(latestUpdatedMs) || latestUpdatedMs <= effectiveBoundary.completedAtMs))
  ) {
    carriedByThread.delete(threadId);
    return null;
  }

  const existing = carriedByThread.get(threadId);
  const existingValid =
    existing !== undefined &&
    existing.providerThreadId === providerThreadId &&
    existing.providerInstanceId === providerInstanceId &&
    existing.providerSessionId === providerSessionId &&
    existing.nativeThreadRefId === nativeThreadRefId &&
    existing.compactionBoundary === effectiveBoundary.ordinal;
  if (existing !== undefined && !existingValid) {
    carriedByThread.delete(threadId);
  }

  // Upstream already resolved an explicit expiry: observe TTL for later cache-hit turns and let
  // upstream's own return path handle the window.
  if (Number.isFinite(input.endMs)) {
    const observedTtlMs = extractObservedTtlMs(latestTurn.tokenUsage);
    if (observedTtlMs !== undefined) {
      setBoundedMap(carriedByThread, threadId, {
        providerThreadId,
        providerInstanceId,
        providerSessionId,
        nativeThreadRefId,
        compactionBoundary: effectiveBoundary.ordinal,
        ttlMs: observedTtlMs,
      });
    }
    return null;
  }

  // Only carry forward when this turn actually read from the prompt cache.
  if (!isCacheHitTurn(latestTurn.tokenUsage)) {
    return null;
  }

  let carriedTtlMs = extractObservedTtlMs(latestTurn.tokenUsage);
  if (carriedTtlMs === undefined) {
    for (let i = 1; i < turnsWithUsage.length; i += 1) {
      const candidateTurn = turnsWithUsage[i]!;
      const candidateNativeId =
        candidateTurn.nativeThreadRef?.nativeId ??
        input.providerThread.nativeThreadRef?.nativeId ??
        null;
      if (candidateNativeId !== nativeThreadRefId) continue;
      if (effectiveBoundary.ordinal > 0 || effectiveBoundary.completedAtMs !== null) {
        const candidateUpdatedMs = Date.parse(candidateTurn.tokenUsage.updatedAt);
        if (
          effectiveBoundary.completedAtMs === null ||
          !Number.isFinite(candidateUpdatedMs) ||
          candidateUpdatedMs <= effectiveBoundary.completedAtMs
        ) {
          continue;
        }
      }
      const candidateTtlMs = extractObservedTtlMs(candidateTurn.tokenUsage);
      if (candidateTtlMs !== undefined) {
        carriedTtlMs = candidateTtlMs;
        break;
      }
    }
  }
  if (carriedTtlMs === undefined && existingValid) {
    carriedTtlMs = existing.ttlMs;
  }
  if (carriedTtlMs === undefined) {
    return null;
  }

  setBoundedMap(carriedByThread, threadId, {
    providerThreadId,
    providerInstanceId,
    providerSessionId,
    nativeThreadRefId,
    compactionBoundary: effectiveBoundary.ordinal,
    ttlMs: carriedTtlMs,
  });

  // The prompt cache lifetime begins at request start (`startedAt`), never at response completion
  // (`updatedAt`). Fail safe (`null`) when request-start time is unavailable so we never schedule
  // a cold compaction after actual expiry.
  const requestStartMs = toEpochMsOrNull(latestTurn.startedAt);
  const updatedAtMs = Date.parse(latestTurn.tokenUsage.updatedAt);
  if (requestStartMs === null || (Number.isFinite(updatedAtMs) && requestStartMs > updatedAtMs)) {
    return null;
  }

  const carriedEndMs = requestStartMs + carriedTtlMs;
  if (!Number.isFinite(carriedEndMs) || input.nowMs >= carriedEndMs) {
    return null;
  }
  return {
    runId: input.latestRun.id,
    startMs: carriedEndMs - input.leadMs,
    endMs: carriedEndMs,
  };
};
