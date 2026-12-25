import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  RsiFleetUsageReview,
  RsiTelemetryTriggerKind,
  RsiUsageReviewBotRow,
  RsiUsageReviewModelRow,
  RsiUsageReviewRoutineRow,
  RsiUsageReviewSuggestion,
  RsiUsageReviewTriggerRow,
} from "@t3tools/contracts/nuko/rsi";
import { nukoUnnamedBotLabel } from "@t3tools/shared/nuko/usageReview";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { catchUpRoutinePrompt } from "../catchUpRoutinePrompt.ts";
import { defaultPauseWhenAway } from "../routines/routineStore.ts";
import {
  type AmortizationCandidateInput,
  type EvaluatedAmortizationCandidate,
  rankRecipeAmortizationCandidates,
} from "./amortization.ts";
import {
  computeWeaknessPriority,
  ensureRsiTables,
  listEnabledRoutinePreCheckBindings,
  upsertWeakness,
} from "./store.ts";

const VALID_TRIGGER_KINDS: ReadonlySet<RsiTelemetryTriggerKind> = new Set([
  "user",
  "wake",
  "heartbeat",
  "routine",
  "dream",
  "compaction",
  "worker",
  "rsi_experiment",
  "rsi_verifier",
  "other",
]);

const normalizeTriggerKind = (raw: string | null | undefined): RsiTelemetryTriggerKind => {
  const value = (raw ?? "other") as RsiTelemetryTriggerKind;
  return VALID_TRIGGER_KINDS.has(value) ? value : "other";
};

const roundUsd4 = (value: number): number => Math.round(Math.max(0, value) * 10_000) / 10_000;

const roundShare4 = (part: number, total: number): number => {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0 || part <= 0) return 0;
  return Math.min(1, Math.round((part / total) * 10_000) / 10_000);
};

const computeOptionalCacheHitRate = (eligibleInput: number, cached: number): number | null => {
  if (!Number.isFinite(eligibleInput) || eligibleInput <= 0) return null;
  return Math.min(1, Math.max(0, Math.round((cached / eligibleInput) * 10_000) / 10_000));
};

const SHORT_TEXT_MAX = 320;
const MEDIUM_TEXT_MAX = 4_000;
const RSI_ID_MAX = 96;

const clipText = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;

const scheduleTypeFromJson = (
  raw: string | null | undefined,
): "interval" | "fixed_time" | "once" | "webhook" => {
  if (raw == null) return "interval";
  try {
    const parsed = JSON.parse(raw) as { type?: unknown };
    if (
      parsed.type === "interval" ||
      parsed.type === "fixed_time" ||
      parsed.type === "once" ||
      parsed.type === "webhook"
    ) {
      return parsed.type;
    }
  } catch {
    // Fall back to recurring interval when schedule JSON is unreadable.
  }
  return "interval";
};

