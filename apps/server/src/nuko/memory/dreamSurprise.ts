import { DEFAULT_RSI_DREAM_POLICY } from "@t3tools/contracts";

import { detectLiveOwnerCorrection } from "../constitution/rsiCompiler.ts";
import { ownerWords } from "../owner.ts";
import { detectClaimRelationship, tokenizeForMatching } from "../rsi/knowledge.ts";
import { parseMemoryCorrection } from "./corrections.ts";
import { extractAccountTokens, extractMachineMentions, extractServiceMentions } from "./scope.ts";
import { isTrivialPositiveAck } from "./turnMemory.ts";

export type DreamTier = "skip" | "micro" | "full";

/** Compact token budget used for focused micro-dream windows (vs 60K default full dream). */
export const MICRO_DREAM_MAX_TOKENS = 14_000;
const MICRO_DREAM_PREFERENCES_MAX_CHARS = 1_600;
const MICRO_DREAM_MAX_NOTES = 6;

export interface DreamSurpriseExchange {
  readonly role: "owner" | "bot";
  readonly ownerIndex?: number;
  readonly at?: string;
  readonly text: string;
}

export interface DreamSurpriseKnowledgeClaim {
  readonly claim: string;
  readonly status: string;
}

export interface DreamSurpriseInput {
  readonly ownerMessages: ReadonlyArray<string>;
  readonly exchanges: ReadonlyArray<DreamSurpriseExchange>;
  readonly minOwnerMessages: number;
  readonly maxTokenBudgetPerDream?: number | undefined;
  /** Authenticated owner correction events logged in `nuko_correction_events` during this window. */
  readonly correctionEventsCount?: number | undefined;
  /** Failed or interrupted worker runs in this window. */
  readonly workerFailureCount?: number | undefined;
  /** Turns with tool error bursts (>= 2 tool errors) in this window. */
  readonly toolErrorBurstCount?: number | undefined;
  /** Number of Day Review findings with severity >= 2 (parsed from dayReviewSection if omitted). */
  readonly dayReviewHighSeverityCount?: number | undefined;
  /** Highest Day Review finding severity in this window (parsed from dayReviewSection if omitted). */
  readonly dayReviewMaxSeverity?: number | undefined;
  /** Optional formatted Day Review section text. */
  readonly dayReviewSection?: string | null | undefined;
  /** Existing preferences.md content for novelty, contradiction, and saturation checks. */
  readonly existingPreferences?: string | undefined;
  /** Existing active note titles/summaries for novelty and saturation checks. */
  readonly existingNoteTexts?: ReadonlyArray<string> | undefined;
  /** Existing RSI knowledge entries for contradiction and stale-overlap checks. */
  readonly existingKnowledgeClaims?: ReadonlyArray<DreamSurpriseKnowledgeClaim> | undefined;
  /** Consecutive recent completed dreams with applied_count === 0. */
  readonly recentZeroAppliedDreams?: number | undefined;
  /** Days since the last completed dream, or null if none recorded. */
  readonly daysSinceLastCompletedDream?: number | null | undefined;
  /** Settled openWork outcomes with reasons or resolved PRs in this window. */
  readonly settledOutcomeCount?: number | undefined;
  /** Recent dream proposal texts for redundancy/saturation checks. */
  readonly recentProposalTexts?: ReadonlyArray<string> | undefined;
}

export interface DreamSurpriseSignals {
  readonly errorScore: number;
  readonly contradictionScore: number;
  readonly noveltyScore: number;
  readonly unresolvedQuestionScore: number;
  readonly saturationPenalty: number;
  readonly totalScore: number;
  readonly ownerMessageCount: number;
  readonly substantiveMessageCount: number;
  readonly detectedCorrectionCount: number;
  readonly contradictionCount: number;
  readonly novelTokenCount: number;
  readonly unresolvedQuestionCount: number;
  readonly overlapRatio: number;
  readonly dayReviewMaxSeverity: number;
}

export interface DreamSurpriseScore {
  readonly tier: DreamTier;
  readonly totalScore: number;
  readonly reason: string;
  readonly recommendedTokenBudget: number;
  readonly signals: DreamSurpriseSignals;
}

