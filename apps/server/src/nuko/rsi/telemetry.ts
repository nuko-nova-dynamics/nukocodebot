import {
  nukoIsBot,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
  type RsiTelemetryCategory,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { lookupRate, priceUsage, type RateTable } from "../../usage/usagePricing.ts";
import { ensureRsiTables, recordTelemetryRow, upsertWeakness } from "./store.ts";

export type ModelRateTable = RateTable;

export interface FallbackTokenRate {
  readonly inputPerToken: number;
  readonly outputPerToken: number;
  readonly cacheReadPerToken: number;
  readonly cacheCreationPerToken: number;
}

/**
 * Grounded USD-per-token fallback pricing used before an external LiteLLM rate table is loaded
 * or when a model identifier is not yet present in the fetched table.
 */
export const FALLBACK_MODEL_RATES: Readonly<Record<string, FallbackTokenRate>> = {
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
  "gemini-4": {
    inputPerToken: 2 / 1_000_000,
    outputPerToken: 12 / 1_000_000,
    cacheReadPerToken: 0.5 / 1_000_000,
    cacheCreationPerToken: 2 / 1_000_000,
  },
};

const DEFAULT_FALLBACK_RATE: FallbackTokenRate = {
  inputPerToken: 2 / 1_000_000,
  outputPerToken: 8 / 1_000_000,
  cacheReadPerToken: 0.2 / 1_000_000,
  cacheCreationPerToken: 2.5 / 1_000_000,
};

const FALLBACK_RATE_KEYS = Object.keys(FALLBACK_MODEL_RATES);

const safeTokenCount = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

const roundUsd6 = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
};

const resolveFallbackRate = (model: string | null | undefined): FallbackTokenRate => {
  const normalized = (model ?? "").trim().toLowerCase();
  if (normalized === "") return DEFAULT_FALLBACK_RATE;
  const slash = normalized.lastIndexOf("/");
  const bare = slash === -1 ? normalized : normalized.slice(slash + 1);
  for (const key of FALLBACK_RATE_KEYS) {
    if (bare.includes(key) || normalized.includes(key)) {
      const rate = FALLBACK_MODEL_RATES[key];
      if (rate !== undefined) return rate;
    }
  }
  return DEFAULT_FALLBACK_RATE;
};

export interface EstimateTurnUsdCostInput {
  readonly model?: string | null | undefined;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens?: number | undefined;
  readonly cacheCreationTokens?: number | undefined;
  readonly rateTable?: ModelRateTable | undefined;
}

export function estimateTurnUsdCost(input: EstimateTurnUsdCostInput): number {
  const inputTokens = safeTokenCount(input.inputTokens);
  const outputTokens = safeTokenCount(input.outputTokens);
  const cachedTokens = safeTokenCount(input.cachedTokens);
  const cacheCreationTokens = safeTokenCount(input.cacheCreationTokens);

  if (inputTokens === 0 && outputTokens === 0 && cachedTokens === 0 && cacheCreationTokens === 0) {
    return 0;
  }

  // Provider turn usage counts `inputTokens` inclusive of cached reads/writes; avoid double billing.
  const uncachedInputTokens = Math.max(0, inputTokens - cachedTokens - cacheCreationTokens);
  const model = (input.model ?? "").trim();

  if (
    input.rateTable !== undefined &&
    model !== "" &&
    lookupRate(input.rateTable, model) !== null
  ) {
    const priced = priceUsage(input.rateTable, {
      model,
      totals: {
        uncachedInputTokens,
        cachedInputTokens: cachedTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens: 0,
      },
      speed: "standard",
      reportedCostUsd: null,
    });
    return roundUsd6(priced.costUsd);
  }

  const fallback = resolveFallbackRate(model);
  const cost =
    uncachedInputTokens * fallback.inputPerToken +
    cachedTokens * fallback.cacheReadPerToken +
    cacheCreationTokens * fallback.cacheCreationPerToken +
    outputTokens * fallback.outputPerToken;
  return roundUsd6(cost);
}

const DREAM_TITLE_PATTERN = /\b(?:nightly\s+)?dream\b/iu;
const DREAM_TASK_PATTERN = /\bdream\b/iu;
const RSI_EXPERIMENT_TITLE_PATTERN =
  /^(?:\[rsi\]|rsi[\s:_-])|\brsi\s+(?:experiment|improvement|verifier)\b/iu;

