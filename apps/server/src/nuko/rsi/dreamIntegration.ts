import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RsiDreamPolicy, RsiDreamReport, RsiImprovement } from "@t3tools/contracts/nuko/rsi";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  collectDreamProposalFingerprints,
  dreamProposalFingerprint,
  type DreamHypothesis,
  type DreamVerifiedProposals,
} from "../memory/dreamFactCheck.ts";
import { maskSecretsIn } from "../memory/secrets.ts";
import {
  computeEffectiveConfidence,
  encodeRsiJson,
  ensureRsiTables,
  insertImprovement,
  upsertWeakness,
  type KnowledgeRow,
} from "./store.ts";

const MAX_WORKER_SUMMARIES = 8;
const MAX_KNOWLEDGE_GAPS = 6;
const MAX_OPEN_WEAKNESSES = 5;
const MAX_PROMPT_SECTION_CHARS = 2_400;
const KNOWLEDGE_GAP_CONFIDENCE_THRESHOLD = 0.65;
const MEMORY_HYPOTHESIS_PATTERN =
  /\b(?:memory|recall|notes?|preferences\.md|preference|context|stale|compaction|archive|remember|forget|knowledge|fact|summary|summaries)\b/iu;

export interface DreamRsiContext {
  readonly workerSummaries: ReadonlyArray<string>;
  readonly knowledgeGaps: ReadonlyArray<string>;
  readonly openWeaknesses: ReadonlyArray<string>;
  readonly recentFingerprints: ReadonlySet<string>;
  readonly recentUsefulnessAvg: number | null;
  readonly promptSection: string | null;
  /** Compact <=400-char anti-loop cooldown block telling the dream model what not to re-propose. */
  readonly cooldownPromptSection: string | null;
}

export interface PersistDreamSettlementInput {
  readonly occurrenceId: string;
  readonly botThreadId: ThreadId;
  readonly status: RsiDreamReport["status"];
  readonly skipReason?: string | null;
  readonly exchangesReviewed: number;
  readonly workerThreadsReviewed: number;
  readonly proposals: DreamVerifiedProposals | null;
  readonly summary: string;
  readonly appliedCount?: number;
  readonly tokenCost?: number;
  readonly usdCost?: number;
  readonly surpriseTier?: "skip" | "micro" | "full" | null | undefined;
  readonly surpriseSignals?: Readonly<Record<string, unknown>> | null | undefined;
  readonly nowIso: string;
}

export interface DreamEffectivenessEvaluation {
  readonly runs: number;
  readonly completionRate: number;
  readonly avgSignalRatio: number;
  readonly avgRejectedPerRun: number;
  readonly avgAppliedRate: number;
  readonly totalUsdCost: number;
  readonly recommendation: {
    readonly policyPatch: Partial<RsiDreamPolicy>;
    readonly reason: string;
  } | null;
}

const cleanMasked = (text: string, maxChars: number): string => {
  const masked = maskSecretsIn(text).text.replace(/\s+/gu, " ").trim();
  return masked.length <= maxChars ? masked : `${masked.slice(0, Math.max(1, maxChars - 1))}…`;
};

const round3 = (value: number): number => Math.round(value * 1_000) / 1_000;
const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

const stableHashHex = (value: string): string => {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
};

