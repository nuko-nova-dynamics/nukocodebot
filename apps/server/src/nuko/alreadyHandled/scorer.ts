import type { UserActivityEntry } from "./types.ts";

/** High-confidence BM25+coverage threshold: matches above this skip any model call. */
export const STRONG_MATCH_THRESHOLD = 0.56;
/** Lower bound of the gray zone: scores in [0.36, 0.56) escalate top-3 candidates to a cheap model. */
export const GRAY_ZONE_LOW_THRESHOLD = 0.36;
/** Code-only decision threshold (used in code_only mode and when model fallback fails open). */
export const CODE_ONLY_DECISION_THRESHOLD = 0.46;

const FIELD_WEIGHT_TITLE = 3.0;
const FIELD_WEIGHT_FIRST_USER = 2.0;
const FIELD_WEIGHT_META = 1.5;
const FIELD_WEIGHT_LAST_MSG = 1.2;
const BM25_K1 = 1.5;
const BM25_B = 0.75;
const BM25_SQUASH_K = 12.0;
const BM25_BLEND_WEIGHT = 0.55;
const COVERAGE_BLEND_WEIGHT = 0.45;
const DEFAULT_TOP_K = 3;

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "have",
  "has",
  "had",
  "was",
  "were",
  "are",
  "not",
  "but",
  "you",
  "your",
  "can",
  "will",
  "should",
  "would",
  "could",
  "about",
  "what",
  "when",
  "where",
  "which",
  "how",
  "why",
  "all",
  "any",
  "some",
  "our",
  "their",
  "they",
  "them",
  "there",
  "here",
  "been",
  "being",
  "also",
  "just",
  "only",
  "more",
  "most",
  "very",
  "too",
  "now",
  "out",
  "off",
  "over",
  "under",
  "again",
  "still",
  "then",
  "than",
  "let",
  "lets",
  "make",
  "get",
  "got",
  "check",
  "use",
  "using",
  "used",
  "new",
  "one",
  "two",
  "per",
  "via",
  "its",
  "him",
  "her",
  "his",
  "she",
  "bot",
  "thread",
  "please",
  "need",
  "needs",
  "want",
  "wants",
]);

const TOKEN_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}_.-]+/gu;

export const tokenizeActivityText = (text: string): ReadonlyArray<string> => {
  const normalized = text.normalize("NFC").toLowerCase();
  const matches = normalized.match(TOKEN_PATTERN);
  if (matches === null) return [];
  const out: Array<string> = [];
  for (const raw of matches) {
    const token = raw.replace(/^[._-]+|[._-]+$/gu, "");
    if (token.length < 2 || STOPWORDS.has(token)) continue;
    out.push(token);
    if (token.length > 4 && token.endsWith("ing")) {
      out.push(token.slice(0, -3));
    } else if (token.length > 4 && token.endsWith("ed")) {
      out.push(token.slice(0, -2));
    } else if (token.length > 3 && token.endsWith("es")) {
      out.push(token.slice(0, -2));
    } else if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) {
      out.push(token.slice(0, -1));
    }
  }
  return out;
};

export type ScoreZone = "strong" | "gray" | "none";

export interface ScoredActivityCandidate {
  readonly entry: UserActivityEntry;
  readonly score: number;
  readonly bm25: number;
  readonly coverage: number;
  readonly matchedTerms: ReadonlyArray<string>;
}

export interface ScoreActivityResult {
  readonly candidates: ReadonlyArray<ScoredActivityCandidate>;
  readonly topScore: number;
  readonly zone: ScoreZone;
}

const recencyMultiplierFromMs = (updatedMs: number, nowMs: number): number => {
  if (updatedMs <= 0 || nowMs <= 0) return 1.0;
  const ageMs = Math.max(0, nowMs - updatedMs);
  if (ageMs <= 24 * 60 * 60_000) return 1.08;
  if (ageMs <= 48 * 60 * 60_000) return 1.03;
  return 1.0;
};

const addWeightedTokens = (tf: Map<string, number>, text: string, weight: number): void => {
  if (text === "") return;
  for (const token of tokenizeActivityText(text)) {
    tf.set(token, (tf.get(token) ?? 0) + weight);
  }
};

export interface ActivityCorpusIndex {
  readonly entries: ReadonlyArray<UserActivityEntry>;
  readonly docTfs: ReadonlyArray<ReadonlyMap<string, number>>;
  readonly docLens: ReadonlyArray<number>;
  readonly docUpdatedMs: ReadonlyArray<number>;
  readonly avgdl: number;
  readonly idf: ReadonlyMap<string, number>;
  readonly missingIdf: number;
  readonly maxUpdatedMs: number;
}

