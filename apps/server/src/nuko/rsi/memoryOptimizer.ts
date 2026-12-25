import {
  DEFAULT_RSI_MEMORY_POLICY,
  type RsiMemoryPolicy,
  type RsiTelemetrySummary,
} from "@t3tools/contracts/nuko/rsi";

import { clipMemoryText, factWords, isStatusLine, nearDuplicate } from "../memory/hygiene.ts";
import { evaluateMemoryScope } from "../memory/scope.ts";
import {
  detectClaimRelationship,
  hasReorderedRelationalTerms,
  tokenizeForMatching,
} from "./knowledge.ts";

export interface MemoryCandidate {
  readonly text: string;
  readonly engine: string;
  readonly memory: "own" | "shared";
  readonly stale?: boolean | undefined;
  readonly validFrom?: number | null | undefined;
  readonly confidence?: number | undefined;
  readonly ageHours?: number | undefined;
  readonly baseRank?: number | undefined;
  readonly precomputedRelevance?: number | undefined;
  readonly isCorrection?: boolean | undefined;
  readonly supersedes?: boolean | undefined;
}

export interface MemoryOptimizationStats {
  readonly inputCount: number;
  readonly selectedCount: number;
  readonly staleFiltered: number;
  readonly duplicatesFiltered: number;
  readonly lowRelevanceFiltered: number;
  readonly injectedChars: number;
  readonly avgRelevance: number;
}

export interface MemoryOptimizationResult {
  readonly selected: ReadonlyArray<MemoryCandidate>;
  /** All reconciled candidates in ranked order prior to `maxLines` and `promptBudgetChars` slicing. */
  readonly ranked?: ReadonlyArray<MemoryCandidate> | undefined;
  readonly stats: MemoryOptimizationStats;
}

export interface MemoryEvalCase {
  readonly id: string;
  readonly query: string;
  readonly candidates: ReadonlyArray<MemoryCandidate>;
  readonly expectedSubstrings: ReadonlyArray<string>;
  readonly forbiddenSubstrings: ReadonlyArray<string>;
  readonly maxTokens?: number | undefined;
}

export interface MemoryPolicyEvalResult {
  readonly score: number;
  readonly recall: number;
  readonly precision: number;
  readonly staleLeakRate: number;
  readonly duplicateRate: number;
  readonly avgInjectedChars: number;
  readonly passedCases: number;
  readonly totalCases: number;
}

export interface AdaptiveMemoryPolicyProposal {
  readonly policy: RsiMemoryPolicy;
  readonly rationale: string;
}

const DATE_SUFFIX = /\s*\((?:true from|true since|no longer true since|learned) [^)]*\)$/u;
const UNTIL_SUFFIX = /\s*\(until\s+(\d{4}-\d{2}-\d{2})\)\.?\s*$/iu;
const STATUS_CLAUSE =
  /\b(?:is|are|was|were) (?:still |now |currently )?(?:(?:running|in progress|in flight|underway|ongoing|starting|being \w+)(?=\s*(?:$|[.,;:!)]|(?:for|since|until)\b))|(?:pending|queued)(?=\s*(?:$|[.,;:!)]|(?:for|since|until)\b))|waiting(?=\s*(?:$|[.,;:!)]|(?:on|for|since|until)\b)))/iu;
const SPANISH_PROGRESS =
  /^(?:la (?:migración|transferencia) (?:sigue|está)|estado de la (?:migración|transferencia):) en curso\.?$/iu;
const TRANSIENT_JOB_PROGRESS =
  /\b(?:deploy|deployment|build|migration|sync|job|task|deletion|backfill|rollout|release|pipeline|ci|tests?|pr|run)\s+(?:(?:is|are|was|were)\s+)?(?:still\s+|now\s+|currently\s+)?(?:running|in progress|in flight|pending|queued|underway|ongoing|waiting|deploying|building|syncing|migrating|retrying)\b/iu;
const STATUS_PREFIX = /^(?:status|wip|currently|in progress)\s*:/iu;

const looksLikeTransientStatus = (text: string): boolean => {
  const body = text.replace(DATE_SUFFIX, "").replace(UNTIL_SUFFIX, "").trim();
  return (
    isStatusLine(body) ||
    STATUS_CLAUSE.test(body) ||
    SPANISH_PROGRESS.test(body) ||
    TRANSIENT_JOB_PROGRESS.test(body) ||
    STATUS_PREFIX.test(body)
  );
};

const tokenJaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) shared += 1;
  }
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
};

const computeLexicalRelevance = (
  queryTokens: ReadonlyArray<string>,
  normalizedQuery: string,
  candidateTokens: ReadonlyArray<string>,
  candidateText: string,
): number => {
  if (queryTokens.length === 0 || candidateTokens.length === 0) return 0;
  const candidateSet = new Set(candidateTokens);

  let matchedWeight = 0;
  for (const q of queryTokens) {
    if (candidateSet.has(q)) {
      matchedWeight += 1;
    } else if (q.length >= 4) {
      const prefixHit = candidateTokens.some(
        (token) => token.length >= 4 && (token.startsWith(q) || q.startsWith(token)),
      );
      if (prefixHit) matchedWeight += 0.8;
    }
  }

  if (matchedWeight === 0) return 0;

  // Blend full-query coverage with capped-facet coverage so multi-topic queries do not drop
  // high-signal memories covering one specific facet, while 0-match noise still scores 0.
  const fullCoverage = matchedWeight / queryTokens.length;
  const facetCoverage = matchedWeight / Math.min(queryTokens.length, 4);
  const coverage = Math.min(1, 0.45 * fullCoverage + 0.55 * facetCoverage);
  const phraseBonus =
    queryTokens.length >= 2 &&
    normalizedQuery.length >= 4 &&
    candidateText.toLowerCase().includes(normalizedQuery)
      ? 0.1
      : 0;

  return Math.min(1, coverage + phraseBonus);
};