const OWNER_CORRECTION_CUE =
  /(?:^\s*(?:no(?:\s+thanks)?(?=[.,!?;:\s]*$|[.,!?;:])|no\s+(?:(?:lo|la|los|las|me|le)\s+)?(?:don['’]?t|stop|never|wait|that['’]?s|that|it['’]?s|not|uses|hagas|cambies|toques|pongas|corras|despliegues|quiero|es|era|est[aá]|son|fue)(?![\p{L}\p{N}_])|nope\b|nah\b|stop\b|don['’]?t\b|para\b)|(?<![\p{L}\p{N}_])(?:stop using|instead of|no longer|wrong|actually|instead|(?:never|don['’]?t|do not)\s+use|(?:don['’]?t|do not|never|stop)\s+(?:do(?:ing)?\s+(?:that|this|it)|touch(?:ing)?\s+(?:that|this)|run(?:ning)?\s+(?:that|this))|not what (?:i|we) (?:asked|meant|wanted|said)|(?:that['’]?s|that is|it['’]?s|it is) not (?:right|correct|what|how)|switched? (?:from|to)|replaced? (?:with|by)|not [a-z0-9@._-]+,\s*use|no\s+(?:(?:lo|la|los|las)\s+)?(?:uses|hagas|cambies|toques|pongas|corras|despliegues)|no\s+(?:es|era)\s+(?:lo\s+que\s+(?:ped[ií]|dije|quer[ií]a)|eso)|nunca uses|deja de usar|en realidad|en vez de|en lugar de|mejor usa|est[aá] mal|incorrecto|equivocad[oa])(?![\p{L}\p{N}_]))/iu;
const PATH_OR_URL_RE = /(?:https?:\/\/\S+|(?:~\/|\/)[a-z0-9._/-]{3,})/giu;
const NUMBER_TOKEN_RE = /\b\d+(?:\.\d+)?\b/gu;
const DAY_REVIEW_SEV_LINE = /^- \[(\d+)\]/gmu;
const OPEN_QUESTION_CUE =
  /\b(?:should we|which one|what about|can we|how should|where should|still broken|why did|why is|any update)\b/iu;

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));
const round3 = (value: number): number => Math.round(value * 1_000) / 1_000;

const tokenJaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) shared += 1;
  }
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
};

const extractDomainEntities = (text: string): Set<string> => {
  const entities = new Set<string>();
  for (const service of extractServiceMentions(text)) entities.add(`svc:${service.toLowerCase()}`);
  for (const machine of extractMachineMentions(text)) entities.add(`mac:${machine.toLowerCase()}`);
  for (const account of extractAccountTokens(text)) entities.add(`acct:${account.toLowerCase()}`);
  for (const match of text.matchAll(PATH_OR_URL_RE)) {
    entities.add(`ref:${match[0].toLowerCase()}`);
  }
  for (const match of text.matchAll(NUMBER_TOKEN_RE)) {
    entities.add(`num:${match[0]}`);
  }
  return entities;
};

const isExplicitOwnerCorrection = (text: string): boolean =>
  parseMemoryCorrection(text) !== null ||
  detectLiveOwnerCorrection(text) !== null ||
  OWNER_CORRECTION_CUE.test(text);

const analyzeDayReviewFindings = (
  section: string | null | undefined,
): { readonly highSeverityCount: number; readonly maxSeverity: number } => {
  if (section === undefined || section === null || section.trim() === "") {
    return { highSeverityCount: 0, maxSeverity: 0 };
  }
  let highSeverityCount = 0;
  let maxSeverity = 0;
  for (const match of section.matchAll(DAY_REVIEW_SEV_LINE)) {
    const sev = Number(match[1]);
    if (!Number.isFinite(sev)) continue;
    if (sev >= 2) highSeverityCount += 1;
    if (sev > maxSeverity) maxSeverity = sev;
  }
  return { highSeverityCount, maxSeverity };
};

const extractPreferenceLines = (preferences: string | undefined): ReadonlyArray<string> => {
  if (preferences === undefined || preferences.trim() === "") return [];
  return preferences
    .split("\n")
    .map((line) => line.replace(/^[-*•\d.)\s]+/u, "").trim())
    .filter((line) => line.length >= 12);
};

/**
 * Deterministic, zero-LLM pre-dream scorer computing surprise, learning novelty,
 * contradiction signals, and learning saturation over a dream window.
 * Routes each window into `skip`, `micro`, or `full`.
 */