function buildUsageReviewSuggestions(input: {
  readonly totalTurns: number;
  readonly totalUsdCost: number;
  readonly totalTokens: number;
  readonly byBot: ReadonlyArray<RsiUsageReviewBotRow>;
  readonly byTrigger: ReadonlyArray<RsiUsageReviewTriggerRow>;
  readonly byModel: ReadonlyArray<RsiUsageReviewModelRow>;
  readonly topRoutines: ReadonlyArray<RsiUsageReviewRoutineRow>;
  readonly recipeCandidates?: ReadonlyArray<EvaluatedAmortizationCandidate> | undefined;
}): ReadonlyArray<RsiUsageReviewSuggestion> {
  const suggestions: RsiUsageReviewSuggestion[] = [];
  if (input.totalTurns === 0 && input.totalTokens === 0) return suggestions;

  const pushSuggestion = (suggestion: RsiUsageReviewSuggestion) => {
    suggestions.push({
      id: suggestion.id.slice(0, RSI_ID_MAX),
      severity: suggestion.severity,
      title: clipText(suggestion.title, SHORT_TEXT_MAX),
      detail: clipText(suggestion.detail, MEDIUM_TEXT_MAX),
    });
  };

  const routineSpend = input.byBot.reduce((sum, row) => sum + row.routineUsdCost, 0);
  const routineShare = roundShare4(routineSpend, input.totalUsdCost);
  const topRoutine = input.topRoutines[0];
  if (
    (routineShare >= 0.35 && routineSpend >= 0.5) ||
    (input.topRoutines.length > 0 && topRoutine !== undefined && topRoutine.totalTokens >= 100_000)
  ) {
    const shortRoutineTitle = topRoutine !== undefined ? clipText(topRoutine.title, 80) : "";
    pushSuggestion({
      id: "high-routine-spend",
      severity: routineShare >= 0.5 ? "warning" : "info",
      title:
        topRoutine !== undefined
          ? `Routines drive ${Math.round(routineShare * 100)}% of spend (top: ${shortRoutineTitle})`
          : `Routines drive ${Math.round(routineShare * 100)}% of fleet spend`,
      detail:
        topRoutine !== undefined
          ? `"${shortRoutineTitle}" on ${clipText(topRoutine.botName, 80)} ran ${topRoutine.runs} ${topRoutine.runs === 1 ? "time" : "times"} ($${topRoutine.usdCost.toFixed(2)}). Keep "Pause while away" on, widen the schedule interval, or move repetitive checks into a deterministic recipe.`
          : 'Review high-frequency routines: keep "Pause while away" enabled for non-urgent checks, widen intervals, or convert repetitive read-and-diff jobs into deterministic recipes.',
    });
  }

  const alwaysOnRoutines = input.topRoutines.filter(
    (routine) => routine.enabled && !routine.pauseWhenAway && routine.runs >= 2,
  );
  if (alwaysOnRoutines.length > 0) {
    const names = alwaysOnRoutines
      .slice(0, 3)
      .map((row) => `"${clipText(row.title, 80)}"`)
      .join(", ");
    pushSuggestion({
      id: "routines-not-away-paused",
      severity: "info",
      title: `${alwaysOnRoutines.length} active routine${alwaysOnRoutines.length === 1 ? "" : "s"} stay running while you're away`,
      detail: `${names} will continue running when you step away. If any of them are non-urgent digests or polls, turn on "Pause while away" in the routine's settings.`,
    });
  }

  const wakeTrigger = input.byTrigger.find((row) => row.triggerKind === "wake");
  if (wakeTrigger !== undefined && wakeTrigger.turns >= 5 && wakeTrigger.shareOfSpend >= 0.25) {
    pushSuggestion({
      id: "high-wake-spend",
      severity: wakeTrigger.shareOfSpend >= 0.4 ? "warning" : "info",
      title: `Bot-to-Bot wakes and group chats account for ${Math.round(wakeTrigger.shareOfSpend * 100)}% of spend`,
      detail: `${wakeTrigger.turns} wake turns used $${wakeTrigger.usdCost.toFixed(2)}. Group chats wake multiple Bots per post; keep group membership small and address a specific @Bot when replying.`,
    });
  }

  const lowCacheBot = input.byBot.find(
    (bot) =>
      bot.turns >= 6 &&
      bot.inputTokens / Math.max(1, bot.turns) >= 10_000 &&
      bot.cacheHitRate !== null &&
      bot.cacheHitRate < 0.55,
  );
  if (lowCacheBot !== undefined && lowCacheBot.cacheHitRate !== null) {
    const shortBotName = clipText(lowCacheBot.botName, 80);
    pushSuggestion({
      id: `low-cache-${lowCacheBot.botThreadId}`,
      severity: "warning",
      title: `${shortBotName} has a ${Math.round(lowCacheBot.cacheHitRate * 100)}% prompt-cache hit rate`,
      detail: `${shortBotName} averaged ${Math.round(lowCacheBot.inputTokens / Math.max(1, lowCacheBot.turns)).toLocaleString()} input tokens across ${lowCacheBot.turns} turns with low cache reuse. Check for frequent session restarts or volatile prompt prefixes.`,
    });
  }

  const compactingBot = input.byBot.find((bot) => bot.compactionCount >= 3);
  if (compactingBot !== undefined) {
    const shortBotName = clipText(compactingBot.botName, 80);
    pushSuggestion({
      id: `compactions-${compactingBot.botThreadId}`,
      severity: "info",
      title: `${shortBotName} compacted context ${compactingBot.compactionCount} times`,
      detail: `Frequent compactions re-read large histories. Delegate bulky tasks to fresh worker threads and settle finished work promptly.`,
    });
  }

  const topModel = input.byModel[0];
  if (topModel !== undefined && topModel.shareOfSpend >= 0.65 && topModel.usdCost >= 1) {
    const shortModel = clipText(topModel.model, 80);
    pushSuggestion({
      id: "top-model-concentration",
      severity: "info",
      title: `${shortModel} accounts for ${Math.round(topModel.shareOfSpend * 100)}% of fleet spend ($${topModel.usdCost.toFixed(2)})`,
      detail: `Consider assigning a lighter model to straightforward recurring routines while keeping ${shortModel} for interactive Bot work.`,
    });
  }

  const recipeCandidates = input.recipeCandidates ?? [];
  const topCandidate = recipeCandidates[0];
  if (topCandidate !== undefined) {
    const shortTopTitle = clipText(topCandidate.title, 70);
    const rankedLines = recipeCandidates.slice(0, 3).map((candidate, index) => {
      const label = clipText(candidate.title, 64);
      const skipPct = Math.round(candidate.skipRate * 100);
      const netTokens = candidate.expectedNetTokensHorizon.toLocaleString();
      return `${index + 1}. "${label}" on ${clipText(candidate.botName, 48)} (N*=${candidate.breakEvenRuns} runs, p_skip=${skipPct}%, est. 14d net $${candidate.expectedNetUsdHorizon.toFixed(2)} / ${netTokens} tokens)`;
    });
    pushSuggestion({
      id: "recipe-breakeven-candidates",
      severity: topCandidate.expectedNetUsdHorizon >= 2 ? "warning" : "info",
      title:
        recipeCandidates.length === 1
          ? `Compile "${shortTopTitle}" into a pre-check recipe (N*=${topCandidate.breakEvenRuns}, ~$${topCandidate.expectedNetUsdHorizon.toFixed(2)}/14d)`
          : `${recipeCandidates.length} routines amortize as pre-check recipes (top: ${shortTopTitle}, N*=${topCandidate.breakEvenRuns})`,
      detail: `Ranked by 14-day net return after build cost (require K>=5 exact shadow matches before adoption): ${rankedLines.join("; ")}.`,
    });
  }

  return suggestions;
}