const parseStringArrayJson = (raw: string | null): ReadonlyArray<string> => {
  if (raw === null || raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
};

const inferHypothesisDomain = (hypothesis: DreamHypothesis): "memory" | "behavior" => {
  const combined = `${hypothesis.text} ${hypothesis.basis} ${hypothesis.testPlan}`;
  return MEMORY_HYPOTHESIS_PATTERN.test(combined) ? "memory" : "behavior";
};

const formatRsiPromptSection = (input: {
  readonly workerSummaries: ReadonlyArray<string>;
  readonly knowledgeGaps: ReadonlyArray<string>;
  readonly openWeaknesses: ReadonlyArray<string>;
  readonly recentUsefulnessAvg: number | null;
}): string | null => {
  if (
    input.workerSummaries.length === 0 &&
    input.knowledgeGaps.length === 0 &&
    input.openWeaknesses.length === 0
  ) {
    return null;
  }
  const lines: Array<string> = ["[Cross-thread & RSI reflection context]"];
  if (input.workerSummaries.length > 0) {
    lines.push("Recent worker thread outcomes:");
    for (const summary of input.workerSummaries) {
      lines.push(`- ${summary}`);
    }
  }
  if (input.knowledgeGaps.length > 0) {
    lines.push("Knowledge gaps / stale or contradicted entries:");
    for (const gap of input.knowledgeGaps) {
      lines.push(`- ${gap}`);
    }
  }
  if (input.openWeaknesses.length > 0) {
    lines.push("Open weaknesses tracked by RSI:");
    for (const weakness of input.openWeaknesses) {
      lines.push(`- ${weakness}`);
    }
  }
  if (input.recentUsefulnessAvg !== null) {
    lines.push(
      `Recent dream signal-to-noise average: ${Math.round(input.recentUsefulnessAvg * 100)}%.`,
    );
  }
  const masked = maskSecretsIn(lines.join("\n")).text.trim();
  if (masked.length <= MAX_PROMPT_SECTION_CHARS) return masked;
  return `${masked.slice(0, MAX_PROMPT_SECTION_CHARS - 1)}…`;
};

interface WorkerSummaryRow {
  readonly thread_id: string;
  readonly title: string;
  readonly run_status: string;
  readonly completed_at: string | null;
  readonly error_message: string | null;
}

interface OpenWeaknessRow {
  readonly domain: string;
  readonly title: string;
  readonly severity: number;
  readonly frequency: number;
}

/**
 * Safely collects cross-thread worker outcomes, RSI knowledge gaps, open weaknesses,
 * anti-loop cooldown fingerprints, and recent dream usefulness for a Bot's dream cycle.
 * Every optional table query degrades cleanly when tables are not yet provisioned.
 */
export const readDreamRsiContext = Effect.fn("NukoRsi.readDreamRsiContext")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  policy: RsiDreamPolicy,
  sinceIso: string,
  excludeOccurrenceId?: string,
  allowedProjectIds?: ReadonlyArray<ProjectId>,
) {
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const cooldownSinceIso = DateTime.formatIso(
    DateTime.makeUnsafe(nowMs - Math.max(1, policy.repeatCooldownHours) * 3_600_000),
  );

  const workerRows = policy.includeWorkerSummaries
    ? yield* sql<WorkerSummaryRow>`
        SELECT
          t.thread_id,
          t.title,
          r.status AS run_status,
          r.completed_at,
          COALESCE(
            json_extract(r.payload_json, '$.errorMessage'),
            json_extract(r.payload_json, '$.failure.message'),
            json_extract(t.payload_json, '$.lastError')
          ) AS error_message
        FROM orchestration_v2_projection_threads AS t
        INNER JOIN orchestration_v2_projection_runs AS r
          ON r.thread_id = t.thread_id
        WHERE t.deleted_at IS NULL
          AND t.thread_id <> ${botThreadId}
          AND json_valid(t.payload_json)
          AND (
            json_extract(t.payload_json, '$.groupedUnderThreadId') = ${botThreadId}
            OR json_extract(t.payload_json, '$.lineage.parentThreadId') = ${botThreadId}
          )
          AND json_extract(t.payload_json, '$.botConfig') IS NULL
          AND COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
          AND r.status IN ('completed', 'failed', 'cancelled', 'interrupted')
          AND COALESCE(r.completed_at, r.requested_at) >= ${sinceIso}
          AND r.ordinal = (
            SELECT MAX(r2.ordinal)
            FROM orchestration_v2_projection_runs AS r2
            WHERE r2.thread_id = t.thread_id
          )
        ORDER BY COALESCE(r.completed_at, r.requested_at) DESC, t.thread_id DESC
        LIMIT ${MAX_WORKER_SUMMARIES}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<WorkerSummaryRow>))
    : [];

  const workerSummaries = workerRows
    .map((row) => {
      const title = cleanMasked(row.title, 100) || "Untitled worker";
      const err =
        row.error_message !== null && row.error_message.trim() !== ""
          ? cleanMasked(row.error_message, 120)
          : "";
      return err === ""
        ? `"${title}" (${row.run_status})`
        : `"${title}" (${row.run_status}: ${err})`;
    })
    .slice(0, MAX_WORKER_SUMMARIES);

  const projectIds = allowedProjectIds === undefined ? undefined : [...new Set(allowedProjectIds)];
  const knowledgeRows = !policy.includeKnowledgeGaps
    ? []
    : projectIds === undefined
      ? yield* sql<KnowledgeRow>`
          SELECT *
          FROM nuko_rsi_knowledge
          WHERE bot_thread_id = ${botThreadId}
            AND status IN ('contradicted', 'stale', 'active')
          ORDER BY
            CASE status WHEN 'contradicted' THEN 0 WHEN 'stale' THEN 1 ELSE 2 END,
            confidence ASC,
            updated_at DESC
          LIMIT 40
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<KnowledgeRow>))
      : projectIds.length > 0
        ? yield* sql<KnowledgeRow>`
            SELECT *
            FROM nuko_rsi_knowledge
            WHERE bot_thread_id = ${botThreadId}
              AND status IN ('contradicted', 'stale', 'active')
              AND (scope != 'project' OR ${sql.in("project_id", projectIds)})
            ORDER BY
              CASE status WHEN 'contradicted' THEN 0 WHEN 'stale' THEN 1 ELSE 2 END,
              confidence ASC,
              updated_at DESC
            LIMIT 40
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<KnowledgeRow>))
        : yield* sql<KnowledgeRow>`
            SELECT *
            FROM nuko_rsi_knowledge
            WHERE bot_thread_id = ${botThreadId}
              AND status IN ('contradicted', 'stale', 'active')
              AND scope != 'project'
            ORDER BY
              CASE status WHEN 'contradicted' THEN 0 WHEN 'stale' THEN 1 ELSE 2 END,
              confidence ASC,
              updated_at DESC
            LIMIT 40
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<KnowledgeRow>));

  const knowledgeGaps: Array<string> = [];
  for (const row of knowledgeRows) {
    if (knowledgeGaps.length >= MAX_KNOWLEDGE_GAPS) break;
    const status = row.status as "active" | "stale" | "contradicted" | "retracted";
    const effective = computeEffectiveConfidence({
      confidence: row.confidence,
      verifiedAt: row.verified_at,
      freshnessDays: row.freshness_days,
      expiresAt: row.expires_at,
      status,
      nowMs,
    });
    if (
      status !== "contradicted" &&
      status !== "stale" &&
      effective >= KNOWLEDGE_GAP_CONFIDENCE_THRESHOLD
    ) {
      continue;
    }
    const topic = cleanMasked(row.topic, 80);
    const claim = cleanMasked(row.claim, 140);
    const tag = status === "active" ? `low-conf ${effective.toFixed(2)}` : status;
    knowledgeGaps.push(`[${tag}] ${topic}: ${claim}`);
  }

  const weaknessRows = yield* sql<OpenWeaknessRow>`
    SELECT domain, title, severity, frequency
    FROM nuko_rsi_weaknesses
    WHERE bot_thread_id = ${botThreadId} AND status = 'open'
    ORDER BY priority_score DESC, severity DESC, updated_at DESC
    LIMIT ${MAX_OPEN_WEAKNESSES}
  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<OpenWeaknessRow>));

  const openWeaknesses = weaknessRows.map((row) => {
    const title = cleanMasked(row.title, 120);
    const sev = Math.min(5, Math.max(1, Math.round(row.severity)));
    return `[${row.domain}, sev ${sev}/5, seen ${row.frequency}x] ${title}`;
  });

  const fingerprintRows = yield* sql<{
    readonly fingerprints_json: string;
    readonly rejected_reasons_json: string;
  }>`
    SELECT fingerprints_json, rejected_reasons_json
    FROM nuko_rsi_dream_reports
    WHERE bot_thread_id = ${botThreadId}
      AND status = 'completed'
      AND created_at >= ${cooldownSinceIso}
      AND (${excludeOccurrenceId ?? null} IS NULL OR occurrence_id <> ${excludeOccurrenceId ?? ""})
    ORDER BY created_at DESC
    LIMIT 40
  `.pipe(
    Effect.orElseSucceed(
      () =>
        [] as ReadonlyArray<{
          readonly fingerprints_json: string;
          readonly rejected_reasons_json: string;
        }>,
    ),
  );

  const recentFingerprints = new Set<string>();
  const rejectedCues: string[] = [];
  for (const row of fingerprintRows) {
    for (const fp of parseStringArrayJson(row.fingerprints_json)) {
      recentFingerprints.add(fp);
    }
    for (const reason of parseStringArrayJson(row.rejected_reasons_json)) {
      const cleaned = cleanMasked(reason, 90);
      if (cleaned !== "" && !rejectedCues.includes(cleaned)) rejectedCues.push(cleaned);
    }
  }

  const ledgerRejectedRows = yield* sql<{
    readonly target_artifact: string;
    readonly evidence_summary: string;
  }>`
    SELECT target_artifact, evidence_summary
    FROM nuko_rsi_experiment_ledger
    WHERE bot_thread_id = ${botThreadId}
      AND verdict IN ('rejected', 'rolled_back')
      AND created_at >= ${cooldownSinceIso}
    ORDER BY created_at DESC
    LIMIT 5
  `.pipe(
    Effect.orElseSucceed(
      () =>
        [] as ReadonlyArray<{
          readonly target_artifact: string;
          readonly evidence_summary: string;
        }>,
    ),
  );
  for (const row of ledgerRejectedRows) {
    const cue = cleanMasked(`${row.target_artifact}: ${row.evidence_summary}`, 90);
    if (cue !== "" && !rejectedCues.includes(cue)) rejectedCues.push(cue);
  }

  let cooldownPromptSection: string | null = null;
  if (rejectedCues.length > 0 || recentFingerprints.size > 0) {
    const prefix = "Active cooldowns & recently rejected hypotheses (do not re-propose): ";
    const body =
      rejectedCues.length > 0
        ? rejectedCues.slice(0, 4).join("; ")
        : `${recentFingerprints.size} recent proposal(s) already processed in the last ${policy.repeatCooldownHours}h.`;
    const combined = `${prefix}${body}`;
    cooldownPromptSection = combined.length <= 400 ? combined : `${combined.slice(0, 399)}…`;
  }

  const usefulnessRows = yield* sql<{ readonly usefulness_score: number }>`
    SELECT usefulness_score
    FROM nuko_rsi_dream_reports
    WHERE bot_thread_id = ${botThreadId}
      AND status = 'completed'
      AND usefulness_score IS NOT NULL
    ORDER BY created_at DESC
    LIMIT 10
  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly usefulness_score: number }>));

  const recentUsefulnessAvg =
    usefulnessRows.length === 0
      ? null
      : round3(
          usefulnessRows.reduce((sum, row) => sum + row.usefulness_score, 0) /
            usefulnessRows.length,
        );

  const promptSection = formatRsiPromptSection({
    workerSummaries,
    knowledgeGaps,
    openWeaknesses,
    recentUsefulnessAvg,
  });

  return {
    workerSummaries,
    knowledgeGaps,
    openWeaknesses,
    recentFingerprints,
    recentUsefulnessAvg,
    promptSection,
    cooldownPromptSection,
  } satisfies DreamRsiContext;
});