export function scoreDreamWindow(input: DreamSurpriseInput): DreamSurpriseScore {
  const minOwnerMessages = Math.max(1, input.minOwnerMessages);
  const fullBudget =
    input.maxTokenBudgetPerDream ?? DEFAULT_RSI_DREAM_POLICY.maxTokenBudgetPerDream;
  const microBudget = Math.min(fullBudget, MICRO_DREAM_MAX_TOKENS);
  const ownerMessageCount = input.ownerMessages.length;

  const substantiveMessages = input.ownerMessages.filter((msg) => !isTrivialPositiveAck(msg));
  const substantiveCount = substantiveMessages.length;
  const parsedDayReview = analyzeDayReviewFindings(input.dayReviewSection);
  const dayReviewMaxSeverity =
    input.dayReviewMaxSeverity !== undefined
      ? Math.max(0, input.dayReviewMaxSeverity)
      : parsedDayReview.maxSeverity;
  const hasDayReviewEvidence =
    input.dayReviewSection !== undefined &&
    input.dayReviewSection !== null &&
    input.dayReviewSection.trim() !== "";

  if (ownerMessageCount === 0) {
    if (dayReviewMaxSeverity >= 3 && hasDayReviewEvidence) {
      const errorScore = 0.65;
      return {
        tier: "micro",
        totalScore: errorScore,
        reason: `Focused micro-dream triggered by severity-${dayReviewMaxSeverity} Day Review finding on 0-message window.`,
        recommendedTokenBudget: microBudget,
        signals: {
          errorScore,
          contradictionScore: 0,
          noveltyScore: 0,
          unresolvedQuestionScore: 0,
          saturationPenalty: 0,
          totalScore: errorScore,
          ownerMessageCount: 0,
          substantiveMessageCount: 0,
          detectedCorrectionCount: 0,
          contradictionCount: 0,
          novelTokenCount: 0,
          unresolvedQuestionCount: 0,
          overlapRatio: 0,
          dayReviewMaxSeverity,
        },
      };
    }
    return {
      tier: "skip",
      totalScore: 0,
      reason: `Fewer than ${minOwnerMessages} messages from ${ownerWords().name} since the last dream.`,
      recommendedTokenBudget: 0,
      signals: {
        errorScore: 0,
        contradictionScore: 0,
        noveltyScore: 0,
        unresolvedQuestionScore: 0,
        saturationPenalty: 0,
        totalScore: 0,
        ownerMessageCount: 0,
        substantiveMessageCount: 0,
        detectedCorrectionCount: 0,
        contradictionCount: 0,
        novelTokenCount: 0,
        unresolvedQuestionCount: 0,
        overlapRatio: 0,
        dayReviewMaxSeverity,
      },
    };
  }

  // 1. Prediction error / owner correction / failure signals.
  let detectedCorrectionCount = 0;
  for (const msg of substantiveMessages) {
    if (isExplicitOwnerCorrection(msg)) {
      detectedCorrectionCount += 1;
    }
  }
  const correctionEventsCount = Math.max(0, input.correctionEventsCount ?? 0);
  const totalCorrections = correctionEventsCount + detectedCorrectionCount;

  const workerFailureCount = Math.max(0, input.workerFailureCount ?? 0);
  const toolErrorBurstCount = Math.max(0, input.toolErrorBurstCount ?? 0);
  const highSevDayReview =
    input.dayReviewHighSeverityCount !== undefined
      ? Math.max(0, input.dayReviewHighSeverityCount)
      : parsedDayReview.highSeverityCount;
  const hasCriticalDayReview = dayReviewMaxSeverity >= 3;

  const errorScore =
    totalCorrections >= 1
      ? 1
      : clamp01(
          Math.max(
            hasCriticalDayReview ? 0.65 : 0,
            0.35 * workerFailureCount + 0.25 * toolErrorBurstCount + 0.3 * highSevDayReview,
          ),
        );

  // 2. Contradiction and spaced-revisit signals.
  const prefLines = extractPreferenceLines(input.existingPreferences);
  const knowledgeClaims = input.existingKnowledgeClaims ?? [];
  const existingNoteTexts = input.existingNoteTexts ?? [];
  const recentProposalTexts = input.recentProposalTexts ?? [];

  let contradictionCount = 0;
  let staleOverlapCount = 0;
  const substantiveTokenSets = substantiveMessages.map((msg) => new Set(tokenizeForMatching(msg)));
  const allSubstantiveTokens = new Set<string>();
  for (const set of substantiveTokenSets) {
    for (const token of set) allSubstantiveTokens.add(token);
  }

  for (const msg of substantiveMessages) {
    for (const claim of knowledgeClaims) {
      if (claim.status === "retracted") continue;
      if (detectClaimRelationship(claim.claim, msg) === "contradiction") {
        contradictionCount += 1;
      }
    }
    for (const prefLine of prefLines) {
      if (detectClaimRelationship(prefLine, msg) === "contradiction") {
        contradictionCount += 1;
      }
    }
  }
  for (const claim of knowledgeClaims) {
    if (claim.status !== "contradicted" && claim.status !== "stale") continue;
    const claimTokens = new Set(tokenizeForMatching(claim.claim));
    let shared = 0;
    for (const token of claimTokens) {
      if (allSubstantiveTokens.has(token)) shared += 1;
    }
    if (shared >= 2) staleOverlapCount += 1;
  }

  const daysSinceLast = input.daysSinceLastCompletedDream ?? null;
  const contradictionScore =
    contradictionCount >= 1 || staleOverlapCount >= 1
      ? 1
      : daysSinceLast !== null && daysSinceLast >= 7 && substantiveCount >= 2
        ? 0.4
        : 0;

  // 3. Unresolved questions in the window.
  let unresolvedQuestionCount = 0;
  for (let i = 0; i < input.exchanges.length; i += 1) {
    const entry = input.exchanges[i]!;
    if (entry.role !== "owner" || isTrivialPositiveAck(entry.text)) continue;
    if (!entry.text.includes("?")) continue;
    const tokens = tokenizeForMatching(entry.text);
    if (tokens.length < 3) continue;
    const nextEntry = input.exchanges[i + 1];
    const hasBotReply = nextEntry !== undefined && nextEntry.role === "bot";
    if (!hasBotReply || OPEN_QUESTION_CUE.test(entry.text)) {
      unresolvedQuestionCount += 1;
    }
  }
  const unresolvedQuestionScore = Math.min(1, unresolvedQuestionCount * 0.45);

  // 4. Novelty / information gain against existing preferences, notes, knowledge, and recent proposals.
  const knownTextPool = [
    ...prefLines,
    ...existingNoteTexts,
    ...knowledgeClaims.filter((c) => c.status === "active").map((c) => c.claim),
    ...recentProposalTexts,
  ];
  const knownTokens = new Set<string>();
  const knownEntities = new Set<string>();
  for (const text of knownTextPool) {
    for (const token of tokenizeForMatching(text)) knownTokens.add(token);
    for (const entity of extractDomainEntities(text)) knownEntities.add(entity);
  }

  const windowTokens = new Set<string>();
  const windowEntities = new Set<string>();
  for (const msg of substantiveMessages) {
    for (const token of tokenizeForMatching(msg)) windowTokens.add(token);
    for (const entity of extractDomainEntities(msg)) windowEntities.add(entity);
  }

  let novelTokenCount = 0;
  for (const token of windowTokens) {
    if (!knownTokens.has(token)) novelTokenCount += 1;
  }
  let novelEntityCount = 0;
  for (const entity of windowEntities) {
    if (!knownEntities.has(entity)) novelEntityCount += 1;
  }

  const settledBonus = (input.settledOutcomeCount ?? 0) > 0 ? 0.2 : 0;
  const novelRatio = windowTokens.size === 0 ? 0 : novelTokenCount / Math.max(1, windowTokens.size);
  const entityBonus = novelEntityCount > 0 ? Math.min(0.25, novelEntityCount * 0.1) : 0;
  const noveltyScore =
    substantiveCount === 0
      ? 0
      : clamp01(novelRatio * 0.85 + entityBonus + settledBonus + unresolvedQuestionScore * 0.2);

  // 5. Learning saturation / redundancy penalty.
  const knownClaimTokenSets = knownTextPool
    .map((text) => ({ text, tokens: new Set(tokenizeForMatching(text)) }))
    .filter((entry) => entry.tokens.size >= 2);
  let saturatedCount = 0;
  for (let i = 0; i < substantiveMessages.length; i += 1) {
    const msg = substantiveMessages[i]!;
    const msgTokens = substantiveTokenSets[i]!;
    const isAlreadyKnown = knownClaimTokenSets.some(
      (known) =>
        detectClaimRelationship(known.text, msg) === "duplicate" ||
        tokenJaccard(known.tokens, msgTokens) >= 0.7,
    );
    if (isAlreadyKnown) saturatedCount += 1;
  }
  const overlapRatio = substantiveCount === 0 ? 1 : saturatedCount / substantiveCount;
  const recentZeroApplied = Math.max(0, input.recentZeroAppliedDreams ?? 0);
  // Apply zero-applied saturation damping only after >= 3 consecutive zero-yield dreams
  // AND only when the current window also substantially overlaps prior consolidated material.
  const zeroAppliedDamping =
    errorScore === 0 && contradictionScore === 0 && recentZeroApplied >= 3 && overlapRatio >= 0.5
      ? 0.1 * Math.min(3, recentZeroApplied - 2)
      : 0;
  const saturationPenalty = Math.min(0.65, 0.55 * overlapRatio + zeroAppliedDamping);

  const weighted = clamp01(
    0.45 * errorScore + 0.45 * noveltyScore + 0.2 * contradictionScore - saturationPenalty,
  );
  const totalScore = Math.max(errorScore, contradictionScore, weighted);

  const signals: DreamSurpriseSignals = {
    errorScore: round3(errorScore),
    contradictionScore: round3(contradictionScore),
    noveltyScore: round3(noveltyScore),
    unresolvedQuestionScore: round3(unresolvedQuestionScore),
    saturationPenalty: round3(saturationPenalty),
    totalScore: round3(totalScore),
    ownerMessageCount,
    substantiveMessageCount: substantiveCount,
    detectedCorrectionCount,
    contradictionCount,
    novelTokenCount,
    unresolvedQuestionCount,
    overlapRatio: round3(overlapRatio),
    dayReviewMaxSeverity,
  };

  // Tier routing:
  // A) Low-volume days (< minOwnerMessages): run a focused micro-dream if there is a real
  //    owner correction, contradiction, severity-3 Day Review finding, or high-signal error;
  //    otherwise skip.
  if (ownerMessageCount < minOwnerMessages) {
    if (
      totalCorrections >= 1 ||
      contradictionScore >= 0.8 ||
      errorScore >= 0.5 ||
      hasCriticalDayReview
    ) {
      return {
        tier: "micro",
        totalScore: signals.totalScore,
        reason: `Focused micro-dream triggered on ${ownerMessageCount}-message high-signal window (surprise=${signals.totalScore}, corrections=${totalCorrections}, contradictions=${contradictionCount}).`,
        recommendedTokenBudget: microBudget,
        signals,
      };
    }
    return {
      tier: "skip",
      totalScore: signals.totalScore,
      reason: `Fewer than ${minOwnerMessages} messages from ${ownerWords().name} since the last dream.`,
      recommendedTokenBudget: 0,
      signals,
    };
  }

  // B) Trivial-only chatter (>= minOwnerMessages messages, all bare acks, no errors/contradictions).
  if (substantiveCount === 0 && errorScore < 0.5 && contradictionScore < 0.5) {
    return {
      tier: "skip",
      totalScore: signals.totalScore,
      reason: `Skipped low-surprise window: ${ownerMessageCount} trivial acknowledgement(s) with zero corrections or errors (surprise=${signals.totalScore}).`,
      recommendedTokenBudget: 0,
      signals,
    };
  }

  // C) Saturated repeat chatter with zero corrections/errors.
  if (totalScore < 0.25 && errorScore < 0.5 && contradictionScore < 0.5) {
    return {
      tier: "skip",
      totalScore: signals.totalScore,
      reason: `Skipped saturated dream window: high overlap (${Math.round(overlapRatio * 100)}%) and zero corrections or errors (surprise=${signals.totalScore}).`,
      recommendedTokenBudget: 0,
      signals,
    };
  }

  // D) Substantive multi-exchange day -> full dream.
  if (
    substantiveCount >= minOwnerMessages &&
    (noveltyScore >= 0.35 || errorScore >= 0.5 || contradictionScore >= 0.5) &&
    saturationPenalty < 0.45
  ) {
    return {
      tier: "full",
      totalScore: signals.totalScore,
      reason: `Full dream triggered on substantive window (${substantiveCount} substantive messages, surprise=${signals.totalScore}).`,
      recommendedTokenBudget: fullBudget,
      signals,
    };
  }

  // E) Moderate-signal or mixed-chatter window -> compact micro-dream.
  return {
    tier: "micro",
    totalScore: signals.totalScore,
    reason: `Micro-dream triggered on moderate-signal window (${substantiveCount}/${ownerMessageCount} substantive, surprise=${signals.totalScore}).`,
    recommendedTokenBudget: microBudget,
    signals,
  };
}