/**
 * Computes a fleet-wide spend audit directly from the existing `nuko_rsi_telemetry` table
 * (joined with routine metadata when available), requiring no new telemetry store.
 */
export const readFleetUsageReview = Effect.fn("NukoRsi.readFleetUsageReview")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly windowHours?: number | undefined;
    readonly botNames: ReadonlyMap<ThreadId, string>;
  },
) {
  yield* ensureRsiTables(sql);
  const windowHours = input.windowHours ?? 168;
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const nowIso = DateTime.formatIso(now);
  const windowSince = DateTime.formatIso(DateTime.makeUnsafe(nowMs - windowHours * 3_600_000));
  const daySince = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 24 * 3_600_000));

  const existingTables = new Set(
    (yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name IN (
            'nuko_routine_runs',
            'nuko_routines',
            'nuko_morning_brief',
            'nuko_voice_check',
            'scheduled_tasks',
            'orchestration_v2_projection_messages',
            'orchestration_v2_projection_threads'
          )
      `).map((row) => row.name),
  );
  const hasRoutineRuns = existingTables.has("nuko_routine_runs");
  const hasRoutines = existingTables.has("nuko_routines");
  const hasMorningBrief = existingTables.has("nuko_morning_brief");
  const hasVoiceCheck = existingTables.has("nuko_voice_check");
  const hasScheduledTasks = existingTables.has("scheduled_tasks");
  const hasProjectionMessages = existingTables.has("orchestration_v2_projection_messages");
  const hasProjectionThreads = existingTables.has("orchestration_v2_projection_threads");

  const resolvedTaskIdExpr = [
    "NULLIF(t.routine_task_id, '')",
    ...(hasProjectionMessages
      ? [
          `(SELECT json_extract(m.payload_json, '$.scheduledTaskId') FROM orchestration_v2_projection_messages AS m WHERE t.run_id IS NOT NULL AND m.run_id = t.run_id AND m.role = 'user' AND json_extract(m.payload_json, '$.scheduledTaskId') IS NOT NULL LIMIT 1)`,
        ]
      : []),
    ...(hasRoutineRuns
      ? [
          `(SELECT CASE WHEN COUNT(DISTINCT rr.task_id) = 1 THEN MIN(rr.task_id) ELSE NULL END FROM nuko_routine_runs AS rr WHERE rr.thread_id = t.thread_id)`,
        ]
      : []),
    ...(hasProjectionMessages
      ? [
          `(SELECT CASE WHEN COUNT(DISTINCT json_extract(m.payload_json, '$.scheduledTaskId')) = 1 THEN MIN(json_extract(m.payload_json, '$.scheduledTaskId')) ELSE NULL END FROM orchestration_v2_projection_messages AS m WHERE m.thread_id = t.thread_id AND m.role = 'user' AND json_extract(m.payload_json, '$.scheduledTaskId') IS NOT NULL)`,
        ]
      : []),
  ].join(", ");

  const threadTitleExpr = hasProjectionThreads
    ? `(SELECT CASE WHEN t.thread_id <> t.bot_thread_id THEN NULLIF(pt.title, '') ELSE NULL END FROM orchestration_v2_projection_threads AS pt WHERE pt.thread_id = t.thread_id LIMIT 1)`
    : "NULL";

  const routineQuerySql = `
    WITH resolved AS (
      SELECT
        t.bot_thread_id,
        t.thread_id,
        t.run_id,
        t.category,
        t.trigger_kind,
        t.model,
        t.input_tokens,
        t.output_tokens,
        t.usd_cost,
        t.usd_pricing_available,
        NULLIF(t.routine_title, '') AS routine_title,
        ${threadTitleExpr} AS thread_title,
        COALESCE(${resolvedTaskIdExpr}) AS resolved_task_id
      FROM nuko_rsi_telemetry AS t
      WHERE t.created_at >= ?
        AND t.id NOT LIKE 'rec-%'
        AND t.id NOT LIKE 'stall-%'
        AND (
          t.category IN ('routine', 'dream')
          OR t.trigger_kind IN ('routine', 'heartbeat', 'dream')
        )
    )
    SELECT
      COALESCE(
        res.resolved_task_id,
        'unattributed:' || res.bot_thread_id || ':' || COALESCE(NULLIF(res.trigger_kind, ''), res.category)
      ) AS task_id,
      COALESCE(
        ${hasScheduledTasks ? "MAX(st.title)," : ""}
        MAX(res.routine_title),
        MAX(res.thread_title),
        CASE
          WHEN MAX(res.trigger_kind) = 'heartbeat' THEN 'Heartbeat (deleted)'
          WHEN MAX(res.category) = 'dream' OR MAX(res.trigger_kind) = 'dream' THEN 'Nightly dream (deleted)'
          ELSE 'Deleted routine'
        END
      ) AS title,
      ${hasScheduledTasks ? "MAX(st.prompt)" : "NULL"} AS prompt,
      ${hasScheduledTasks ? "MAX(st.schedule_json)" : "NULL"} AS schedule_json,
      ${hasScheduledTasks ? "COALESCE(MAX(st.enabled), 0)" : "0"} AS enabled,
      ${hasRoutines ? "COALESCE(MAX(r.bot_thread_id), MAX(res.bot_thread_id))" : "MAX(res.bot_thread_id)"} AS bot_thread_id,
      ${hasRoutines ? "MAX(r.kind)" : "NULL"} AS kind,
      ${hasRoutines ? "MAX(r.pause_when_away)" : "NULL"} AS pause_when_away,
      ${hasRoutines ? "COALESCE(MAX(r.paused_while_away), 0)" : "0"} AS paused_while_away,
      ${hasScheduledTasks ? "CASE WHEN MAX(st.task_id) IS NOT NULL THEN 1 ELSE 0 END" : "0"} AS task_exists,
      COUNT(DISTINCT COALESCE(NULLIF(res.run_id, ''), res.thread_id)) AS runs,
      COALESCE(SUM(res.input_tokens + res.output_tokens), 0) AS total_tokens,
      COALESCE(SUM(res.usd_cost), 0) AS usd_cost,
      COALESCE(SUM(CASE WHEN res.usd_pricing_available = 1 THEN 1 ELSE 0 END), 0) AS priced_rows,
      COALESCE(SUM(CASE WHEN res.usd_pricing_available = 0 THEN 1 ELSE 0 END), 0) AS unpriced_rows,
      COALESCE(SUM(CASE
        WHEN res.usd_pricing_available IS NULL
          AND res.usd_cost <= 0
          AND (res.input_tokens + res.output_tokens) > 0
          AND (
            res.model IS NULL
            OR TRIM(res.model) = ''
            OR LOWER(TRIM(res.model)) LIKE 'local%'
            OR LOWER(TRIM(res.model)) LIKE 'ollama%'
            OR LOWER(TRIM(res.model)) LIKE '%unknown%'
          )
        THEN 1
        ELSE 0
      END), 0) AS legacy_unpriced_rows
    FROM resolved AS res
    ${hasRoutines ? "LEFT JOIN nuko_routines AS r ON r.task_id = res.resolved_task_id" : ""}
    ${hasScheduledTasks ? "LEFT JOIN scheduled_tasks AS st ON st.task_id = res.resolved_task_id" : ""}
    GROUP BY COALESCE(
      res.resolved_task_id,
      'unattributed:' || res.bot_thread_id || ':' || COALESCE(NULLIF(res.trigger_kind, ''), res.category)
    )
    ORDER BY usd_cost DESC, total_tokens DESC
  `;

  const [
    botRows,
    dayRow,
    triggerRows,
    modelRows,
    allRoutineRows,
    boundRows,
    routineNothingRows,
    briefRows,
    voiceRows,
  ] = yield* Effect.all([
    sql<{
      readonly bot_thread_id: string;
      readonly turns: number;
      readonly input_tokens: number;
      readonly cache_eligible_input_tokens: number;
      readonly output_tokens: number;
      readonly cached_tokens: number;
      readonly usd_cost: number;
      readonly cache_savings_usd: number;
      readonly routine_usd_cost: number;
      readonly chat_usd_cost: number;
      readonly worker_usd_cost: number;
      readonly compactions: number;
    }>`
      SELECT
        bot_thread_id,
        COUNT(*) AS turns,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(CASE
          WHEN cache_eligible_input_tokens IS NOT NULL THEN cache_eligible_input_tokens
          WHEN cached_tokens > 0 OR cache_creation_tokens > 0 THEN input_tokens
          ELSE 0
        END), 0) AS cache_eligible_input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
        COALESCE(SUM(usd_cost), 0) AS usd_cost,
        COALESCE(SUM(cache_savings_usd), 0) AS cache_savings_usd,
        COALESCE(SUM(CASE WHEN category IN ('routine', 'dream') THEN usd_cost ELSE 0 END), 0) AS routine_usd_cost,
        COALESCE(SUM(CASE WHEN category = 'chat' THEN usd_cost ELSE 0 END), 0) AS chat_usd_cost,
        COALESCE(SUM(CASE WHEN category = 'worker' THEN usd_cost ELSE 0 END), 0) AS worker_usd_cost,
        COALESCE(SUM(compaction_occurred), 0) AS compactions
      FROM nuko_rsi_telemetry
      WHERE created_at >= ${windowSince}
        AND id NOT LIKE 'rec-%'
        AND id NOT LIKE 'stall-%'
      GROUP BY +bot_thread_id
      ORDER BY usd_cost DESC, (input_tokens + output_tokens) DESC, bot_thread_id ASC
    `,
    sql<{
      readonly tokens: number;
      readonly usd: number;
    }>`
      SELECT
        COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
        COALESCE(SUM(usd_cost), 0) AS usd
      FROM nuko_rsi_telemetry
      WHERE created_at >= ${daySince}
        AND id NOT LIKE 'rec-%'
        AND id NOT LIKE 'stall-%'
    `,
    sql<{
      readonly trigger_kind: string;
      readonly turns: number;
      readonly total_tokens: number;
      readonly usd_cost: number;
    }>`
      SELECT
        COALESCE(NULLIF(trigger_kind, ''), 'other') AS trigger_kind,
        COUNT(*) AS turns,
        COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
        COALESCE(SUM(usd_cost), 0) AS usd_cost
      FROM nuko_rsi_telemetry
      WHERE created_at >= ${windowSince}
        AND id NOT LIKE 'rec-%'
        AND id NOT LIKE 'stall-%'
      GROUP BY COALESCE(NULLIF(trigger_kind, ''), 'other')
      ORDER BY usd_cost DESC, turns DESC
    `,
    sql<{
      readonly model: string;
      readonly turns: number;
      readonly total_tokens: number;
      readonly cache_eligible_input_tokens: number;
      readonly cached_tokens: number;
      readonly usd_cost: number;
    }>`
      SELECT
        COALESCE(NULLIF(TRIM(model), ''), 'unknown') AS model,
        COUNT(*) AS turns,
        COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
        COALESCE(SUM(CASE
          WHEN cache_eligible_input_tokens IS NOT NULL THEN cache_eligible_input_tokens
          WHEN cached_tokens > 0 OR cache_creation_tokens > 0 THEN input_tokens
          ELSE 0
        END), 0) AS cache_eligible_input_tokens,
        COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
        COALESCE(SUM(usd_cost), 0) AS usd_cost
      FROM nuko_rsi_telemetry
      WHERE created_at >= ${windowSince}
        AND id NOT LIKE 'rec-%'
        AND id NOT LIKE 'stall-%'
      GROUP BY COALESCE(NULLIF(TRIM(model), ''), 'unknown')
      ORDER BY usd_cost DESC, turns DESC
      LIMIT 12
    `,
    sql.unsafe<{
      readonly task_id: string;
      readonly title: string;
      readonly prompt: string | null;
      readonly schedule_json: string | null;
      readonly enabled: number;
      readonly bot_thread_id: string;
      readonly kind: string | null;
      readonly pause_when_away: number | null;
      readonly paused_while_away: number;
      readonly task_exists: number;
      readonly runs: number;
      readonly total_tokens: number;
      readonly usd_cost: number;
      readonly priced_rows: number;
      readonly unpriced_rows: number;
      readonly legacy_unpriced_rows: number;
    }>(routineQuerySql, [windowSince]),
    listEnabledRoutinePreCheckBindings(sql),
    hasRoutineRuns
      ? sql<{
          readonly task_id: string;
          readonly settled_runs: number;
          readonly nothing_runs: number;
        }>`
          SELECT
            task_id,
            COUNT(*) AS settled_runs,
            COALESCE(SUM(CASE WHEN result_kind = 'nothing' THEN 1 ELSE 0 END), 0) AS nothing_runs
          FROM nuko_routine_runs
          WHERE state = 'settled'
            AND started_at >= ${windowSince}
          GROUP BY task_id
        `
      : Effect.succeed(
          [] as ReadonlyArray<{
            readonly task_id: string;
            readonly settled_runs: number;
            readonly nothing_runs: number;
          }>,
        ),
    hasMorningBrief
      ? sql<{ readonly task_id: string }>`SELECT task_id FROM nuko_morning_brief`
      : Effect.succeed([] as ReadonlyArray<{ readonly task_id: string }>),
    hasVoiceCheck
      ? sql<{ readonly task_id: string }>`SELECT task_id FROM nuko_voice_check`
      : Effect.succeed([] as ReadonlyArray<{ readonly task_id: string }>),
  ]);

  const routineRows = allRoutineRows.slice(0, 15);
  const briefTaskIds = new Set(briefRows.map((row) => row.task_id));
  const voiceTaskIds = new Set(voiceRows.map((row) => row.task_id));

  let totalTurns = 0;
  let totalTokens = 0;
  let totalUsdCost = 0;
  let totalCacheEligibleInput = 0;
  let totalCachedTokens = 0;
  let cacheSavingsUsd = 0;
  for (const row of botRows) {
    totalTurns += row.turns;
    totalTokens += row.input_tokens + row.output_tokens;
    totalUsdCost += row.usd_cost;
    totalCacheEligibleInput += row.cache_eligible_input_tokens;
    totalCachedTokens += row.cached_tokens;
    cacheSavingsUsd += row.cache_savings_usd;
  }

  // nuko: an archived Bot is not among the live Bots' names; its thread keeps its title.
  const unnamedBotIds = [
    ...new Set([...botRows, ...allRoutineRows].map((row) => row.bot_thread_id)),
  ].filter((id) => !input.botNames.has(ThreadId.make(id)));
  const storedBotNames = new Map<string, string>();
  if (hasProjectionThreads && unnamedBotIds.length > 0) {
    const titleRows = yield* sql.unsafe<{ readonly thread_id: string; readonly title: string }>(
      `SELECT thread_id, title FROM orchestration_v2_projection_threads WHERE thread_id IN (${unnamedBotIds.map(() => "?").join(", ")})`,
      unnamedBotIds,
    );
    for (const row of titleRows) {
      const title = row.title.trim();
      if (title !== "") storedBotNames.set(row.thread_id, title);
    }
  }
  const labelForBot = (botThreadId: ThreadId): string =>
    clipText(
      input.botNames.get(botThreadId) ??
        storedBotNames.get(botThreadId) ??
        nukoUnnamedBotLabel(botThreadId),
      SHORT_TEXT_MAX,
    );

  const byBot: RsiUsageReviewBotRow[] = botRows.map((row) => {
    const botThreadId = ThreadId.make(row.bot_thread_id);
    const tokens = row.input_tokens + row.output_tokens;
    return {
      botThreadId,
      botName: labelForBot(botThreadId),
      turns: row.turns,
      totalTokens: tokens,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cachedTokens: row.cached_tokens,
      cacheHitRate: computeOptionalCacheHitRate(row.cache_eligible_input_tokens, row.cached_tokens),
      usdCost: roundUsd4(row.usd_cost),
      shareOfSpend:
        totalUsdCost > 0
          ? roundShare4(row.usd_cost, totalUsdCost)
          : roundShare4(tokens, totalTokens),
      routineUsdCost: roundUsd4(row.routine_usd_cost),
      chatUsdCost: roundUsd4(row.chat_usd_cost),
      workerUsdCost: roundUsd4(row.worker_usd_cost),
      compactionCount: row.compactions,
    };
  });

  const byTrigger: RsiUsageReviewTriggerRow[] = triggerRows.map((row) => ({
    triggerKind: normalizeTriggerKind(row.trigger_kind),
    turns: row.turns,
    totalTokens: row.total_tokens,
    usdCost: roundUsd4(row.usd_cost),
    shareOfSpend:
      totalUsdCost > 0
        ? roundShare4(row.usd_cost, totalUsdCost)
        : roundShare4(row.total_tokens, totalTokens),
  }));

  const byModel: RsiUsageReviewModelRow[] = modelRows.map((row) => ({
    model: clipText(row.model, SHORT_TEXT_MAX),
    turns: row.turns,
    totalTokens: row.total_tokens,
    usdCost: roundUsd4(row.usd_cost),
    shareOfSpend:
      totalUsdCost > 0
        ? roundShare4(row.usd_cost, totalUsdCost)
        : roundShare4(row.total_tokens, totalTokens),
    cacheHitRate: computeOptionalCacheHitRate(row.cache_eligible_input_tokens, row.cached_tokens),
  }));

  const topRoutines: RsiUsageReviewRoutineRow[] = routineRows.map((row) => {
    const botThreadId = ThreadId.make(row.bot_thread_id);
    const kind = row.kind === "heartbeat" || row.kind === "dream" ? row.kind : null;
    const pauseWhenAway =
      row.task_exists !== 1
        ? false
        : row.pause_when_away === null
          ? defaultPauseWhenAway({
              kind,
              scheduleType: scheduleTypeFromJson(row.schedule_json),
              isCatchUp: row.prompt === catchUpRoutinePrompt,
            })
          : row.pause_when_away === 1;
    return {
      taskId: clipText(row.task_id, SHORT_TEXT_MAX),
      title: clipText(row.title, SHORT_TEXT_MAX),
      botThreadId,
      botName: labelForBot(botThreadId),
      runs: row.runs,
      totalTokens: row.total_tokens,
      usdCost: roundUsd4(row.usd_cost),
      enabled: row.task_exists === 1 && row.enabled === 1,
      pauseWhenAway,
      pausedWhileAway: row.task_exists === 1 && row.paused_while_away === 1,
    };
  });

  const boundTaskIds = new Set(boundRows.map((row) => row.taskId));
  const empiricalSkipRateByTask = new Map<string, number>();
  for (const row of routineNothingRows) {
    if (row.settled_runs >= 3) {
      empiricalSkipRateByTask.set(
        row.task_id,
        Math.min(0.95, Math.max(0, row.nothing_runs / row.settled_runs)),
      );
    }
  }
  const observationWindowDays = Math.max(1 / 24, windowHours / 24);
  const amortizationInputs: AmortizationCandidateInput[] = allRoutineRows
    .filter((row) => {
      if (row.task_exists !== 1) return false;
      if (row.kind !== null) return false;
      if (briefTaskIds.has(row.task_id) || voiceTaskIds.has(row.task_id)) return false;
      if (row.prompt === catchUpRoutinePrompt) return false;
      if (scheduleTypeFromJson(row.schedule_json) === "webhook") return false;
      return true;
    })
    .map((row) => {
      const botThreadId = ThreadId.make(row.bot_thread_id);
      const runs = Math.max(1, row.runs);
      const empiricalSkip = empiricalSkipRateByTask.get(row.task_id);
      const usdUnavailable =
        row.usd_cost <= 0 &&
        row.total_tokens > 0 &&
        row.priced_rows === 0 &&
        (row.unpriced_rows > 0 || row.legacy_unpriced_rows > 0);
      return {
        taskId: row.task_id,
        title: row.title,
        botThreadId,
        botName: labelForBot(botThreadId),
        observedRuns: row.runs,
        observationWindowDays,
        avgTokensPerRun: Math.round(row.total_tokens / runs),
        avgUsdPerRun: usdUnavailable ? null : row.usd_cost / runs,
        usdPricingAvailable: !usdUnavailable,
        ...(empiricalSkip === undefined ? {} : { estimatedSkipRate: empiricalSkip }),
        scheduleType: scheduleTypeFromJson(row.schedule_json),
        enabled: row.enabled === 1,
        alreadyHasPreCheck: boundTaskIds.has(row.task_id),
      };
    });
  const rankedRecipeCandidates = rankRecipeAmortizationCandidates(amortizationInputs);

  const roundedTotalUsd = roundUsd4(totalUsdCost);
  const suggestions = buildUsageReviewSuggestions({
    totalTurns,
    totalUsdCost: roundedTotalUsd,
    totalTokens,
    byBot,
    byTrigger,
    byModel,
    topRoutines,
    recipeCandidates: rankedRecipeCandidates.qualified,
  });

  return {
    generatedAt: nowIso,
    windowHours,
    totalTurns,
    totalTokens,
    totalUsdCost: roundedTotalUsd,
    todayTokens: dayRow[0]?.tokens ?? 0,
    todayUsdCost: roundUsd4(dayRow[0]?.usd ?? 0),
    cacheHitRate: computeOptionalCacheHitRate(totalCacheEligibleInput, totalCachedTokens),
    cacheSavingsUsd: roundUsd4(cacheSavingsUsd),
    byBot,
    byTrigger,
    byModel,
    topRoutines,
    suggestions,
  } satisfies RsiFleetUsageReview;
});

export interface UsageReviewWeaknessIngestionResult {
  readonly ingested: number;
  readonly topPriorityScore: number;
  readonly weaknesses: ReadonlyArray<{
    readonly botThreadId: ThreadId;
    readonly title: string;
    readonly estimatedWeeklyUsdDrain: number;
    readonly priorityScore: number;
  }>;
}

/**
 * Converts high-impact fleet spend-drain findings from `readFleetUsageReview` into ROI-prioritized
 * RSI weaknesses (`nuko_rsi_weaknesses`) so autonomous improvement focuses on the biggest token
 * and dollar drains first.
 */
export const ingestUsageReviewWeaknesses = Effect.fn("NukoRsi.ingestUsageReviewWeaknesses")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly review: RsiFleetUsageReview;
      readonly nowIso?: string | undefined;
      readonly minWeeklyUsdDrain?: number | undefined;
    },
  ) {
    yield* ensureRsiTables(sql);
    const nowIso = input.nowIso ?? input.review.generatedAt;
    const minDrain = input.minWeeklyUsdDrain ?? 0.5;
    const windowDays = Math.max(1, input.review.windowHours / 24);
    const scaleToWeekly = 7 / windowDays;

    const candidates: Array<{
      readonly botThreadId: ThreadId;
      readonly domain: "memory" | "behavior" | "dreaming";
      readonly fingerprint: string;
      readonly title: string;
      readonly evidence: string;
      readonly severity: number;
      readonly estimatedWeeklyUsdDrain: number;
      readonly priorityScore: number;
    }> = [];

    // 1. Low prompt-cache hit rate bots (volatile prefixes / frequent restarts).
    for (const bot of input.review.byBot) {
      if (
        bot.turns >= 6 &&
        bot.cacheHitRate !== null &&
        bot.cacheHitRate < 0.55 &&
        bot.usdCost * scaleToWeekly >= minDrain
      ) {
        const weeklyDrain = roundUsd4(bot.usdCost * scaleToWeekly * (0.75 - bot.cacheHitRate));
        const severity = bot.cacheHitRate < 0.35 ? 4 : 3;
        const priorityScore = computeWeaknessPriority({
          domain: "memory",
          severity,
          frequency: Math.min(20, Math.round(bot.turns / 5)),
          failureCount: 0,
          estimatedWeeklyUsdDrain: weeklyDrain,
        });
        candidates.push({
          botThreadId: bot.botThreadId,
          domain: "memory",
          fingerprint: `usage-low-cache:${bot.botThreadId}`,
          title: `Low prompt-cache hit rate (${Math.round(bot.cacheHitRate * 100)}%) draining ~$${weeklyDrain.toFixed(2)}/wk`,
          evidence: `Usage review (${input.review.windowHours}h): ${bot.turns} turns, ${bot.inputTokens} input tokens, cacheHitRate=${bot.cacheHitRate.toFixed(2)}, usd=$${bot.usdCost.toFixed(2)}.`,
          severity,
          estimatedWeeklyUsdDrain: weeklyDrain,
          priorityScore,
        });
      }
    }

    // 2. High-spend recurring routines eligible for recipe compilation or interval tuning.
    for (const routine of input.review.topRoutines.slice(0, 5)) {
      const weeklyDrain = roundUsd4(routine.usdCost * scaleToWeekly);
      if (weeklyDrain < minDrain || routine.runs < 3) continue;
      const severity = weeklyDrain >= 5 ? 4 : 3;
      const priorityScore = computeWeaknessPriority({
        domain: "behavior",
        severity,
        frequency: Math.min(30, routine.runs),
        failureCount: 0,
        estimatedWeeklyUsdDrain: weeklyDrain,
      });
      candidates.push({
        botThreadId: routine.botThreadId,
        domain: "behavior",
        fingerprint: `usage-routine-spend:${routine.taskId}`,
        title: `Routine "${clipText(routine.title, 70)}" spends ~$${weeklyDrain.toFixed(2)}/wk across ${routine.runs} runs`,
        evidence: `Usage review (${input.review.windowHours}h): task=${routine.taskId}, runs=${routine.runs}, tokens=${routine.totalTokens}, usd=$${routine.usdCost.toFixed(2)}.`,
        severity,
        estimatedWeeklyUsdDrain: weeklyDrain,
        priorityScore,
      });
    }

    const sorted = candidates.toSorted((a, b) => b.priorityScore - a.priorityScore).slice(0, 10);
    for (const item of sorted) {
      yield* upsertWeakness(sql, {
        id: `uwk_${item.fingerprint.replace(/[^a-z0-9_-]/giu, "_").slice(0, 80)}`,
        botThreadId: item.botThreadId,
        domain: item.domain,
        source: "telemetry",
        title: item.title,
        evidence: item.evidence,
        fingerprint: item.fingerprint,
        severity: item.severity,
        nowIso,
      });
    }

    return {
      ingested: sorted.length,
      topPriorityScore: sorted[0]?.priorityScore ?? 0,
      weaknesses: sorted.map((w) => ({
        botThreadId: w.botThreadId,
        title: w.title,
        estimatedWeeklyUsdDrain: w.estimatedWeeklyUsdDrain,
        priorityScore: w.priorityScore,
      })),
    };
  },
);