/**
 * Persists a dream run's settlement telemetry, verification rejections, anti-loop fingerprints,
 * spotted weaknesses, and testable RSI hypotheses without duplicating across retries.
 */
export const persistDreamSettlement = Effect.fn("NukoRsi.persistDreamSettlement")(function* (
  sql: SqlClient.SqlClient,
  input: PersistDreamSettlementInput,
) {
  yield* ensureRsiTables(sql);

  const existingReportRows = yield* sql<{
    readonly status: string;
    readonly applied_count: number;
  }>`
    SELECT status, applied_count
    FROM nuko_rsi_dream_reports
    WHERE occurrence_id = ${input.occurrenceId}
    LIMIT 1
  `;
  const alreadyCompleted = existingReportRows[0]?.status === "completed";
  const appliedCount = Math.max(
    existingReportRows[0]?.applied_count ?? 0,
    Math.max(0, Math.round(input.appliedCount ?? 0)),
  );

  const proposals = input.proposals;
  const learnedCount = proposals?.learned.length ?? 0;
  const outdatedCount = proposals?.outdated.length ?? 0;
  const ideasCount = proposals?.ideas.length ?? 0;
  const hypothesesCount = proposals?.hypotheses.length ?? 0;
  const weaknessesCount = proposals?.weaknesses.length ?? 0;
  const rejectedCount = proposals?.rejected.length ?? 0;
  const rejectedReasons = (proposals?.rejected ?? [])
    .slice(0, 20)
    .map((entry) => cleanMasked(entry.reason, 200));
  const fingerprints = proposals === null ? [] : collectDreamProposalFingerprints(proposals);

  const verifiedCount =
    learnedCount + outdatedCount + ideasCount + hypothesesCount + weaknessesCount;
  const totalAttempted = verifiedCount + rejectedCount;
  const usefulnessScore: number | null =
    input.status === "skipped"
      ? null
      : totalAttempted === 0
        ? 0
        : round3(verifiedCount / totalAttempted);

  const safeSummary = maskSecretsIn(input.summary).text.slice(0, 4_000);
  const safeSkipReason =
    input.skipReason === undefined || input.skipReason === null
      ? null
      : cleanMasked(input.skipReason, 320);
  const tokenCost = Math.max(0, Math.round(input.tokenCost ?? 0));
  const usdCost = Math.max(0, round4(input.usdCost ?? 0));
  const exchangesReviewed = Math.max(0, Math.round(input.exchangesReviewed));
  const workerThreadsReviewed = Math.max(0, Math.round(input.workerThreadsReviewed));
  const surpriseTier = input.surpriseTier ?? null;
  const surpriseSignalsJson =
    input.surpriseSignals != null ? encodeRsiJson(input.surpriseSignals) : null;

  yield* sql`
    INSERT INTO nuko_rsi_dream_reports (
      occurrence_id, bot_thread_id, status, skip_reason, exchanges_reviewed,
      worker_threads_reviewed, learned_count, outdated_count, ideas_count,
      hypotheses_count, weaknesses_count, rejected_count, rejected_reasons_json,
      applied_count, usefulness_score, token_cost, usd_cost, summary,
      fingerprints_json, surprise_tier, surprise_signals_json, created_at
    ) VALUES (
      ${input.occurrenceId}, ${input.botThreadId}, ${input.status}, ${safeSkipReason},
      ${exchangesReviewed}, ${workerThreadsReviewed}, ${learnedCount}, ${outdatedCount},
      ${ideasCount}, ${hypothesesCount}, ${weaknessesCount}, ${rejectedCount},
      ${encodeRsiJson(rejectedReasons)}, ${appliedCount}, ${usefulnessScore},
      ${tokenCost}, ${usdCost}, ${safeSummary}, ${encodeRsiJson(fingerprints)},
      ${surpriseTier}, ${surpriseSignalsJson}, ${input.nowIso}
    )
    ON CONFLICT (occurrence_id) DO UPDATE SET
      status = excluded.status,
      skip_reason = excluded.skip_reason,
      exchanges_reviewed = excluded.exchanges_reviewed,
      worker_threads_reviewed = excluded.worker_threads_reviewed,
      learned_count = excluded.learned_count,
      outdated_count = excluded.outdated_count,
      ideas_count = excluded.ideas_count,
      hypotheses_count = excluded.hypotheses_count,
      weaknesses_count = excluded.weaknesses_count,
      rejected_count = excluded.rejected_count,
      rejected_reasons_json = excluded.rejected_reasons_json,
      applied_count = MAX(nuko_rsi_dream_reports.applied_count, excluded.applied_count),
      usefulness_score = excluded.usefulness_score,
      token_cost = excluded.token_cost,
      usd_cost = excluded.usd_cost,
      summary = excluded.summary,
      fingerprints_json = excluded.fingerprints_json,
      surprise_tier = COALESCE(excluded.surprise_tier, nuko_rsi_dream_reports.surprise_tier),
      surprise_signals_json = COALESCE(excluded.surprise_signals_json, nuko_rsi_dream_reports.surprise_signals_json)
  `;

  let weaknessesUpserted = 0;
  let hypothesesCreated = 0;

  if (proposals !== null && input.status === "completed") {
    if (!alreadyCompleted) {
      for (const weakness of proposals.weaknesses) {
        const fingerprint = dreamProposalFingerprint("weakness", weakness.title);
        const weaknessId = `dwk_${stableHashHex(`${input.botThreadId}|${fingerprint}`)}`;
        yield* upsertWeakness(sql, {
          id: weaknessId,
          botThreadId: input.botThreadId,
          domain: weakness.domain,
          source: "dream",
          title: weakness.title,
          evidence: weakness.evidence,
          fingerprint,
          severity: weakness.severity,
          nowIso: input.nowIso,
        });
        weaknessesUpserted += 1;
      }
    }

    const seenTitles = new Set<string>();
    for (const hypothesis of proposals.hypotheses) {
      const title = hypothesis.text.slice(0, 320);
      if (title === "" || seenTitles.has(title)) continue;
      seenTitles.add(title);

      const existing = yield* sql<{ readonly present: number }>`
        SELECT 1 AS present
        FROM nuko_rsi_improvements
        WHERE bot_thread_id = ${input.botThreadId} AND title = ${title}
        LIMIT 1
      `;
      if (existing.length > 0) continue;

      const domain = inferHypothesisDomain(hypothesis);
      const hypothesisHash = stableHashHex(`${input.botThreadId}|${title}`);
      const improvement: RsiImprovement = {
        id: `dhyp_${hypothesisHash}`,
        botThreadId: input.botThreadId,
        weaknessId: null,
        domain,
        stage: "hypothesized",
        riskTier: "guarded",
        requiresOwnerApproval: true,
        title,
        hypothesis:
          `${hypothesis.text}\nBasis: ${hypothesis.basis}\nTest plan: ${hypothesis.testPlan}`.slice(
            0,
            4_000,
          ),
        targetArtifact: `hypothesis:${domain}:${hypothesisHash.slice(0, 12)}`,
        changeSummary: `Dream hypothesis: ${hypothesis.testPlan}`.slice(0, 4_000),
        changePayloadJson: encodeRsiJson({
          source: "dream",
          occurrenceId: input.occurrenceId,
          text: hypothesis.text,
          basis: hypothesis.basis,
          testPlan: hypothesis.testPlan,
          from: hypothesis.from,
        }),
        baselineMetrics: null,
        candidateMetrics: null,
        baselineScore: null,
        candidateScore: null,
        deltaScore: null,
        holdoutPassed: null,
        verifierThreadId: null,
        verifierModel: null,
        verifierVerdict: "pending",
        verifierNotes: null,
        workerThreadId: null,
        worktreePath: null,
        prUrl: null,
        commitSha: null,
        rollbackSnapshotJson: null,
        decisionReason: null,
        createdAt: input.nowIso,
        updatedAt: input.nowIso,
        decidedAt: null,
      };
      yield* insertImprovement(sql, improvement);
      hypothesesCreated += 1;
    }
  }

  const report: RsiDreamReport = {
    occurrenceId: input.occurrenceId,
    botThreadId: input.botThreadId,
    status: input.status,
    skipReason: safeSkipReason,
    exchangesReviewed,
    workerThreadsReviewed,
    learnedCount,
    outdatedCount,
    ideasCount,
    hypothesesCount,
    weaknessesCount,
    rejectedCount,
    rejectedReasons,
    appliedCount,
    usefulnessScore,
    tokenCost,
    usdCost,
    summary: safeSummary,
    ...(surpriseTier !== null ? { surpriseTier } : {}),
    ...(input.surpriseSignals != null ? { surpriseSignals: { ...input.surpriseSignals } } : {}),
    createdAt: input.nowIso,
  };

  return {
    report,
    fingerprints,
    weaknessesUpserted,
    hypothesesCreated,
  };
});

