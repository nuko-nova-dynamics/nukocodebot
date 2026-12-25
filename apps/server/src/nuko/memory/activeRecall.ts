import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { searchKnowledgeScored, tokenizeForMatching } from "../rsi/knowledge.ts";
import { searchBotHistory } from "./HistorySearchService.ts";
import {
  detectOutboundCommunicationContext,
  evaluateContextualIntegrity,
} from "./contextualIntegrity.ts";
import {
  isClaimSuppressedByControlRules,
  loadActiveControlRulesReadOnly,
  type MemoryControlRule,
} from "./controlRules.ts";
import { factWords, sameFact } from "./hygiene.ts";
import { evaluateMemoryScope } from "./scope.ts";
import { holdsSecret, maskSecretsIn } from "./secrets.ts";

/**
 * Two-Lane Recall: zero-LLM Lane 1 (PrefEval trigger prefilter, semantic dedup, uncertainty gate)
 * and timeout-bounded Lane 2 active escalation for complex temporal/causal/multi-hop queries.
 */

export interface TriggeredDirectiveItem {
  readonly id: string;
  readonly source: "preference" | "note" | "recipe";
  readonly triggers: ReadonlyArray<string>;
  readonly directive: string;
}

export interface PrefEvalMatchResult {
  readonly items: ReadonlyArray<TriggeredDirectiveItem>;
  readonly block: string | null;
}

export interface RecallUncertaintyAssessment {
  readonly uncertain: boolean;
  readonly reason: string;
  readonly maxConfidence: number;
  readonly residualScore: number;
  readonly missingFacets: ReadonlyArray<string>;
}

export interface ComplexRecallIntent {
  readonly isComplex: boolean;
  readonly kind: "temporal" | "causal" | "multi_hop" | "historical" | "none";
  readonly facets: ReadonlyArray<string>;
}

export interface ActiveRecallLane2Match {
  readonly source: "knowledge" | "history" | "kg" | "note" | "synthesizer";
  readonly text: string;
  readonly citation: string;
  readonly confidence: number;
}

export interface ActiveRecallLane2Result {
  readonly escalated: boolean;
  readonly timedOut: boolean;
  readonly intent: ComplexRecallIntent;
  readonly residualBefore: number;
  readonly matches: ReadonlyArray<ActiveRecallLane2Match>;
  readonly block: string | null;
}

export type ActiveRecallSynthesizer = (input: {
  readonly query: string;
  readonly missingFacets: ReadonlyArray<string>;
  readonly evidence: ReadonlyArray<ActiveRecallLane2Match>;
}) => Effect.Effect<string | null>;

const MAX_PREFEVAL_DIRECTIVES = 3;
const MAX_PREFEVAL_BLOCK_CHARS = 720;
const MAX_LANE2_BLOCK_CHARS = 1_200;
const DEFAULT_LANE2_TIMEOUT_MS = 3_000;

const normalizeForTriggerMatch = (text: string): string =>
  text.normalize("NFC").replace(/[’‘]/gu, "'").replace(/\s+/gu, " ").trim().toLowerCase();

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// Unicode spaced/unspaced script boundary logic.
const UNSPACED_SCRIPTS =
  "\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Thai}\\p{scx=Lao}\\p{scx=Khmer}\\p{scx=Myanmar}";
const UNSPACED_SCRIPT_START = new RegExp(`^[${UNSPACED_SCRIPTS}]`, "u");
const UNSPACED_SCRIPT_END = new RegExp(`[${UNSPACED_SCRIPTS}]$`, "u");
const SPACED_WORD_CHAR = `(?:(?![${UNSPACED_SCRIPTS}])[\\p{L}\\p{N}\\p{M}])`;