const SEMANTIC_ENGINES = new Set(["hindsight", "graphiti"]);
const RRF_K = 10;
const MAX_ZERO_LEXICAL_SEMANTIC_SURVIVORS = 2;
const CORRECTION_OR_SUPERSESSION_CUE =
  /\b(?:instead of|no longer|switched (?:from|to)|moved (?:from|to)|replaced (?:with|by)|supersed(?:ed|es|ing)|stop using|do not use|don't use|never use|use [a-z0-9@._-]+ instead)\b/iu;

const isSemanticEngine = (engine: string): boolean => SEMANTIC_ENGINES.has(engine.toLowerCase());

/**
 * Semantic rank prior for embedding/graph retrieval engines (Hindsight, Graphiti).
 * Top-ranked hits (rank 0..1) survive the default minRelevanceScore floor even with zero
 * lexical token overlap (capped overall by `MAX_ZERO_LEXICAL_SEMANTIC_SURVIVORS`), while
 * lower-ranked zero-overlap noise still falls below the floor.
 */
const computeSemanticRankPrior = (engine: string, rankIndex: number): number => {
  if (!isSemanticEngine(engine)) return 0;
  return 0.55 / (2.3 + Math.max(0, rankIndex));
};

const isProtectedCorrectionOrSupersession = (
  candidate: MemoryCandidate,
  rankIndex: number,
  lexicalRelevance: number,
  query: string,
  hasMeaningfulQuery: boolean,
): boolean => {
  if (candidate.isCorrection === true || candidate.supersedes === true) return true;
  const engine = candidate.engine.toLowerCase();
  if (!SEMANTIC_ENGINES.has(engine) && engine !== "knowledge") return false;
  if (hasMeaningfulQuery && evaluateMemoryScope(candidate.text, query).status === "out_of_scope") {
    return false;
  }
  // Cue-based protection requires positive query relevance; zero-overlap contradictions are
  // rescued separately in the contradiction-rescue pass against eligible claims.
  if (
    rankIndex <= 4 &&
    lexicalRelevance > 0 &&
    CORRECTION_OR_SUPERSESSION_CUE.test(candidate.text)
  ) {
    return true;
  }
  return false;
};

interface PreliminaryCandidate {
  readonly candidate: MemoryCandidate;
  readonly tokens: ReadonlySet<string>;
  readonly lexicalRelevance: number;
  readonly semanticPrior: number;
  readonly fusedRelevance: number;
  readonly recencyScore: number;
  readonly confidenceScore: number;
  readonly rankIndex: number;
  readonly ageHours: number | undefined;
  readonly originalIndex: number;
  readonly isProtected: boolean;
}

interface ScoredCandidate {
  readonly candidate: MemoryCandidate;
  readonly tokens: ReadonlySet<string>;
  readonly lexicalRelevance: number;
  readonly fusedRelevance: number;
  readonly recencyScore: number;
  readonly confidenceScore: number;
  readonly score: number;
  readonly ageHours: number | undefined;
  readonly originalIndex: number;
  readonly isProtected: boolean;
}

const prefersContradictingCandidate = (
  incoming: ScoredCandidate,
  existing: ScoredCandidate,
  stalenessWindowHours: number,
): boolean => {
  if (incoming.ageHours !== undefined && existing.ageHours !== undefined) {
    if (incoming.ageHours < existing.ageHours - 0.01) return true;
    if (existing.ageHours < incoming.ageHours - 0.01) return false;
  } else if (incoming.ageHours !== undefined && existing.ageHours === undefined) {
    if (incoming.ageHours <= stalenessWindowHours) return true;
  } else if (incoming.ageHours === undefined && existing.ageHours !== undefined) {
    if (existing.ageHours <= stalenessWindowHours) return false;
  }

  if (incoming.confidenceScore > existing.confidenceScore + 0.01) return true;
  if (existing.confidenceScore > incoming.confidenceScore + 0.01) return false;
  return incoming.score > existing.score;
};

const prefersDuplicateCandidate = (
  incoming: ScoredCandidate,
  existing: ScoredCandidate,
): boolean => {
  if (incoming.score > existing.score + 0.02) return true;
  if (existing.score > incoming.score + 0.02) return false;
  if (incoming.ageHours !== undefined && existing.ageHours !== undefined) {
    if (incoming.ageHours < existing.ageHours - 0.01) return true;
    if (existing.ageHours < incoming.ageHours - 0.01) return false;
  }
  return incoming.confidenceScore > existing.confidenceScore + 0.01;
};

const compareScoredCandidates = (left: ScoredCandidate, right: ScoredCandidate): number => {
  if (right.score !== left.score) return right.score - left.score;
  if (right.fusedRelevance !== left.fusedRelevance) {
    return right.fusedRelevance - left.fusedRelevance;
  }
  if (
    left.ageHours !== undefined &&
    right.ageHours !== undefined &&
    left.ageHours !== right.ageHours
  ) {
    return left.ageHours - right.ageHours;
  }
  if (right.confidenceScore !== left.confidenceScore) {
    return right.confidenceScore - left.confidenceScore;
  }
  return left.originalIndex - right.originalIndex;
};

export const isStaleCandidate = (candidate: MemoryCandidate, policy: RsiMemoryPolicy): boolean => {
  if (candidate.stale === true) return true;
  if (
    candidate.ageHours !== undefined &&
    candidate.ageHours > policy.stalenessWindowHours &&
    looksLikeTransientStatus(candidate.text)
  ) {
    return true;
  }
  return false;
};

/**
 * Ranks, filters, deduplicates, and reconciles recalled memory candidates under an `RsiMemoryPolicy`.
 * Uses Hybrid Reciprocal Rank Fusion (RRF) combining engine semantic rank and lexical coverage so
 * top semantic hits with zero lexical overlap and contradicting/superseding claims are preserved.
 */
export function rankAndReconcileMemories(input: {
  readonly query: string;
  readonly matches: ReadonlyArray<MemoryCandidate>;
  readonly policy?: RsiMemoryPolicy | undefined;
}): MemoryOptimizationResult {
  const policy = input.policy ?? DEFAULT_RSI_MEMORY_POLICY;
  const queryTokens = [...new Set(tokenizeForMatching(input.query))];
  const normalizedQuery = input.query.trim().toLowerCase().replace(/\s+/gu, " ");
  const hasMeaningfulQuery = queryTokens.length > 0;

  let staleFiltered = 0;
  let duplicatesFiltered = 0;
  let lowRelevanceFiltered = 0;

  const windowHours = Math.max(1, policy.stalenessWindowHours);
  const eligible: PreliminaryCandidate[] = [];
  const zeroLexicalSemanticPool: PreliminaryCandidate[] = [];
  const deferred: PreliminaryCandidate[] = [];

  for (let index = 0; index < input.matches.length; index += 1) {
    const candidate = input.matches[index]!;
    if (candidate.text.trim() === "") {
      lowRelevanceFiltered += 1;
      continue;
    }

    if (isStaleCandidate(candidate, policy)) {
      staleFiltered += 1;
      continue;
    }

    const candidateTokens = tokenizeForMatching(candidate.text);
    const computedLexical = hasMeaningfulQuery
      ? computeLexicalRelevance(queryTokens, normalizedQuery, candidateTokens, candidate.text)
      : 0.5;
    const precomputed =
      hasMeaningfulQuery &&
      candidate.precomputedRelevance !== undefined &&
      Number.isFinite(candidate.precomputedRelevance)
        ? Math.min(1, Math.max(0, candidate.precomputedRelevance))
        : 0;
    const lexicalRelevance = Math.max(computedLexical, precomputed);
    const rankIndex =
      candidate.baseRank !== undefined && Number.isFinite(candidate.baseRank)
        ? Math.max(0, candidate.baseRank)
        : index;
    const semanticPrior = hasMeaningfulQuery
      ? computeSemanticRankPrior(candidate.engine, rankIndex)
      : 0;
    const fusedRelevance = Math.min(1, lexicalRelevance + semanticPrior);
    const isProtected = isProtectedCorrectionOrSupersession(
      candidate,
      rankIndex,
      lexicalRelevance,
      input.query,
      hasMeaningfulQuery,
    );

    const ageHours =
      candidate.ageHours !== undefined && Number.isFinite(candidate.ageHours)
        ? Math.max(0, candidate.ageHours)
        : undefined;
    const recencyScore = ageHours === undefined ? 0.65 : Math.exp(-ageHours / windowHours);
    const confidenceScore =
      candidate.confidence !== undefined && Number.isFinite(candidate.confidence)
        ? Math.min(1, Math.max(0, candidate.confidence))
        : 0.75;
    const dedupTokens = new Set([...factWords(candidate.text), ...candidateTokens]);

    const prelim: PreliminaryCandidate = {
      candidate,
      tokens: dedupTokens,
      lexicalRelevance,
      semanticPrior,
      fusedRelevance,
      recencyScore,
      confidenceScore,
      rankIndex,
      ageHours,
      originalIndex: index,
      isProtected,
    };

    if (!hasMeaningfulQuery || policy.minRelevanceScore <= 0 || isProtected) {
      eligible.push(prelim);
    } else if (lexicalRelevance > 0 && fusedRelevance >= policy.minRelevanceScore) {
      eligible.push(prelim);
    } else if (lexicalRelevance === 0 && fusedRelevance >= policy.minRelevanceScore) {
      zeroLexicalSemanticPool.push(prelim);
    } else {
      deferred.push(prelim);
    }
  }

  // Cap zero-lexical-overlap semantic survivors across all groups so multi-group noise cannot
  // flood the prompt; overflow candidates remain in `deferred` for contradiction rescue.
  if (zeroLexicalSemanticPool.length > 0) {
    zeroLexicalSemanticPool.sort(
      (a, b) =>
        a.rankIndex - b.rankIndex ||
        b.confidenceScore - a.confidenceScore ||
        b.recencyScore - a.recencyScore ||
        a.originalIndex - b.originalIndex,
    );
    for (let i = 0; i < zeroLexicalSemanticPool.length; i += 1) {
      const item = zeroLexicalSemanticPool[i]!;
      if (i < MAX_ZERO_LEXICAL_SEMANTIC_SURVIVORS) {
        eligible.push(item);
      } else {
        deferred.push(item);
      }
    }
  }

  // Rescue any deferred candidate that contradicts an eligible candidate so fresher superseding
  // facts are never dropped before contradiction reconciliation runs.
  for (const item of deferred) {
    const contradictsEligible = eligible.some(
      (survivor) =>
        detectClaimRelationship(survivor.candidate.text, item.candidate.text) === "contradiction",
    );
    if (contradictsEligible) {
      eligible.push({ ...item, isProtected: true });
    } else {
      lowRelevanceFiltered += 1;
    }
  }

  // Build lexical ranking across eligible lexical matches for Reciprocal Rank Fusion.
  const lexicalRankByIndex = new Map<number, number>();
  eligible
    .filter((item) => item.lexicalRelevance > 0)
    .toSorted(
      (a, b) => b.lexicalRelevance - a.lexicalRelevance || a.originalIndex - b.originalIndex,
    )
    .forEach((item, rank) => {
      lexicalRankByIndex.set(item.originalIndex, rank);
    });

  const lexicalWeight = 0.65;
  const rrfWeight = 0.5;
  const weightSum = lexicalWeight + rrfWeight + policy.recencyWeight + policy.confidenceWeight;
  const maxRrf = 2 / RRF_K;

  const scored: ScoredCandidate[] = eligible.map((item) => {
    const engineLower = item.candidate.engine.toLowerCase();
    const rrfSemantic = SEMANTIC_ENGINES.has(engineLower)
      ? 1 / (RRF_K + item.rankIndex)
      : engineLower === "knowledge"
        ? 0.5 / (RRF_K + item.rankIndex)
        : 0;
    const lexicalRank = lexicalRankByIndex.get(item.originalIndex);
    const rrfLexical = lexicalRank !== undefined ? 1 / (RRF_K + lexicalRank) : 0;
    const rrfNormalized = Math.min(1, (rrfSemantic + rrfLexical) / maxRrf);
    const protectedBonus = item.isProtected ? 0.08 : 0;

    const score =
      (item.lexicalRelevance * lexicalWeight +
        rrfNormalized * rrfWeight +
        item.recencyScore * policy.recencyWeight +
        item.confidenceScore * policy.confidenceWeight +
        protectedBonus) /
      weightSum;

    return {
      candidate: item.candidate,
      tokens: item.tokens,
      lexicalRelevance: item.lexicalRelevance,
      fusedRelevance: item.fusedRelevance,
      recencyScore: item.recencyScore,
      confidenceScore: item.confidenceScore,
      score,
      ageHours: item.ageHours,
      originalIndex: item.originalIndex,
      isProtected: item.isProtected,
    };
  });

  scored.sort(compareScoredCandidates);

  const reconciled: ScoredCandidate[] = [];
  for (const item of scored) {
    // Reconcile against EVERY accepted claim that contradicts `item` so conflicting instructions
    // never survive side-by-side when a fresher or rescued claim supersedes multiple older claims.
    const contradictingIndices: number[] = [];
    let defeatedByExisting = false;
    for (let i = 0; i < reconciled.length; i += 1) {
      const existing = reconciled[i]!;
      if (
        detectClaimRelationship(existing.candidate.text, item.candidate.text) === "contradiction"
      ) {
        if (!prefersContradictingCandidate(item, existing, windowHours)) {
          defeatedByExisting = true;
          break;
        }
        contradictingIndices.push(i);
      }
    }
    if (defeatedByExisting) {
      staleFiltered += 1;
      continue;
    }
    if (contradictingIndices.length > 0) {
      for (let k = contradictingIndices.length - 1; k >= 0; k -= 1) {
        reconciled.splice(contradictingIndices[k]!, 1);
        staleFiltered += 1;
      }
    }

    let duplicateHandled = false;
    for (let i = 0; i < reconciled.length; i += 1) {
      const existing = reconciled[i]!;
      const relationship = detectClaimRelationship(existing.candidate.text, item.candidate.text);
      const isDup =
        relationship === "duplicate" ||
        nearDuplicate(existing.candidate.text, item.candidate.text) ||
        (!hasReorderedRelationalTerms(existing.candidate.text, item.candidate.text) &&
          tokenJaccard(existing.tokens, item.tokens) >= policy.dedupThreshold);

      if (isDup) {
        if (prefersDuplicateCandidate(item, existing)) {
          reconciled[i] = item;
        }
        duplicatesFiltered += 1;
        duplicateHandled = true;
        break;
      }
    }

    if (!duplicateHandled) {
      reconciled.push(item);
    }
  }

  // Enforce the zero-lexical-overlap survivor cap AFTER contradiction rescue and reconciliation,
  // preserving rescued contradiction winners and protected corrections ahead of unrelated hits.
  if (hasMeaningfulQuery && policy.minRelevanceScore > 0) {
    const zeroOverlap = reconciled.filter((item) => item.lexicalRelevance === 0);
    if (zeroOverlap.length > MAX_ZERO_LEXICAL_SEMANTIC_SURVIVORS) {
      const keepZeroOverlap = new Set(
        zeroOverlap
          .toSorted(
            (a, b) =>
              (a.isProtected ? 0 : 1) - (b.isProtected ? 0 : 1) || compareScoredCandidates(a, b),
          )
          .slice(0, MAX_ZERO_LEXICAL_SEMANTIC_SURVIVORS),
      );
      for (let i = reconciled.length - 1; i >= 0; i -= 1) {
        const item = reconciled[i]!;
        if (item.lexicalRelevance === 0 && !keepZeroOverlap.has(item)) {
          reconciled.splice(i, 1);
          lowRelevanceFiltered += 1;
        }
      }
    }
  }

  reconciled.sort(compareScoredCandidates);

  const selectedItems: ScoredCandidate[] = [];
  let injectedChars = 0;
  for (const item of reconciled) {
    if (selectedItems.length >= policy.maxLines) break;
    // Live recall clips each injected memory line to 380 chars; budget against that clipped size.
    const textLen = clipMemoryText(item.candidate.text, 380).length;
    if (injectedChars + textLen > policy.promptBudgetChars) continue;
    selectedItems.push(item);
    injectedChars += textLen;
  }

  const avgRelevance =
    selectedItems.length === 0
      ? 0
      : Math.round(
          (selectedItems.reduce((sum, item) => sum + item.fusedRelevance, 0) /
            selectedItems.length) *
            10_000,
        ) / 10_000;

  return {
    selected: selectedItems.map((item) => item.candidate),
    ranked: reconciled.map((item) => item.candidate),
    stats: {
      inputCount: input.matches.length,
      selectedCount: selectedItems.length,
      staleFiltered,
      duplicatesFiltered,
      lowRelevanceFiltered,
      injectedChars,
      avgRelevance,
    },
  };
}

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

/**
 * Evaluates an `RsiMemoryPolicy` across labeled recall eval cases (recall, precision,
 * stale/forbidden leak rate, duplicate rate, injected budget, and composite score).
 */
export function evaluateMemoryPolicy(
  cases: ReadonlyArray<MemoryEvalCase>,
  policy: RsiMemoryPolicy,
): MemoryPolicyEvalResult {
  if (cases.length === 0) {
    return {
      score: 0,
      recall: 0,
      precision: 0,
      staleLeakRate: 0,
      duplicateRate: 0,
      avgInjectedChars: 0,
      passedCases: 0,
      totalCases: 0,
    };
  }

  let recallSum = 0;
  let precisionSum = 0;
  let staleLeakSum = 0;
  let duplicateRateSum = 0;
  let injectedCharsSum = 0;
  let tokenOverruns = 0;
  let passedCases = 0;

  for (const evalCase of cases) {
    const result = rankAndReconcileMemories({
      query: evalCase.query,
      matches: evalCase.candidates,
      policy,
    });
    const selectedTexts = result.selected.map((item) => item.text.toLowerCase());

    const expectedHits = evalCase.expectedSubstrings.filter((sub) =>
      selectedTexts.some((text) => text.includes(sub.toLowerCase())),
    ).length;
    const caseRecall =
      evalCase.expectedSubstrings.length === 0
        ? 1
        : expectedHits / evalCase.expectedSubstrings.length;

    const leakedForbidden = evalCase.forbiddenSubstrings.filter((sub) =>
      selectedTexts.some((text) => text.includes(sub.toLowerCase())),
    ).length;
    const leakedStaleItem = result.selected.some((item) => isStaleCandidate(item, policy));
    const caseLeakRate =
      evalCase.forbiddenSubstrings.length > 0
        ? Math.min(
            1,
            (leakedForbidden + (leakedStaleItem ? 1 : 0)) / evalCase.forbiddenSubstrings.length,
          )
        : leakedStaleItem
          ? 1
          : 0;

    let usefulSelected = 0;
    for (const item of result.selected) {
      const lower = item.text.toLowerCase();
      const hitsForbidden = evalCase.forbiddenSubstrings.some((sub) =>
        lower.includes(sub.toLowerCase()),
      );
      if (hitsForbidden || isStaleCandidate(item, policy)) continue;
      if (evalCase.expectedSubstrings.length === 0) {
        usefulSelected += 1;
      } else if (evalCase.expectedSubstrings.some((sub) => lower.includes(sub.toLowerCase()))) {
        usefulSelected += 1;
      }
    }
    const casePrecision =
      result.selected.length === 0
        ? evalCase.expectedSubstrings.length === 0
          ? 1
          : 0
        : usefulSelected / result.selected.length;

    let duplicateSelected = 0;
    for (let i = 0; i < result.selected.length; i += 1) {
      const left = result.selected[i]!;
      const leftTokens = new Set([...factWords(left.text), ...tokenizeForMatching(left.text)]);
      let isDupOfEarlier = false;
      for (let j = 0; j < i; j += 1) {
        const right = result.selected[j]!;
        const rel = detectClaimRelationship(right.text, left.text);
        if (rel === "contradiction") continue;
        const rightTokens = new Set([...factWords(right.text), ...tokenizeForMatching(right.text)]);
        if (
          rel === "duplicate" ||
          nearDuplicate(right.text, left.text) ||
          tokenJaccard(leftTokens, rightTokens) >= 0.72
        ) {
          isDupOfEarlier = true;
          break;
        }
      }
      if (isDupOfEarlier) duplicateSelected += 1;
    }
    const caseDuplicateRate =
      result.selected.length <= 1 ? 0 : duplicateSelected / result.selected.length;

    const approxTokens = Math.ceil(result.stats.injectedChars / 4);
    const withinTokenBudget =
      evalCase.maxTokens === undefined || approxTokens <= evalCase.maxTokens;
    if (!withinTokenBudget) tokenOverruns += 1;

    if (
      caseRecall === 1 &&
      leakedForbidden === 0 &&
      !leakedStaleItem &&
      duplicateSelected === 0 &&
      withinTokenBudget
    ) {
      passedCases += 1;
    }

    recallSum += caseRecall;
    precisionSum += casePrecision;
    staleLeakSum += caseLeakRate;
    duplicateRateSum += caseDuplicateRate;
    injectedCharsSum += result.stats.injectedChars;
  }

  const totalCases = cases.length;
  const recall = recallSum / totalCases;
  const precision = precisionSum / totalCases;
  const staleLeakRate = staleLeakSum / totalCases;
  const duplicateRate = duplicateRateSum / totalCases;
  const avgInjectedChars = Math.round(injectedCharsSum / totalCases);
  const tokenOverrunRate = tokenOverruns / totalCases;

  const f1 = recall + precision === 0 ? 0 : (2 * recall * precision) / (recall + precision);
  const baseQuality = 0.5 * recall + 0.3 * precision + 0.2 * f1;
  const score = Math.min(
    1,
    Math.max(
      0,
      baseQuality *
        (1 - 0.5 * staleLeakRate) *
        (1 - 0.25 * duplicateRate) *
        (1 - 0.25 * tokenOverrunRate),
    ),
  );

  return {
    score: round4(score),
    recall: round4(recall),
    precision: round4(precision),
    staleLeakRate: round4(staleLeakRate),
    duplicateRate: round4(duplicateRate),
    avgInjectedChars,
    passedCases,
    totalCases,
  };
}

const clampInt = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.round(value)));