/**
 * Evaluates recent dream reports and computes concrete self-tuning dream policy recommendations
 * when rejection noise is high or completed dreams yield zero applied updates.
 */
export const incrementDreamReportAppliedCount = Effect.fn(
  "NukoRsi.incrementDreamReportAppliedCount",
)(function* (sql: SqlClient.SqlClient, botThreadId: ThreadId, occurrenceId: string) {
  yield* sql`
    UPDATE nuko_rsi_dream_reports
    SET applied_count = applied_count + 1
    WHERE occurrence_id = ${occurrenceId} AND bot_thread_id = ${botThreadId}
  `.pipe(Effect.ignore);
});

export function evaluateDreamEffectiveness(
  reports: ReadonlyArray<RsiDreamReport>,
): DreamEffectivenessEvaluation {
  const runs = reports.length;
  if (runs === 0) {
    return {
      runs: 0,
      completionRate: 0,
      avgSignalRatio: 0,
      avgRejectedPerRun: 0,
      avgAppliedRate: 0,
      totalUsdCost: 0,
      recommendation: null,
    };
  }

  const completed = reports.filter((report) => report.status === "completed");
  const completionRate = round3(completed.length / runs);
  const totalUsdCost = round4(reports.reduce((sum, report) => sum + report.usdCost, 0));

  let signalSum = 0;
  let totalVerified = 0;
  let totalRejected = 0;
  let totalApplied = 0;

  for (const report of completed) {
    const verified =
      report.learnedCount +
      report.outdatedCount +
      report.ideasCount +
      report.hypothesesCount +
      report.weaknessesCount;
    const attempted = verified + report.rejectedCount;
    const signal =
      report.usefulnessScore !== null
        ? report.usefulnessScore
        : attempted === 0
          ? 0
          : verified / attempted;
    signalSum += signal;
    totalVerified += verified;
    totalRejected += report.rejectedCount;
    totalApplied += report.appliedCount;
  }

  const avgSignalRatio = completed.length === 0 ? 0 : round3(signalSum / completed.length);
  const avgRejectedPerRun = completed.length === 0 ? 0 : round3(totalRejected / completed.length);
  const avgAppliedRate =
    totalVerified === 0 ? 0 : round3(Math.min(1, totalApplied / totalVerified));

  const totalAttempted = totalVerified + totalRejected;
  const rejectionRate = totalAttempted === 0 ? 0 : totalRejected / totalAttempted;

  const highRejection = completed.length >= 3 && rejectionRate > 0.5;
  const zeroApplied = completed.length >= 3 && totalApplied === 0;

  let recommendation: DreamEffectivenessEvaluation["recommendation"] = null;
  if (highRejection || zeroApplied) {
    const policyPatch: {
      minConfidence?: number;
      maxLearned?: number;
      minOwnerMessages?: number;
      repeatCooldownHours?: number;
    } = {};
    const reasons: Array<string> = [];

    if (highRejection) {
      policyPatch.minConfidence = 0.85;
      policyPatch.maxLearned = 4;
      reasons.push(
        `Dream rejection rate is ${Math.round(rejectionRate * 100)}% across ${completed.length} runs; raise minConfidence and tighten maxLearned.`,
      );
    }
    if (zeroApplied) {
      policyPatch.minOwnerMessages = 5;
      policyPatch.repeatCooldownHours = 120;
      reasons.push(
        `Zero dream proposals were applied across ${completed.length} completed runs; increase minOwnerMessages and repeatCooldownHours to curb noisy reflection loops.`,
      );
    }

    recommendation = {
      policyPatch,
      reason: reasons.join(" "),
    };
  }

  return {
    runs,
    completionRate,
    avgSignalRatio,
    avgRejectedPerRun,
    avgAppliedRate,
    totalUsdCost,
    recommendation,
  };
}
