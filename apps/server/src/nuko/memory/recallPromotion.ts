// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for deterministic claim and query hashing.
import * as NodeCrypto from "node:crypto";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { tokenizeForMatching } from "../rsi/knowledge.ts";
import { encodeRsiJson } from "../rsi/store.ts";
import { nearDuplicate, stripRecallMetaSuffix } from "./hygiene.ts";
import { stripMemoryEnvelope } from "./scope.ts";
import { holdsSecret } from "./secrets.ts";

/**
 * 6-Signal Recall-Driven Promotion tracker (Relevance, Frequency, Query Diversity, Recency,
 * Multi-day Consolidation, Conceptual Richness) for graduating recall-validated claims.
 */

export interface RecallStatRecord {
  readonly claimHash: string;
  readonly botThreadId: ThreadId;
  readonly claimText: string;
  readonly engine: string;
  readonly recallCount: number;
  readonly queryHashes: ReadonlyArray<string>;
  readonly distinctDays: ReadonlyArray<string>;
  readonly relevanceSum: number;
  readonly firstRecalledAtMs: number;
  readonly lastRecalledAtMs: number;
  readonly graduatedAtMs?: number | undefined;
}

export interface RecallPromotionBreakdown {
  readonly relevance: number;
  readonly frequency: number;
  readonly queryDiversity: number;
  readonly recency: number;
  readonly multiDayConsolidation: number;
  readonly conceptualRichness: number;
}

export interface ScoredRecallPromotionCandidate {
  readonly stat: RecallStatRecord;
  readonly score: number;
  readonly signals: RecallPromotionBreakdown;
}

const RECALL_PROMOTION_WEIGHTS = {
  relevance: 0.3,
  frequency: 0.24,
  queryDiversity: 0.15,
  recency: 0.15,
  multiDayConsolidation: 0.1,
  conceptualRichness: 0.06,
} as const;

const MAX_TRACKED_QUERIES = 32;
const MAX_TRACKED_DAYS = 60;
const DAY_MS = 86_400_000;
const CLAIM_TEXT_CHARS = 500;

let attachedSql: SqlClient.SqlClient | undefined;
const statsByKey = new Map<string, RecallStatRecord>();

const statKey = (botThreadId: ThreadId, claimHash: string): string =>
  `${botThreadId}\0${claimHash}`;

const hashRecallClaim = (text: string): string =>
  NodeCrypto.createHash("sha256")
    .update(text.toLowerCase().replace(/\s+/gu, " ").trim())
    .digest("hex")
    .slice(0, 24);

const hashRecallQuery = (query: string): string =>
  NodeCrypto.createHash("sha256")
    .update(tokenizeForMatching(query).toSorted().join(" "))
    .digest("hex")
    .slice(0, 12);

const utcDayOf = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms)).slice(0, 10);

const parseStringArray = (raw: string | null | undefined): ReadonlyArray<string> => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string" && v !== "")
      : [];
  } catch {
    return [];
  }
};

const recallStatsTablesReady = new WeakSet<SqlClient.SqlClient>();
const RECALL_UPSERT_CHUNK_SIZE = 2000;