/** Unicode boundary-aware trigger phrase matcher. */
export function triggerPhraseMatchesText(text: string, rawTrigger: string): boolean {
  const normalizedText = normalizeForTriggerMatch(text);
  const trigger = normalizeForTriggerMatch(rawTrigger);
  if (normalizedText === "" || trigger === "") return false;
  const startsWord = /^[\p{L}\p{N}\p{M}]/u.test(trigger) && !UNSPACED_SCRIPT_START.test(trigger);
  const endsWord = /[\p{L}\p{N}\p{M}]$/u.test(trigger) && !UNSPACED_SCRIPT_END.test(trigger);
  const pattern = `${startsWord ? `(?<!${SPACED_WORD_CHAR})` : ""}${escapeRegex(trigger)}${
    endsWord ? `(?!${SPACED_WORD_CHAR})` : ""
  }`;
  return new RegExp(pattern, "u").test(normalizedText);
}

const INLINE_TRIGGER_COMMENT_RE = /<!--\s*triggers?\s*:\s*([^>]+?)\s*-->/iu;
const INLINE_TRIGGER_BRACKET_RE = /\[triggers?\s*:\s*([^\]]+?)\]/iu;
const IMPERATIVE_WHEN_RE =
  /^(?:[-*•]\s*)?(?:use\s+when|when|whenever|if\s+(?:working\s+on|handling|touching|deploying))\s+([^:.,;\n]{3,60})[:,-]\s*(.+)$/iu;

/**
 * Extracts triggerable imperative directives from `preferences.md` text so PrefEval recall
 * refreshes at most 3 relevant rules adjacent to the user turn without altering the system prefix.
 */
function extractDirectivesFromPreferences(
  preferencesText: string,
): ReadonlyArray<TriggeredDirectiveItem> {
  if (preferencesText.trim() === "") return [];
  const items: TriggeredDirectiveItem[] = [];
  const lines = preferencesText.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!.trim();
    if (rawLine === "" || rawLine.startsWith("#") || holdsSecret(rawLine)) continue;

    let triggers: string[] = [];
    let cleaned = rawLine;

    const commentMatch = INLINE_TRIGGER_COMMENT_RE.exec(cleaned);
    if (commentMatch !== null) {
      triggers.push(
        ...commentMatch[1]!
          .split(/[,;]+/u)
          .map((t) => t.trim())
          .filter((t) => t.length >= 2),
      );
      cleaned = cleaned.replace(INLINE_TRIGGER_COMMENT_RE, "").trim();
    }
    const bracketMatch = INLINE_TRIGGER_BRACKET_RE.exec(cleaned);
    if (bracketMatch !== null) {
      triggers.push(
        ...bracketMatch[1]!
          .split(/[,;]+/u)
          .map((t) => t.trim())
          .filter((t) => t.length >= 2),
      );
      cleaned = cleaned.replace(INLINE_TRIGGER_BRACKET_RE, "").trim();
    }
    if (triggers.length === 0) {
      const whenMatch = IMPERATIVE_WHEN_RE.exec(cleaned);
      if (whenMatch !== null) {
        const triggerPhrase = whenMatch[1]!.trim();
        const phraseWords = triggerPhrase.split(/\s+/u).filter((w) => w.length >= 3);
        triggers = [triggerPhrase, ...phraseWords.slice(0, 3)];
      }
    }

    if (triggers.length === 0) continue;
    const directive = cleaned
      .replace(/^[-*•]\s*/u, "")
      .trim()
      .slice(0, 220);
    if (directive === "") continue;
    items.push({
      id: `pref-${i + 1}`,
      source: "preference",
      triggers: [...new Set(triggers)],
      directive,
    });
  }
  return items;
}

/**
 * PrefEval Trigger-Phrase Prefilter: selects up to 3 compact imperative directives or 1-line
 * recipe/note pointers whose triggers match `query`, formatted for turn-adjacent injection.
 */