export interface ClassifyTelemetryCategoryInput {
  readonly isBotThread: boolean;
  readonly title?: string | null | undefined;
  readonly scheduledTaskId?: string | null | undefined;
  readonly isSubagent?: boolean | undefined;
  readonly isRsiExperiment?: boolean | undefined;
}

export function classifyTelemetryCategory(
  input: ClassifyTelemetryCategoryInput,
): RsiTelemetryCategory {
  if (input.isRsiExperiment === true) return "experiment";
  const title = (input.title ?? "").trim();
  const scheduledTaskId = (input.scheduledTaskId ?? "").trim();
  if (DREAM_TITLE_PATTERN.test(title) || DREAM_TASK_PATTERN.test(scheduledTaskId)) {
    return "dream";
  }
  if (RSI_EXPERIMENT_TITLE_PATTERN.test(title)) {
    return "experiment";
  }
  if (scheduledTaskId !== "") {
    return "routine";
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

export interface RecordTurnTelemetryInput {
  readonly id: string;
  readonly botThreadId: ThreadId;
  readonly threadId: ThreadId;
  readonly runId?: string | null | undefined;
  readonly providerTurnId?: string | null | undefined;
  readonly category: RsiTelemetryCategory;
  readonly model?: string | null | undefined;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens?: number | undefined;
  readonly cacheCreationTokens?: number | undefined;
  readonly usdCost?: number | undefined;
  readonly rateTable?: ModelRateTable | undefined;
  readonly durationMs?: number | undefined;
  readonly toolErrors?: number | undefined;
  readonly compactionOccurred?: boolean | undefined;
  readonly stallOccurred?: boolean | undefined;
  readonly recallInjectedChars?: number | undefined;
  readonly recallStaleFiltered?: number | undefined;
  readonly recallDuplicatesFiltered?: number | undefined;
  readonly outcome?: string | undefined;
  readonly createdAt: string;
}

export interface RecordTurnTelemetryResult {
  readonly recorded: true;
  readonly usdCost: number;
  readonly weaknessesUpdated: number;
}

interface RecentTelemetryRow {
  readonly tool_errors: number;
}

export const recordTurnTelemetryAndDetectWeaknesses = Effect.fn(
  "NukoRsi.recordTurnTelemetryAndDetectWeaknesses",
)(function* (sql: SqlClient.SqlClient, input: RecordTurnTelemetryInput) {
  yield* ensureRsiTables(sql);

  const inputTokens = safeTokenCount(input.inputTokens);
  const outputTokens = safeTokenCount(input.outputTokens);
  const cachedTokens = safeTokenCount(input.cachedTokens);
  const cacheCreationTokens = safeTokenCount(input.cacheCreationTokens);
  const durationMs = safeTokenCount(input.durationMs);
  const toolErrors = safeTokenCount(input.toolErrors);
  const compactionOccurred = input.compactionOccurred === true;
  const stallOccurred = input.stallOccurred === true;
  const recallInjectedChars = safeTokenCount(input.recallInjectedChars);
  const recallStaleFiltered = safeTokenCount(input.recallStaleFiltered);
  const recallDuplicatesFiltered = safeTokenCount(input.recallDuplicatesFiltered);
  const outcome = input.outcome ?? "completed";

  const usdCost =
    input.usdCost === undefined
      ? estimateTurnUsdCost({
          model: input.model,
          inputTokens,
          outputTokens,
          cachedTokens,
          cacheCreationTokens,
          rateTable: input.rateTable,
        })
      : roundUsd6(input.usdCost);

  yield* recordTelemetryRow(sql, {
    id: input.id,
    botThreadId: input.botThreadId,
    threadId: input.threadId,
    runId: input.runId ?? null,
    providerTurnId: input.providerTurnId ?? null,
    category: input.category,
    model: input.model ?? null,
    inputTokens,
    outputTokens,
    cachedTokens,
    usdCost,
    durationMs,
    toolErrors,
    compactionOccurred,
    stallOccurred,
    recallInjectedChars,
    recallStaleFiltered,
    recallDuplicatesFiltered,
    outcome,
    createdAt: input.createdAt,
  });

  const recentRows = yield* sql<RecentTelemetryRow>`
    SELECT tool_errors
    FROM nuko_rsi_telemetry
    WHERE bot_thread_id = ${input.botThreadId}
    ORDER BY created_at DESC, rowid DESC
    LIMIT ${ROLLING_WINDOW_SIZE}
  `;

  const recentCount = recentRows.length;
  const recentToolErrors = recentRows.reduce((sum, row) => sum + row.tool_errors, 0);
  const rollingToolErrorRate = recentCount === 0 ? 0 : recentToolErrors / recentCount;

  let weaknessesUpdated = 0;

  if (
    toolErrors >= SINGLE_TURN_TOOL_ERROR_THRESHOLD ||
    (recentCount >= ROLLING_TOOL_ERROR_MIN_TURNS &&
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

  if (outcome === "failed" || outcome === "interrupted") {
    yield* upsertWeakness(sql, {
      id: yield* nextWeaknessId(),
      botThreadId: input.botThreadId,
      domain: "software",
      source: "telemetry",
      title: "Turn ended with failure or interruption",
      evidence: `Turn ${input.id} on thread ${input.threadId} ended with outcome "${outcome}" (model: ${input.model ?? "unknown"}).`,
      fingerprint: "telemetry:turn-failures",
      severity: 3,
      nowIso: input.createdAt,
    });
    weaknessesUpdated += 1;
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

  return {
    recorded: true,
    usdCost,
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

const resolveOwningBotThreadId = Effect.fn("NukoRsi.resolveOwningBotThreadId")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  thread: OrchestrationV2AppThread,
) {
  if (nukoIsBot(thread)) return thread.id;
  if (thread.groupedUnderThreadId != null) {
    const grouped = yield* projections
      .findThread(thread.groupedUnderThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (grouped !== null && nukoIsBot(grouped)) return grouped.id;
  }
  if (thread.lineage.parentThreadId !== null) {
    const parent = yield* projections
      .findThread(thread.lineage.parentThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (parent !== null && nukoIsBot(parent)) return parent.id;
  }
  return null;
});

const extractTurnTokenUsage = (turn: OrchestrationV2ProviderTurn) => {
  const primary = turn.turnTokenUsage;
  const fallback = turn.tokenUsage;
  const otherInput = primary?.otherUsage?.inputTokens ?? 0;
  const otherOutput = primary?.otherUsage?.outputTokens ?? 0;
  return {
    inputTokens: (primary?.inputTokens ?? fallback?.inputTokens ?? 0) + otherInput,
    outputTokens: (primary?.outputTokens ?? fallback?.outputTokens ?? 0) + otherOutput,
    cachedTokens: primary?.cachedInputTokens ?? fallback?.cachedInputTokens ?? 0,
    cacheCreationTokens: primary?.cacheCreationTokens ?? 0,
  };
};

export interface HandleOrchestrationDomainEventForRsiDeps {
  readonly sql: SqlClient.SqlClient;
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly onUpdated?: ((botThreadId: ThreadId) => Effect.Effect<void>) | undefined;
  readonly rateTable?: ModelRateTable | undefined;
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

      let toolErrors = 0;
      let compactionOccurred = false;
      let scheduledTaskId: string | null = null;

      for (const item of matchingItems) {
        if (isFailedToolItem(item)) toolErrors += 1;
        if (item.type === "compaction") compactionOccurred = true;
        if (item.type === "user_message" && item.scheduledTaskId !== undefined) {
          scheduledTaskId = item.scheduledTaskId;
        }
      }

      const usage = extractTurnTokenUsage(turn);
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
        isSubagent: thread.lineage.relationshipToParent === "subagent",
        isRsiExperiment,
      });
      const createdAt = DateTime.formatIso(turn.completedAt ?? event.occurredAt);

      yield* recordTurnTelemetryAndDetectWeaknesses(deps.sql, {
        id: `turn:${turn.id}`,
        botThreadId,
        threadId: event.threadId,
        runId: event.runId ?? null,
        providerTurnId: turn.id,
        category,
        model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: usage.cachedTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        rateTable: deps.rateTable,
        durationMs,
        toolErrors,
        compactionOccurred,
        outcome: turn.status,
        createdAt,
      });

      if (deps.onUpdated !== undefined) {
        yield* deps.onUpdated(botThreadId);
      }
    },
    (effect) => effect.pipe(Effect.ignoreCause),
  );
}