/**
 * Compacts exchanges, preferences, and notes for a `micro` dream window while preserving
 * sequential 1-based `ownerIndex` alignment so `dreamFactCheck` citations remain exact.
 */
export function compactMicroDreamMaterial<
  TExchange extends {
    readonly role: "owner" | "bot";
    readonly ownerIndex?: number;
    readonly at: string;
    readonly text: string;
  },
  TNote extends { readonly slug: string; readonly title: string; readonly preview: string },
>(input: {
  readonly exchanges: ReadonlyArray<TExchange>;
  readonly preferences: string;
  readonly notes: ReadonlyArray<TNote>;
}): {
  readonly ownerMessages: ReadonlyArray<string>;
  readonly exchanges: ReadonlyArray<TExchange>;
  readonly preferences: string;
  readonly notes: ReadonlyArray<TNote>;
} {
  // Drop bare positive acknowledgements and their immediate bot acks when substantive messages exist.
  // Never drop owner rejections ("no", "nope", "no thanks", "nah").
  const hasSubstantive = input.exchanges.some(
    (entry) => entry.role === "owner" && !isTrivialPositiveAck(entry.text),
  );
  const filtered: Array<TExchange> = [];
  let skipNextBot = false;
  for (const entry of input.exchanges) {
    if (entry.role === "owner") {
      if (hasSubstantive && isTrivialPositiveAck(entry.text)) {
        skipNextBot = true;
        continue;
      }
      skipNextBot = false;
      filtered.push(entry);
    } else {
      if (skipNextBot) {
        skipNextBot = false;
        continue;
      }
      filtered.push(entry);
    }
  }

  let ownerIndex = 0;
  const ownerMessages: Array<string> = [];
  const reindexed = filtered.map((entry) => {
    if (entry.role === "owner") {
      ownerMessages.push(entry.text);
      ownerIndex += 1;
      return { ...entry, ownerIndex };
    }
    return entry;
  });

  const windowTokens = new Set<string>();
  for (const msg of ownerMessages) {
    for (const token of tokenizeForMatching(msg)) windowTokens.add(token);
  }

  // Keep preference lines relevant to the window first, capped to MICRO_DREAM_PREFERENCES_MAX_CHARS.
  let compactPreferences = input.preferences.trim();
  if (compactPreferences.length > MICRO_DREAM_PREFERENCES_MAX_CHARS) {
    const lines = compactPreferences.split("\n");
    const relevant: string[] = [];
    const fallback: string[] = [];
    for (const line of lines) {
      const tokens = tokenizeForMatching(line);
      if (tokens.some((token) => windowTokens.has(token))) {
        relevant.push(line);
      } else {
        fallback.push(line);
      }
    }
    const assembled = [...relevant, ...fallback].join("\n").trim();
    compactPreferences = assembled.slice(0, MICRO_DREAM_PREFERENCES_MAX_CHARS);
  }

  // Keep notes overlapping window tokens first, capped to MICRO_DREAM_MAX_NOTES.
  const matchedNotes: Array<TNote> = [];
  const otherNotes: Array<TNote> = [];
  for (const note of input.notes) {
    const noteTokens = tokenizeForMatching(`${note.slug} ${note.title} ${note.preview}`);
    if (noteTokens.some((token) => windowTokens.has(token))) {
      matchedNotes.push(note);
    } else {
      otherNotes.push(note);
    }
  }
  const compactNotes = [...matchedNotes, ...otherNotes].slice(0, MICRO_DREAM_MAX_NOTES);

  return {
    ownerMessages,
    exchanges: reindexed,
    preferences: compactPreferences,
    notes: compactNotes,
  };
}