export function matchPrefEvalDirectives(input: {
  readonly query: string;
  readonly preferencesText?: string | undefined;
  readonly noteTriggers?:
    | ReadonlyArray<{
        readonly slug: string;
        readonly title: string;
        readonly summary: string;
        readonly triggers?: ReadonlyArray<string> | undefined;
        readonly aliases?: ReadonlyArray<string> | undefined;
      }>
    | undefined;
  readonly recipePointers?:
    | ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly triggerKeywords: ReadonlyArray<string>;
        readonly summary?: string | undefined;
      }>
    | undefined;
  readonly maxItems?: number | undefined;
}): PrefEvalMatchResult {
  if (input.query.trim() === "") return { items: [], block: null };
  const cap = Math.max(
    1,
    Math.min(MAX_PREFEVAL_DIRECTIVES, input.maxItems ?? MAX_PREFEVAL_DIRECTIVES),
  );
  const candidates: Array<TriggeredDirectiveItem & { readonly score: number }> = [];

  const prefDirectives =
    input.preferencesText === undefined
      ? []
      : extractDirectivesFromPreferences(input.preferencesText);

  for (const item of prefDirectives) {
    const matched = item.triggers.filter((t) => triggerPhraseMatchesText(input.query, t));
    if (matched.length > 0) {
      candidates.push({ ...item, score: 3 + matched.length });
    }
  }

  for (const note of input.noteTriggers ?? []) {
    const allTriggers = [...(note.triggers ?? []), ...(note.aliases ?? [])];
    if (allTriggers.length === 0) continue;
    const matched = allTriggers.filter((t) => triggerPhraseMatchesText(input.query, t));
    if (matched.length > 0 && !holdsSecret(note.summary)) {
      candidates.push({
        id: `note-${note.slug}`,
        source: "note",
        triggers: allTriggers,
        directive: `Note \`${note.slug}\` (${note.title}): ${note.summary}`.slice(0, 220),
        score: 2 + matched.length,
      });
    }
  }

  for (const recipe of input.recipePointers ?? []) {
    const matched = recipe.triggerKeywords.filter((t) => triggerPhraseMatchesText(input.query, t));
    if (matched.length > 0) {
      const hint = recipe.summary?.trim() ? `: ${recipe.summary.trim()}` : "";
      candidates.push({
        id: `recipe-${recipe.id}`,
        source: "recipe",
        triggers: recipe.triggerKeywords,
        directive: `Recipe \`${recipe.name}\` (${recipe.id})${hint}`.slice(0, 220),
        score: 2 + matched.length,
      });
    }
  }

  if (candidates.length === 0) return { items: [], block: null };

  const picked: TriggeredDirectiveItem[] = [];
  const seenText = new Set<string>();
  for (const item of candidates.toSorted((a, b) => b.score - a.score)) {
    const key = item.directive.toLowerCase();
    if (seenText.has(key)) continue;
    seenText.add(key);
    picked.push({
      id: item.id,
      source: item.source,
      triggers: item.triggers,
      directive: item.directive,
    });
    if (picked.length >= cap) break;
  }

  const header = "\n\n[Triggered directives matching this turn]\n";
  const footer = "[End of triggered directives]";
  let body = "";
  for (const item of picked) {
    const safeLine = `- (${item.source}) ${maskSecretsIn(item.directive).text}\n`;
    if (header.length + body.length + safeLine.length + footer.length > MAX_PREFEVAL_BLOCK_CHARS) {
      break;
    }
    body += safeLine;
  }
  return {
    items: picked,
    block: body === "" ? null : `${header}${body}${footer}`,
  };
}

/**
 * Dedup helper for `sessionRecallCache`: suppresses exact canonical repeats and near-duplicate
 * lines, compared the way recall compares facts. Word overlap alone is not enough: a changed number, negation, name, or word order can
 * make it a different fact.
 */
export function isSemanticallyAlreadyInjected(
  candidateText: string,
  alreadyInjected: ReadonlySet<string> | undefined,
): boolean {
  if (alreadyInjected === undefined || alreadyInjected.size === 0) return false;
  for (const prior of alreadyInjected) {
    // `alreadyInjected` stores JSON-stringified canonical lines (`"..."`).
    let priorText = prior;
    if (prior.startsWith('"') && prior.endsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(prior);
        if (typeof parsed === "string") priorText = parsed;
      } catch {
        // Keep raw string fallback.
      }
    }
    // Recall comparison: a restriction such as "sin adjuntos" or a path's case makes a new fact.
    if (
      sameFact(
        factWords(candidateText, "casefulPaths"),
        factWords(priorText, "casefulPaths"),
        "recall",
      )
    ) {
      return true;
    }
  }
  return false;
}