/** Precomputes BM25 term frequencies and IDF table once for repeated <1 ms cache-only queries. */
export const buildActivityIndex = (
  entries: ReadonlyArray<UserActivityEntry>,
): ActivityCorpusIndex => {
  const docCount = Math.max(1, entries.length);
  const docTfs: Array<Map<string, number>> = [];
  const docLens: Array<number> = [];
  const docUpdatedMs: Array<number> = [];
  const df = new Map<string, number>();
  let maxUpdatedMs = 0;

  for (const entry of entries) {
    const parsed = Date.parse(entry.updatedAt);
    const updatedMs = Number.isFinite(parsed) ? parsed : 0;
    docUpdatedMs.push(updatedMs);
    if (updatedMs > maxUpdatedMs) maxUpdatedMs = updatedMs;
    const tf = new Map<string, number>();
    addWeightedTokens(tf, entry.title, FIELD_WEIGHT_TITLE);
    addWeightedTokens(tf, entry.firstUser, FIELD_WEIGHT_FIRST_USER);
    addWeightedTokens(tf, entry.lastMsg, FIELD_WEIGHT_LAST_MSG);
    const meta = [entry.project, entry.branch ?? "", ...entry.pullRequests].join(" ");
    addWeightedTokens(tf, meta, FIELD_WEIGHT_META);

    let len = 0;
    for (const [token, weight] of tf) {
      len += weight;
      df.set(token, (df.get(token) ?? 0) + 1);
    }
    docTfs.push(tf);
    docLens.push(len > 0 ? len : 1.0);
  }

  const avgdl = docLens.reduce((acc, value) => acc + value, 0) / docCount;
  const idf = new Map<string, number>();
  for (const [token, count] of df) {
    idf.set(token, Math.log(1 + (docCount - count + 0.5) / (count + 0.5)));
  }

  return {
    entries,
    docTfs,
    docLens,
    docUpdatedMs,
    avgdl,
    idf,
    missingIdf: Math.log(1 + docCount),
    maxUpdatedMs,
  };
};

/** Scores a query against a precomputed `ActivityCorpusIndex`. */
export const scoreActivityIndex = (
  query: string,
  index: ActivityCorpusIndex,
  options?: {
    readonly topK?: number | undefined;
    readonly nowMs?: number | undefined;
    readonly sinceMs?: number | undefined;
    readonly strongThreshold?: number | undefined;
    readonly grayLowThreshold?: number | undefined;
  },
): ScoreActivityResult => {
  const topK = Math.max(1, options?.topK ?? DEFAULT_TOP_K);
  const strongThreshold = options?.strongThreshold ?? STRONG_MATCH_THRESHOLD;
  const grayLowThreshold = options?.grayLowThreshold ?? GRAY_ZONE_LOW_THRESHOLD;

  const uniqueQueryTokens = Array.from(new Set(tokenizeActivityText(query)));
  if (uniqueQueryTokens.length === 0 || index.entries.length === 0) {
    return { candidates: [], topScore: 0, zone: "none" };
  }

  let queryIdfSum = 0;
  for (const token of uniqueQueryTokens) {
    queryIdfSum += index.idf.get(token) ?? index.missingIdf;
  }
  if (queryIdfSum <= 0) queryIdfSum = 1.0;

  const nowMs = options?.nowMs ?? index.maxUpdatedMs;
  const sinceMs = options?.sinceMs;

  const scored: Array<ScoredActivityCandidate> = [];
  for (let i = 0; i < index.entries.length; i += 1) {
    const updatedMs = index.docUpdatedMs[i]!;
    if (sinceMs !== undefined && updatedMs > 0 && updatedMs < sinceMs) continue;
    const entry = index.entries[i]!;
    const tf = index.docTfs[i]!;
    const dl = index.docLens[i]!;
    let bm25 = 0;
    let matchedIdf = 0;
    const matchedTerms: Array<string> = [];

    for (const token of uniqueQueryTokens) {
      const freq = tf.get(token);
      if (freq === undefined || freq <= 0) continue;
      const termIdf = index.idf.get(token) ?? 0;
      bm25 +=
        (termIdf * (freq * (BM25_K1 + 1))) /
        (freq + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / index.avgdl));
      matchedIdf += termIdf;
      matchedTerms.push(token);
    }
    if (bm25 <= 0) continue;

    const coverage = matchedIdf / queryIdfSum;
    const normBm25 = bm25 / (bm25 + BM25_SQUASH_K);
    const recency = nowMs > 0 ? recencyMultiplierFromMs(updatedMs, nowMs) : 1.0;
    const score = (BM25_BLEND_WEIGHT * normBm25 + COVERAGE_BLEND_WEIGHT * coverage) * recency;

    scored.push({
      entry,
      score: Math.round(score * 10_000) / 10_000,
      bm25: Math.round(bm25 * 1_000) / 1_000,
      coverage: Math.round(coverage * 10_000) / 10_000,
      matchedTerms,
    });
  }

  scored.sort((a, b) => b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt));
  const candidates = scored.slice(0, topK);
  const topScore = candidates[0]?.score ?? 0;
  const zone: ScoreZone =
    topScore >= strongThreshold ? "strong" : topScore >= grayLowThreshold ? "gray" : "none";

  return { candidates, topScore, zone };
};

/** Weighted BM25 + IDF-coverage scorer: strong (>=0.56), gray ([0.36,0.56)), or none (<0.36). */
export const scoreUserActivity = (
  query: string,
  entries: ReadonlyArray<UserActivityEntry>,
  options?: {
    readonly topK?: number | undefined;
    readonly nowMs?: number | undefined;
    readonly strongThreshold?: number | undefined;
    readonly grayLowThreshold?: number | undefined;
  },
): ScoreActivityResult =>
  entries.length === 0
    ? { candidates: [], topScore: 0, zone: "none" }
    : scoreActivityIndex(query, buildActivityIndex(entries), options);

export const isEntryInProgress = (entry: UserActivityEntry): boolean => {
  const status = entry.status.toLowerCase();
  return (
    status === "running" ||
    status === "starting" ||
    status === "queued" ||
    status === "preparing" ||
    status === "waiting" ||
    status === "waiting_input"
  );
};

export const isEntryCompleted = (entry: UserActivityEntry): boolean => {
  const status = entry.status.toLowerCase();
  return status === "completed" || status === "succeeded" || status === "done";
};

/** Only completed or actively running/waiting entries may suppress duplicate work; idle/failed/aborted never do. */
export const isEntryActionable = (entry: UserActivityEntry): boolean =>
  isEntryCompleted(entry) || isEntryInProgress(entry);