const clampFloat = (value: number, min: number, max: number): number =>
  Math.round(Math.min(max, Math.max(min, value)) * 100) / 100;

const policiesEqual = (a: RsiMemoryPolicy, b: RsiMemoryPolicy): boolean =>
  a.promptBudgetChars === b.promptBudgetChars &&
  a.aboutOwnerBudgetChars === b.aboutOwnerBudgetChars &&
  a.maxLines === b.maxLines &&
  a.minRelevanceScore === b.minRelevanceScore &&
  a.recencyWeight === b.recencyWeight &&
  a.confidenceWeight === b.confidenceWeight &&
  a.stalenessWindowHours === b.stalenessWindowHours &&
  a.dedupThreshold === b.dedupThreshold &&
  a.skipTrivialQueries === b.skipTrivialQueries;

/**
 * Proposes a bounded, schema-valid candidate `RsiMemoryPolicy` based on recent telemetry,
 * or returns `null` when telemetry is sparse or the current policy is already well-tuned.
 */
export function proposeAdaptiveMemoryPolicy(
  current: RsiMemoryPolicy,
  telemetry: RsiTelemetrySummary,
): AdaptiveMemoryPolicyProposal | null {
  if (telemetry.totalTurns < 3) return null;

  const budgetUtilization =
    current.promptBudgetChars > 0
      ? telemetry.recallAvgInjectedChars / current.promptBudgetChars
      : 0;
  const recallCoverage =
    telemetry.totalTurns > 0 ? telemetry.recallCount / telemetry.totalTurns : 0;
  const stalePerRecall =
    telemetry.recallCount > 0 ? telemetry.recallStaleFiltered / telemetry.recallCount : 0;
  const dupsPerRecall =
    telemetry.recallCount > 0 ? telemetry.recallDuplicatesFiltered / telemetry.recallCount : 0;
  const compactionRate =
    telemetry.totalTurns > 0 ? telemetry.compactionCount / telemetry.totalTurns : 0;

  let promptBudgetChars = current.promptBudgetChars;
  let aboutOwnerBudgetChars = current.aboutOwnerBudgetChars;
  let maxLines = current.maxLines;
  let minRelevanceScore = current.minRelevanceScore;
  let recencyWeight = current.recencyWeight;
  const confidenceWeight = current.confidenceWeight;
  let stalenessWindowHours = current.stalenessWindowHours;
  let dedupThreshold = current.dedupThreshold;
  const skipTrivialQueries = current.skipTrivialQueries;

  const reasons: string[] = [];

  const highPromptBloat =
    telemetry.recallCount >= 3 &&
    (budgetUtilization >= 0.82 || compactionRate >= 0.25) &&
    (stalePerRecall >= 0.5 ||
      dupsPerRecall >= 0.5 ||
      budgetUtilization >= 0.9 ||
      compactionRate >= 0.25);

  if (highPromptBloat) {
    promptBudgetChars = clampInt(Math.round(current.promptBudgetChars * 0.88), 400, 3_200);
    if (budgetUtilization >= 0.9 && current.aboutOwnerBudgetChars > 400) {
      aboutOwnerBudgetChars = clampInt(Math.round(current.aboutOwnerBudgetChars * 0.9), 200, 1_600);
    }
    minRelevanceScore = clampFloat(current.minRelevanceScore + 0.05, 0, 0.65);
    if (budgetUtilization >= 0.9 && current.maxLines > 4) {
      maxLines = clampInt(current.maxLines - 2, 2, 30);
    }
    reasons.push(
      `tightened recall budget/relevance due to high utilization (${Math.round(budgetUtilization * 100)}%) and filter/compaction pressure`,
    );
  }

  if (telemetry.recallCount >= 3 && stalePerRecall >= 0.8) {
    stalenessWindowHours = clampInt(Math.round(current.stalenessWindowHours * 0.8), 4, 720);
    recencyWeight = clampFloat(current.recencyWeight + 0.05, 0, 0.75);
    reasons.push(
      `reduced staleness window and boosted recency weight due to stale recall churn (${stalePerRecall.toFixed(1)}/recall)`,
    );
  }

  if (telemetry.recallCount >= 3 && dupsPerRecall >= 0.8) {
    dedupThreshold = clampFloat(current.dedupThreshold - 0.04, 0.52, 0.98);
    reasons.push(
      `lowered dedup threshold to suppress recurring near-duplicates (${dupsPerRecall.toFixed(1)}/recall)`,
    );
  }

  const lowRecallCoverage =
    !highPromptBloat &&
    compactionRate < 0.15 &&
    telemetry.totalTurns >= 5 &&
    (recallCoverage < 0.25 ||
      (telemetry.recallCount > 0 &&
        telemetry.recallAvgInjectedChars < Math.min(240, current.promptBudgetChars * 0.18)));

  if (lowRecallCoverage) {
    minRelevanceScore = clampFloat(current.minRelevanceScore - 0.05, 0.05, 1);
    maxLines = clampInt(current.maxLines + 2, 2, 20);
    if (current.promptBudgetChars < 1_600) {
      promptBudgetChars = clampInt(current.promptBudgetChars + 160, 400, 2_400);
    }
    reasons.push(
      `relaxed relevance threshold and expanded recall capacity due to low recall coverage (${Math.round(recallCoverage * 100)}% turns, ${telemetry.recallAvgInjectedChars} avg chars)`,
    );
  }

  if (reasons.length === 0) return null;

  const candidate: RsiMemoryPolicy = {
    promptBudgetChars,
    aboutOwnerBudgetChars,
    maxLines,
    minRelevanceScore,
    recencyWeight,
    confidenceWeight,
    stalenessWindowHours,
    dedupThreshold,
    skipTrivialQueries,
  };

  if (policiesEqual(current, candidate)) return null;

  return {
    policy: candidate,
    rationale: reasons.join("; "),
  };
}