const ensureRecallStatsTable = Effect.fn("RecallPromotion.ensureTable")(function* (
  sql: SqlClient.SqlClient,
) {
  if (recallStatsTablesReady.has(sql)) return;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_recall_stats (
      bot_thread_id TEXT NOT NULL,
      claim_hash TEXT NOT NULL,
      claim_text TEXT NOT NULL,
      engine TEXT NOT NULL,
      recall_count INTEGER NOT NULL DEFAULT 0,
      query_hashes_json TEXT NOT NULL DEFAULT '[]',
      distinct_days_json TEXT NOT NULL DEFAULT '[]',
      relevance_sum REAL NOT NULL DEFAULT 0,
      first_recalled_at_ms INTEGER NOT NULL,
      last_recalled_at_ms INTEGER NOT NULL,
      graduated_at_ms INTEGER,
      PRIMARY KEY (bot_thread_id, claim_hash)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_memory_recall_stats_bot
    ON nuko_memory_recall_stats (bot_thread_id, last_recalled_at_ms DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_memory_recall_stats_ungraduated
    ON nuko_memory_recall_stats (last_recalled_at_ms DESC)
    WHERE graduated_at_ms IS NULL
  `;
  recallStatsTablesReady.add(sql);
});

export const attachRecallPromotionStore = Effect.fn("RecallPromotion.attachStore")(function* (
  sql: SqlClient.SqlClient,
) {
  attachedSql = sql;
  yield* ensureRecallStatsTable(sql);
  const rows = yield* sql<{
    readonly bot_thread_id: string;
    readonly claim_hash: string;
    readonly claim_text: string;
    readonly engine: string;
    readonly recall_count: number;
    readonly query_hashes_json: string;
    readonly distinct_days_json: string;
    readonly relevance_sum: number;
    readonly first_recalled_at_ms: number;
    readonly last_recalled_at_ms: number;
    readonly graduated_at_ms: number | null;
  }>`
    SELECT bot_thread_id, claim_hash, claim_text, engine, recall_count,
           query_hashes_json, distinct_days_json, relevance_sum,
           first_recalled_at_ms, last_recalled_at_ms, graduated_at_ms
    FROM nuko_memory_recall_stats
    WHERE graduated_at_ms IS NULL
    ORDER BY last_recalled_at_ms DESC
    LIMIT 2000
  `;
  statsByKey.clear();
  for (const row of rows) {
    const botThreadId = ThreadId.make(row.bot_thread_id);
    statsByKey.set(statKey(botThreadId, row.claim_hash), {
      claimHash: row.claim_hash,
      botThreadId,
      claimText: row.claim_text,
      engine: row.engine,
      recallCount: row.recall_count,
      queryHashes: parseStringArray(row.query_hashes_json),
      distinctDays: parseStringArray(row.distinct_days_json),
      relevanceSum: row.relevance_sum,
      firstRecalledAtMs: row.first_recalled_at_ms,
      lastRecalledAtMs: row.last_recalled_at_ms,
      ...(row.graduated_at_ms === null ? {} : { graduatedAtMs: row.graduated_at_ms }),
    });
  }
});

/** Test-only reset for isolated unit specs. */
export function resetRecallPromotionStoreForTest(): void {
  attachedSql = undefined;
  statsByKey.clear();
}

const CONCRETE_ENTITY_RE =
  /(?:https?:\/\/|\/[\w.-]+\/|\b[A-Z][a-z]+[A-Z]\w*\b|\b\d{2,}\b|\b(?:v\d+\.\d+|PR\s*#?\d+|#\d+)\b)/u;

function computeConceptualRichness(text: string): number {
  const tokens = new Set(tokenizeForMatching(text).filter((t) => t.length >= 3));
  const lexicalScore = Math.min(1, tokens.size / 10);
  const concreteBonus = CONCRETE_ENTITY_RE.test(text) ? 0.25 : 0;
  return Math.min(1, lexicalScore * 0.75 + concreteBonus);
}

/**
 * Computes the 6-signal promotion score in [0, 1] for a tracked recall candidate.
 */
export function scoreRecallPromotionCandidate(
  stat: RecallStatRecord,
  nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): ScoredRecallPromotionCandidate {
  const count = Math.max(1, stat.recallCount);
  const relevance = Math.max(0, Math.min(1, stat.relevanceSum / count));
  const frequency = Math.min(1, Math.log2(1 + count) / Math.log2(1 + 8));
  const queryDiversity = Math.min(1, stat.queryHashes.length / 4);
  const ageDays = Math.max(0, (nowMs - stat.lastRecalledAtMs) / DAY_MS);
  const recency = Math.exp(-ageDays / 14);
  const multiDayConsolidation = Math.min(1, stat.distinctDays.length / 3);
  const conceptualRichness = computeConceptualRichness(stat.claimText);

  const signals: RecallPromotionBreakdown = {
    relevance,
    frequency,
    queryDiversity,
    recency,
    multiDayConsolidation,
    conceptualRichness,
  };
  const score =
    signals.relevance * RECALL_PROMOTION_WEIGHTS.relevance +
    signals.frequency * RECALL_PROMOTION_WEIGHTS.frequency +
    signals.queryDiversity * RECALL_PROMOTION_WEIGHTS.queryDiversity +
    signals.recency * RECALL_PROMOTION_WEIGHTS.recency +
    signals.multiDayConsolidation * RECALL_PROMOTION_WEIGHTS.multiDayConsolidation +
    signals.conceptualRichness * RECALL_PROMOTION_WEIGHTS.conceptualRichness;

  return {
    stat,
    score: Number(Math.max(0, Math.min(1, score)).toFixed(4)),
    signals,
  };
}

/**
 * Synchronously updates in-memory 6-signal recall tracking for accepted turn recall lines
 * and persists best-effort when SQLite is attached.
 */
export function recordRecallPromotionHitsSync(input: {
  readonly botThreadId: ThreadId;
  readonly query: string;
  readonly matches: ReadonlyArray<{
    readonly text: string;
    readonly engine: string;
    readonly confidence?: number | undefined;
    readonly precomputedRelevance?: number | undefined;
  }>;
  readonly nowMs?: number | undefined;
}): ReadonlyArray<RecallStatRecord> {
  if (input.matches.length === 0) return [];
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const qHash = hashRecallQuery(input.query);
  const day = utcDayOf(nowMs);
  const updated: RecallStatRecord[] = [];

  for (const match of input.matches) {
    const trimmed = match.text.trim();
    if (trimmed.length < 12 || holdsSecret(trimmed)) continue;
    const cHash = hashRecallClaim(trimmed);
    const key = statKey(input.botThreadId, cHash);
    const existing = statsByKey.get(key);
    const rel = Math.max(0.1, Math.min(1, match.precomputedRelevance ?? match.confidence ?? 0.7));
    const nextQueries = existing
      ? existing.queryHashes.includes(qHash)
        ? existing.queryHashes
        : [...existing.queryHashes, qHash].slice(-MAX_TRACKED_QUERIES)
      : [qHash];
    const nextDays = existing
      ? existing.distinctDays.includes(day)
        ? existing.distinctDays
        : [...existing.distinctDays, day].slice(-MAX_TRACKED_DAYS)
      : [day];
    const next: RecallStatRecord = {
      claimHash: cHash,
      botThreadId: input.botThreadId,
      claimText: trimmed.slice(0, CLAIM_TEXT_CHARS),
      engine: match.engine,
      recallCount: (existing?.recallCount ?? 0) + 1,
      queryHashes: nextQueries,
      distinctDays: nextDays,
      relevanceSum: (existing?.relevanceSum ?? 0) + rel,
      firstRecalledAtMs: existing?.firstRecalledAtMs ?? nowMs,
      lastRecalledAtMs: nowMs,
      ...(existing?.graduatedAtMs === undefined ? {} : { graduatedAtMs: existing.graduatedAtMs }),
    };
    statsByKey.set(key, next);
    updated.push(next);
  }
  return updated;
}

/** Persists a batch of updated recall stat records to SQLite (non-blocking background use). */
export const persistRecallPromotionStats = Effect.fn("RecallPromotion.persistStats")(function* (
  records: ReadonlyArray<RecallStatRecord>,
  sqlOverride?: SqlClient.SqlClient | undefined,
) {
  const sql = sqlOverride ?? attachedSql;
  if (sql === undefined || records.length === 0) return;
  yield* ensureRecallStatsTable(sql);
  const rows = records.map((rec) => ({
    bot_thread_id: rec.botThreadId,
    claim_hash: rec.claimHash,
    claim_text: rec.claimText,
    engine: rec.engine,
    recall_count: rec.recallCount,
    query_hashes_json: encodeRsiJson(rec.queryHashes),
    distinct_days_json: encodeRsiJson(rec.distinctDays),
    relevance_sum: rec.relevanceSum,
    first_recalled_at_ms: rec.firstRecalledAtMs,
    last_recalled_at_ms: rec.lastRecalledAtMs,
    graduated_at_ms: rec.graduatedAtMs ?? null,
  }));
  const upsertChunk = (chunk: Arr.NonEmptyReadonlyArray<(typeof rows)[number]>) => sql`
    INSERT INTO nuko_memory_recall_stats ${sql.insert(chunk)}
    ON CONFLICT(bot_thread_id, claim_hash) DO UPDATE SET
      claim_text = excluded.claim_text,
      recall_count = excluded.recall_count,
      query_hashes_json = excluded.query_hashes_json,
      distinct_days_json = excluded.distinct_days_json,
      relevance_sum = excluded.relevance_sum,
      last_recalled_at_ms = excluded.last_recalled_at_ms
  `;
  const chunks = Arr.chunksOf(rows, RECALL_UPSERT_CHUNK_SIZE);
  if (chunks.length === 1) {
    yield* upsertChunk(chunks[0]!);
    return;
  }
  yield* sql.withTransaction(Effect.forEach(chunks, upsertChunk, { discard: true }));
});

/**
 * Drops the recall statistics of a fact whose save was undone, so the next dream does not offer
 * it for promotion.
 */
export const dropRecallPromotionClaim = Effect.fn("RecallPromotion.dropClaim")(function* (
  botThreadId: ThreadId,
  text: string,
  sqlOverride?: SqlClient.SqlClient | undefined,
) {
  const body = stripMemoryEnvelope(text);
  const dropped: Array<string> = [];
  for (const [key, stat] of statsByKey) {
    if (stat.botThreadId !== botThreadId) continue;
    if (!nearDuplicate(stripMemoryEnvelope(stripRecallMetaSuffix(stat.claimText)), body)) continue;
    statsByKey.delete(key);
    dropped.push(stat.claimHash);
  }
  const sql = sqlOverride ?? attachedSql;
  if (sql !== undefined && dropped.length > 0) {
    yield* sql`
      DELETE FROM nuko_memory_recall_stats
      WHERE bot_thread_id = ${botThreadId} AND ${sql.in("claim_hash", dropped)}
    `;
  }
});

export const deleteForgottenRecallStats = Effect.fn("RecallPromotion.deleteForgotten")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  statesForgotten: (text: string, cutAt: number) => boolean,
) {
  for (const [key, stat] of statsByKey) {
    if (stat.botThreadId === botThreadId && statesForgotten(stat.claimText, CLAIM_TEXT_CHARS)) {
      statsByKey.delete(key);
    }
  }
  const rows = yield* sql<{ readonly claim_hash: string; readonly claim_text: string }>`
    SELECT claim_hash, claim_text FROM nuko_memory_recall_stats
    WHERE bot_thread_id = ${botThreadId}
  `;
  const hashes = rows
    .filter((row) => statesForgotten(row.claim_text, CLAIM_TEXT_CHARS))
    .map((row) => row.claim_hash);
  if (hashes.length > 0) {
    yield* sql`
      DELETE FROM nuko_memory_recall_stats
      WHERE bot_thread_id = ${botThreadId} AND ${sql.in("claim_hash", hashes)}
    `;
  }
});

/** Marks a recall-tracked claim as graduated so dream doesn't repeatedly suggest it. */
export const markRecallCandidateGraduated = Effect.fn("RecallPromotion.markGraduated")(function* (
  botThreadId: ThreadId,
  claimHash: string,
  nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe()),
  sqlOverride?: SqlClient.SqlClient | undefined,
) {
  const key = statKey(botThreadId, claimHash);
  const existing = statsByKey.get(key);
  if (existing !== undefined) {
    statsByKey.set(key, { ...existing, graduatedAtMs: nowMs });
  }
  const sql = sqlOverride ?? attachedSql;
  if (sql !== undefined) {
    yield* sql`
      UPDATE nuko_memory_recall_stats
      SET graduated_at_ms = ${nowMs}
      WHERE bot_thread_id = ${botThreadId} AND claim_hash = ${claimHash}
    `.pipe(Effect.ignore);
  }
});

/** Lists top ungraduated recall-validated candidates for dream promotion. */
export function listRecallPromotionCandidates(
  botThreadId: ThreadId,
  options?: {
    readonly minScore?: number | undefined;
    readonly minRecalls?: number | undefined;
    readonly minDistinctDays?: number | undefined;
    readonly limit?: number | undefined;
    readonly nowMs?: number | undefined;
  },
): ReadonlyArray<ScoredRecallPromotionCandidate> {
  const minScore = options?.minScore ?? 0.55;
  const minRecalls = options?.minRecalls ?? 2;
  const minDistinctDays = options?.minDistinctDays ?? 1;
  const limit = Math.max(1, Math.min(20, options?.limit ?? 8));
  const nowMs = options?.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());

  const scored: ScoredRecallPromotionCandidate[] = [];
  for (const stat of statsByKey.values()) {
    if (stat.botThreadId !== botThreadId) continue;
    if (stat.graduatedAtMs !== undefined) continue;
    if (stat.recallCount < minRecalls) continue;
    if (stat.distinctDays.length < minDistinctDays) continue;
    const candidate = scoreRecallPromotionCandidate(stat, nowMs);
    if (candidate.score >= minScore) {
      scored.push(candidate);
    }
  }
  return scored
    .toSorted((a, b) => b.score - a.score || b.stat.recallCount - a.stat.recallCount)
    .slice(0, limit);
}

/** Compact dream prompt block surfacing top recall-validated candidates for graduation. */
export function formatRecallPromotionCandidatesForDream(
  candidates: ReadonlyArray<ScoredRecallPromotionCandidate>,
  maxChars = 600,
): string | null {
  if (candidates.length === 0) return null;
  const header =
    "Recall-validated graduation candidates (frequently retrieved across live turns; consider promoting to durable notes/knowledge if still accurate):\n";
  let out = header;
  for (const item of candidates) {
    const line = `- [score=${item.score.toFixed(2)}, recalls=${item.stat.recallCount}, days=${item.stat.distinctDays.length}] ${item.stat.claimText.slice(0, 140)}\n`;
    if (out.length + line.length > maxChars) break;
    out += line;
  }
  return out === header ? null : out.trimEnd();
}