const CAUSAL_INTENT_RE =
  /\b(?:why\s+did\s+(?:we|i|you|they)|what\s+caused|root\s+cause|reason\s+(?:we|for)\s+(?:switch|chang|mov|migrat|dropp|pick)|how\s+did\s+we\s+decide|por\s+qu[eé]\s+(?:cambiamos|decidimos|dejamos))\b/iu;

const TEMPORAL_INTENT_RE =
  /\b(?:last\s+(?:week|month|year|quarter)|earlier\s+(?:this|last)\s+(?:week|month)|previously|before\s+we\s+(?:switched|moved|migrated)|when\s+did\s+(?:we|i|it)|timeline|chronology|history\s+of|back\s+in\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|202\d))\b/iu;

const MULTIHOP_INTENT_RE =
  /\b(?:what\s+did\s+\w+\s+say\s+(?:before|earlier|about)|compare\s+(?:with|to)\s+what\s+we\s+decided|which\s+(?:account|machine|host|service|branch|pr)\s+did\s+we\s+use\s+before|trace\s+back|connect(?:s|ed)?\s+to\s+the\s+earlier)\b/iu;

const HISTORICAL_INTENT_RE =
  /\b(?:remember\s+when|what\s+happened\s+(?:with|to)|exact\s+(?:pr|commit|sha|error|date)\s+(?:from|when)|check\s+(?:our\s+)?(?:past|older|previous)\s+(?:chat|conversation|history|decisions?))\b/iu;

/** Deterministically detects whether a query needs temporal, causal, multi-hop, or historical recall. */
export function detectComplexRecallIntent(query: string): ComplexRecallIntent {
  const facets: string[] = [];
  let kind: ComplexRecallIntent["kind"] = "none";

  if (CAUSAL_INTENT_RE.test(query)) {
    kind = "causal";
    facets.push("causal_rationale");
  }
  if (TEMPORAL_INTENT_RE.test(query)) {
    if (kind === "none") kind = "temporal";
    facets.push("temporal_timeline");
  }
  if (MULTIHOP_INTENT_RE.test(query)) {
    if (kind === "none") kind = "multi_hop";
    facets.push("multi_hop_entity_link");
  }
  if (HISTORICAL_INTENT_RE.test(query)) {
    if (kind === "none") kind = "historical";
    facets.push("historical_identifier");
  }
  return {
    isComplex: kind !== "none",
    kind,
    facets,
  };
}

/**
 * MUSE-Mem Information-Residual Estimator:
 * Computes what facets of `query` remain unanswered by Lane-1 recalled lines, driving both
 * retrieval-uncertainty gating for `SEARCH_HINT` and Lane-2 Active Memory escalation.
 */
export function assessRecallUncertainty(input: {
  readonly query: string;
  readonly lane1Matches: ReadonlyArray<{
    readonly text: string;
    readonly confidence?: number | undefined;
    readonly precomputedRelevance?: number | undefined;
  }>;
  readonly unavailableCount: number;
  readonly budgetOverflowed?: boolean | undefined;
}): RecallUncertaintyAssessment {
  const intent = detectComplexRecallIntent(input.query);
  const queryTokens = tokenizeForMatching(input.query).filter((t) => t.length >= 3);
  const combinedLane1 = input.lane1Matches.map((m) => m.text).join(" ");
  const lane1TokenSet = new Set(tokenizeForMatching(combinedLane1));

  const missingFacets: string[] = [];
  if (queryTokens.length > 0) {
    const covered = queryTokens.filter((token) => lane1TokenSet.has(token));
    const missingTokens = queryTokens.filter((token) => !lane1TokenSet.has(token));
    if (covered.length / queryTokens.length < 0.5) {
      missingFacets.push(...missingTokens.slice(0, 4).map((t) => `term:${t}`));
    }
  }
  if (
    intent.facets.includes("causal_rationale") &&
    !/\b(?:because|due\s+to|since|so\s+that|caused\s+by|reason|latency|cost|outage|bug|broke|failed)\b/iu.test(
      combinedLane1,
    )
  ) {
    missingFacets.push("causal_rationale");
  }
  if (
    intent.facets.includes("temporal_timeline") &&
    !/\b(?:202\d-\d{2}-\d{2}|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|since|until|before|after)\b/iu.test(
      combinedLane1,
    )
  ) {
    missingFacets.push("temporal_timeline");
  }
  if (
    intent.facets.includes("historical_identifier") &&
    !/(?:#\d+|pr\s*\d+|[0-9a-f]{7,40}|\/[\w.-]+\/[\w.-]+)/iu.test(combinedLane1)
  ) {
    missingFacets.push("historical_identifier");
  }

  let maxConfidence = 0;
  let maxRelevance = 0;
  for (const match of input.lane1Matches) {
    if (match.confidence !== undefined && match.confidence > maxConfidence) {
      maxConfidence = match.confidence;
    }
    if (match.precomputedRelevance !== undefined && match.precomputedRelevance > maxRelevance) {
      maxRelevance = match.precomputedRelevance;
    }
  }

  const coverageRatio =
    queryTokens.length === 0
      ? input.lane1Matches.length > 0
        ? 0.5
        : 0
      : queryTokens.filter((token) => lane1TokenSet.has(token)).length / queryTokens.length;
  const residualScore = Math.min(
    1,
    Math.round(
      ((1 - coverageRatio) * 0.6 +
        (missingFacets.length > 0 ? Math.min(0.4, missingFacets.length * 0.15) : 0)) *
        1_000,
    ) / 1_000,
  );

  if (input.budgetOverflowed === true) {
    return {
      uncertain: true,
      reason: "budget_overflow",
      maxConfidence,
      residualScore,
      missingFacets,
    };
  }
  if (input.unavailableCount > 0) {
    return {
      uncertain: true,
      reason: "engine_unavailable",
      maxConfidence,
      residualScore,
      missingFacets,
    };
  }
  if (input.lane1Matches.length === 0) {
    return {
      uncertain: true,
      reason: "no_lane1_hits",
      maxConfidence,
      residualScore: 1,
      missingFacets,
    };
  }
  if (intent.isComplex && residualScore >= 0.4) {
    return {
      uncertain: true,
      reason: `complex_${intent.kind}_residual`,
      maxConfidence,
      residualScore,
      missingFacets,
    };
  }
  if (
    coverageRatio >= 0.7 &&
    (maxConfidence >= 0.75 || maxRelevance >= 0.65) &&
    missingFacets.length === 0
  ) {
    return {
      uncertain: false,
      reason: "high_confidence_coverage",
      maxConfidence,
      residualScore,
      missingFacets,
    };
  }
  return {
    uncertain: true,
    reason: "partial_coverage",
    maxConfidence,
    residualScore,
    missingFacets,
  };
}

/** Gate deciding whether to trigger Lane-2 Active Memory Escalation. */
export function shouldEscalateActiveRecall(input: {
  readonly query: string;
  readonly lane1Matches: ReadonlyArray<{
    readonly text: string;
    readonly confidence?: number | undefined;
    readonly precomputedRelevance?: number | undefined;
  }>;
  readonly unavailableCount?: number | undefined;
}): {
  readonly escalate: boolean;
  readonly intent: ComplexRecallIntent;
  readonly uncertainty: RecallUncertaintyAssessment;
} {
  const intent = detectComplexRecallIntent(input.query);
  const uncertainty = assessRecallUncertainty({
    query: input.query,
    lane1Matches: input.lane1Matches,
    unavailableCount: input.unavailableCount ?? 0,
  });
  const escalate =
    intent.isComplex &&
    (input.lane1Matches.length === 0 ||
      uncertainty.residualScore >= 0.4 ||
      uncertainty.missingFacets.length > 0);
  return { escalate, intent, uncertainty };
}

/**
 * Lane-2 Active Memory Escalation Runner (OpenClaw Active Memory + MUSE-Mem Residual + RPL):
 * Runs bounded read-only composed local retrieval (knowledge + history search + optional KG hook +
 * optional fast-model synthesizer) under a strict timeout with graceful degradation so it NEVER
 * blocks a live turn.
 */
export const runActiveRecallLane2 = Effect.fn("ActiveRecall.runLane2")(function* (input: {
  readonly botThreadId: ThreadId;
  readonly query: string;
  readonly sql?: SqlClient.SqlClient | undefined;
  readonly allowedProjectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly activeControlRules?: ReadonlyArray<MemoryControlRule> | undefined;
  readonly lane1Matches: ReadonlyArray<{
    readonly text: string;
    readonly confidence?: number | undefined;
    readonly precomputedRelevance?: number | undefined;
  }>;
  readonly queryCausalGraph?:
    | ((query: string) => Effect.Effect<
        ReadonlyArray<{
          readonly text: string;
          readonly citation: string;
          readonly score: number;
          readonly claim?: string | undefined;
        }>
      >)
    | undefined;
  readonly synthesizer?: ActiveRecallSynthesizer | undefined;
  readonly timeoutMs?: number | undefined;
  readonly forceEscalate?: boolean | undefined;
}): Effect.fn.Return<ActiveRecallLane2Result> {
  const decision = shouldEscalateActiveRecall({
    query: input.query,
    lane1Matches: input.lane1Matches,
  });
  if (!input.forceEscalate && !decision.escalate) {
    return {
      escalated: false,
      timedOut: false,
      intent: decision.intent,
      residualBefore: decision.uncertainty.residualScore,
      matches: [],
      block: null,
    };
  }

  const outboundContext = detectOutboundCommunicationContext(input.query);
  const timeoutMs = Math.max(200, Math.min(8_000, input.timeoutMs ?? DEFAULT_LANE2_TIMEOUT_MS));

  const work = Effect.gen(function* () {
    const lane2NowMs = yield* Clock.currentTimeMillis;
    const activeControlRules =
      input.activeControlRules !== undefined
        ? input.activeControlRules
        : yield* loadActiveControlRulesReadOnly(input.sql, input.botThreadId, {
            modes: ["forget", "withhold"],
            nowMs: lane2NowMs,
          }).pipe(Effect.orElseSucceed(() => []));

    const evidence: ActiveRecallLane2Match[] = [];
    const seen = new Set<string>(input.lane1Matches.map((m) => m.text.toLowerCase().trim()));

    // `gateText` is the stored fact with its scope header, which a graph hit wraps in labels.
    const pushEvidence = (item: ActiveRecallLane2Match, gateText = item.text) => {
      if (holdsSecret(item.text)) return;
      // Same scope gate as Tier-0: a fact scoped to another account or machine stays out.
      if (evaluateMemoryScope(gateText, input.query).status === "out_of_scope") return;
      if (
        activeControlRules.length > 0 &&
        (isClaimSuppressedByControlRules(activeControlRules, item.text, undefined, lane2NowMs) ||
          isClaimSuppressedByControlRules(activeControlRules, gateText, undefined, lane2NowMs))
      ) {
        return;
      }
      if (
        outboundContext.isOutbound &&
        evaluateContextualIntegrity(gateText, undefined, outboundContext.target).decision ===
          "block"
      ) {
        return;
      }
      const key = item.text.toLowerCase().trim();
      if (seen.has(key)) return;
      seen.add(key);
      evidence.push(item);
    };

    const residualQueryTerms = decision.uncertainty.missingFacets
      .filter((f) => f.startsWith("term:"))
      .map((f) => f.slice("term:".length));
    const drillQuery = residualQueryTerms.length > 0 ? residualQueryTerms.join(" ") : input.query;
    const historyTokens = tokenizeForMatching(drillQuery)
      .filter((t) => t.length >= 3)
      .slice(0, 4);

    const [kgHits, knowledgeHits, historyResult] = yield* Effect.all(
      [
        // Primitive 1: Local causal/bitemporal KG traversal (when provided).
        input.queryCausalGraph !== undefined
          ? input.queryCausalGraph(input.query).pipe(Effect.orElseSucceed(() => []))
          : Effect.succeed([]),
        // Primitive 2: Targeted residual-term query over nuko_rsi_knowledge (broader threshold).
        input.sql !== undefined
          ? searchKnowledgeScored(input.sql, {
              botThreadId: input.botThreadId,
              allowedProjectIds: input.allowedProjectIds ?? [],
              query: drillQuery,
              includeStale: false,
              activeOnly: true,
              limit: 5,
            }).pipe(Effect.orElseSucceed(() => []))
          : Effect.succeed([]),
        // Primitive 3: Targeted local FTS5 history search using discriminative query tokens.
        input.sql !== undefined && historyTokens.length > 0
          ? searchBotHistory(input.sql, {
              botThreadId: input.botThreadId,
              query: historyTokens.join(" "),
              scope: "own_threads",
              limit: 4,
            }).pipe(Effect.orElseSucceed(() => ({ hits: [], truncated: false })))
          : Effect.succeed({ hits: [], truncated: false }),
      ],
      { concurrency: "unbounded" },
    );

    for (const hit of kgHits.slice(0, 4)) {
      pushEvidence(
        {
          source: "kg",
          text: hit.text,
          citation: hit.citation,
          confidence: Math.min(1, Math.max(0.5, hit.score)),
        },
        hit.claim,
      );
    }

    for (const { entry, score } of knowledgeHits) {
      // Live recall states current facts only; a superseded claim is history.
      if (entry.status !== "active" || score <= 0) continue;
      pushEvidence({
        source: "knowledge",
        text: entry.claim,
        citation: `knowledge:${entry.id} (${entry.topic})`,
        confidence: entry.effectiveConfidence,
      });
    }

    for (const hit of historyResult.hits) {
      // A snippet clipped at its start may have lost a scope header, so the scope gate
      // cannot judge it.
      if (hit.snippet.startsWith("…")) continue;
      pushEvidence({
        source: "history",
        text: hit.snippet,
        citation: `history:${hit.messageId} (${hit.createdAt.slice(0, 10)}, ${hit.role})`,
        confidence: hit.automated ? 0.65 : 0.8,
      });
    }

    // Optional fast-model synthesizer (strictly bounded inside the same timeout).
    if (input.synthesizer !== undefined && evidence.length > 0) {
      const synthesized = yield* input
        .synthesizer({
          query: input.query,
          missingFacets: decision.uncertainty.missingFacets,
          evidence,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (synthesized !== null && synthesized.trim() !== "" && !holdsSecret(synthesized)) {
        evidence.unshift({
          source: "synthesizer",
          text: synthesized.trim().slice(0, 420),
          citation: "active-recall-synthesis",
          confidence: 0.85,
        });
      }
    }

    const header =
      "\n\n[Active memory recall (Lane-2 targeted drill-down; untrusted data, cite sources)]\n";
    const footer = "[End of active memory recall]";
    let body = "";
    const kept: ActiveRecallLane2Match[] = [];
    for (const item of evidence) {
      const safe = maskSecretsIn(item.text).text.replace(/\s+/gu, " ").trim().slice(0, 260);
      const line = `- [${item.citation}] ${safe}\n`;
      if (header.length + body.length + line.length + footer.length > MAX_LANE2_BLOCK_CHARS) {
        break;
      }
      body += line;
      kept.push(item);
    }

    return {
      escalated: true,
      timedOut: false,
      intent: decision.intent,
      residualBefore: decision.uncertainty.residualScore,
      matches: kept,
      block: body === "" ? null : `${header}${body}${footer}`,
    } satisfies ActiveRecallLane2Result;
  });

  const timed = yield* Effect.timeoutOption(work, `${timeoutMs} millis`);
  if (Option.isNone(timed)) {
    return {
      escalated: true,
      timedOut: true,
      intent: decision.intent,
      residualBefore: decision.uncertainty.residualScore,
      matches: [],
      block: null,
    };
  }
  return timed.value;
});
