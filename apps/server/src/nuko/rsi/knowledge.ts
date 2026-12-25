import { type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  NukoRsiError,
  type RsiKnowledgeEntry,
  type RsiKnowledgeScope,
  type RsiKnowledgeSourceType,
  type RsiKnowledgeStatus,
} from "@t3tools/contracts/nuko/rsi";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { invalidateTurnRecallCache } from "../memory/engines.ts";
import { factWords, nearDuplicate } from "../memory/hygiene.ts";
import {
  isPromotionEligibleOrigin,
  type MemoryOriginClass,
  type MemorySessionKind,
} from "../memory/provenance.ts";
import {
  parseScopedMemory,
  scopesEqualForRetire,
  stripMemoryEnvelope,
  withStricterPrivacy,
} from "../memory/scope.ts";
import { holdsSecret } from "../memory/secrets.ts";
import {
  isCompletedStateClaim,
  isPendingStateClaim,
  supersedesPendingState,
} from "../memory/stateTransition.ts";
import {
  computeEffectiveConfidence,
  encodeRsiJson,
  knowledgeFromRow,
  type KnowledgeRow,
} from "./store.ts";

const invalidateKnowledgeRecallCache = (botThreadId: ThreadId, scope: string): void => {
  invalidateTurnRecallCache(botThreadId, scope === "private" ? "own" : "both");
};

const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "of",
  "to",
  "in",
  "at",
  "for",
  "by",
  "with",
  "from",
  "into",
  "onto",
  "as",
  "that",
  "this",
  "it",
  "its",
  "still",
  "now",
  "currently",
  "also",
  "just",
  "do",
  "does",
  "did",
  "can",
  "will",
  "would",
  "could",
  "has",
  "have",
  "had",
  "very",
  "really",
  "we",
  "our",
  "they",
  "their",
]);

const LIGHT_VERBS = new Set([
  "use",
  "run",
  "listen",
  "set",
  "configure",
  "configured",
  "host",
  "hosted",
  "deploy",
  "deployed",
  "store",
  "stored",
  "live",
  "point",
  "target",
  "default",
  "operate",
]);

const ADDITIVE_PREFIX_VERBS = new Set([
  "require",
  "need",
  "use",
  "support",
  "include",
  "contain",
  "accept",
  "allow",
  "offer",
  "provide",
  "install",
  "depend",
  "list",
  "add",
  "export",
  "expose",
  "run",
  "want",
  "prefer",
]);

const SINGLE_VALUED_CUES = new Set([
  "primary",
  "default",
  "host",
  "target",
  "url",
  "endpoint",
  "port",
  "region",
  "model",
  "owner",
  "branch",
  "version",
  "moved",
  "changed",
  "switched",
  "renamed",
  "migrated",
  "replaced",
  "is",
  "was",
]);

const DISTINCT_SCOPE_QUALIFIERS = new Set([
  "production",
  "prod",
  "staging",
  "stage",
  "dev",
  "development",
  "local",
  "test",
  "testing",
  "qa",
  "canary",
  "sandbox",
  "preview",
  "ios",
  "android",
  "web",
  "desktop",
  "macos",
  "linux",
  "windows",
  "personal",
  "work",
  "internal",
  "external",
  "secondary",
  "replica",
]);

const hasConflictingScopeQualifier = (
  tokensA: Iterable<string>,
  tokensB: Iterable<string>,
): boolean => {
  const qualA = new Set([...tokensA].filter((t) => DISTINCT_SCOPE_QUALIFIERS.has(t)));
  const qualB = new Set([...tokensB].filter((t) => DISTINCT_SCOPE_QUALIFIERS.has(t)));
  if (qualA.size === 0 || qualB.size === 0) return false;
  const onlyInA = [...qualA].some((q) => !qualB.has(q));
  const onlyInB = [...qualB].some((q) => !qualA.has(q));
  return onlyInA && onlyInB;
};

const NEGATIVE_PHRASES = [
  /\b(?:do|does|did|must|should|can|will|would|could|is|are|was|were|has|have|had)\s+not\b/iu,
  /\bno\s+longer\b/iu,
  /\b(?:don['\u2019]t|doesn['\u2019]t|didn['\u2019]t|mustn['\u2019]t|shouldn['\u2019]t|can['\u2019]t|cant|won['\u2019]t|wouldn['\u2019]t|isn['\u2019]t|aren['\u2019]t|wasn['\u2019]t|weren['\u2019]t|hasn['\u2019]t|haven['\u2019]t|cannot)\b/iu,
];

const NEGATIVE_TOKENS = new Set([
  "never",
  "not",
  "no",
  "disabled",
  "disable",
  "off",
  "false",
  "forbidden",
  "forbid",
  "disallow",
  "disallowed",
  "avoid",
  "unsupported",
  "inactive",
  "without",
  "neither",
  "nor",
  "nunca",
  "jamás",
  "jamas",
  "blocked",
  "block",
  "deprecated",
]);

const POSITIVE_TOKENS = new Set([
  "always",
  "enabled",
  "enable",
  "must",
  "required",
  "require",
  "allowed",
  "allow",
  "should",
  "true",
  "on",
  "active",
  "supported",
  "support",
]);

const POLARITY_STRIP_TOKENS = new Set([
  ...NEGATIVE_TOKENS,
  ...POSITIVE_TOKENS,
  "don't",
  "doesn't",
  "didn't",
  "mustn't",
  "shouldn't",
  "can't",
  "cant",
  "won't",
  "wouldn't",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "hasn't",
  "haven't",
  "cannot",
  "longer",
  "optional",
  "prefer",
]);

const ANTONYM_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["enabled", "disabled"],
  ["enable", "disable"],
  ["always", "never"],
  ["true", "false"],
  ["on", "off"],
  ["active", "inactive"],
  ["allow", "forbid"],
  ["allowed", "forbidden"],
  ["allow", "disallow"],
  ["allowed", "disallowed"],
  ["allow", "block"],
  ["allowed", "blocked"],
  ["supported", "unsupported"],
  ["required", "optional"],
  ["required", "forbidden"],
  ["must", "never"],
  ["must", "avoid"],
  ["prefer", "avoid"],
  ["include", "exclude"],
  ["public", "private"],
  ["sync", "async"],
  ["synchronous", "asynchronous"],
  ["mutable", "immutable"],
  ["increase", "decrease"],
];

const NUMERIC_TOKEN = /^v?\d+(?:\.\d+)*(?:[a-z%]+)?$/iu;
const EDGE_PUNCT = /^['"‘“”([{]+|[.,;:!?'"‘“”)\]}…]+$/gu;
const ES_DROP_S =
  /^(?:us|requir|enabl|disabl|liv|stor|configur|includ|exclud|updat|creat|delet|chang|mov|operat|provid|handl|serv)es$/u;

const lightStem = (token: string): string => {
  if (!/^[a-z]{4,}$/u.test(token)) return token;
  if (token.endsWith("ies") && token.length >= 5) return `${token.slice(0, -3)}y`;
  if (/(?:ch|sh|x|z)es$/u.test(token) && token.length >= 5) return token.slice(0, -2);
  if (ES_DROP_S.test(token)) return token.slice(0, -1);
  if (token.endsWith("s") && !/(?:ss|us|is|os|as|es)$/u.test(token) && token.length >= 4) {
    return token.slice(0, -1);
  }
  return token;
};

const normalizeTopic = (topic: string): string =>
  topic.trim().toLowerCase().replace(/\s+/gu, " ").replace(EDGE_PUNCT, "");

const DASH_ONLY_RE = /^[-‐–—]+$/u;
const DIGITS_ONLY_RE = /^\d+$/u;
const KV_EQ_RE = /(?<![a-z0-9+.-])([a-z0-9_.-]+)=([^\s]+)/gu;
const KV_COLON_RE = /\b([a-z][a-z0-9_.-]{1,}):(?!\/\/|\d{2}\b)([^\s]+)/gu;
const WHITESPACE_OR_SLASH_RE = /[\s/]+/u;

const cleanForTokenize = (text: string): string => {
  let cleaned = text.toLowerCase();
  if (cleaned.includes("’")) cleaned = cleaned.replace(/’/gu, "'");
  // Split key=value and key:value tokens without breaking URLs (://) or clock times (12:30).
  if (cleaned.includes("=")) cleaned = cleaned.replace(KV_EQ_RE, "$1 $2");
  if (cleaned.includes(":")) cleaned = cleaned.replace(KV_COLON_RE, "$1 $2");
  return cleaned;
};

const tokenizeRaw = (text: string): ReadonlyArray<string> => {
  const parts = cleanForTokenize(text).split(WHITESPACE_OR_SLASH_RE);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!.replace(EDGE_PUNCT, "");
    if (part !== "" && !DASH_ONLY_RE.test(part)) out.push(part);
  }
  return out;
};

export const tokenizeForMatching = (text: string): ReadonlyArray<string> => {
  const parts = cleanForTokenize(text).split(WHITESPACE_OR_SLASH_RE);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]!.replace(EDGE_PUNCT, "");
    if (
      token !== "" &&
      !DASH_ONLY_RE.test(token) &&
      !STOPWORDS.has(token) &&
      (token.length >= 2 || DIGITS_ONLY_RE.test(token))
    ) {
      out.push(lightStem(token));
    }
  }
  return out;
};

const setIntersectionSize = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  let count = 0;
  for (const item of a) {
    if (b.has(item)) count += 1;
  }
  return count;
};

const setJaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  if (a.size === 0 && b.size === 0) return 0;
  const intersection = setIntersectionSize(a, b);
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
};

const setsEqual = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && setIntersectionSize(a, b) === a.size;

const hasNegativePolarity = (text: string, rawTokens: ReadonlyArray<string>): boolean =>
  NEGATIVE_PHRASES.some((pattern) => pattern.test(text)) ||
  rawTokens.some((token) => NEGATIVE_TOKENS.has(token));

const hasAntonymConflict = (rawA: ReadonlySet<string>, rawB: ReadonlySet<string>): boolean => {
  for (const [left, right] of ANTONYM_PAIRS) {
    const aHasLeft = rawA.has(left);
    const aHasRight = rawA.has(right);
    const bHasLeft = rawB.has(left);
    const bHasRight = rawB.has(right);
    if (
      (aHasLeft && bHasRight && !aHasRight && !bHasLeft) ||
      (aHasRight && bHasLeft && !aHasLeft && !bHasRight)
    ) {
      return true;
    }
  }
  return false;
};

interface ExtractedKeyValue {
  readonly key: ReadonlySet<string>;
  readonly value: ReadonlySet<string>;
  readonly strictFunctional: boolean;
}

const COLON_OR_EQ_KV = /^\s*([^:=]{2,80}?)\s*(?:=(?!=)|:(?!\/\/))\s*(.+?)\s*$/u;
const VERB_KV =
  /^\s*(?:the\s+)?(.+?)\s+(is|are|was|were|defaults?\s+to|is\s+set\s+to|set\s+to|configured\s+(?:as|to)|runs?\s+on|listens?\s+on|hosted\s+on|deployed\s+(?:to|on)|stored\s+in|points?\s+to|targets?|uses?)\s+(.+?)\s*$/iu;
const TRAILING_FOR_CLAUSE = /^(.+?)\s+for\s+([a-z0-9_ -]{2,40})$/iu;

const extractKeyValue = (claim: string): ExtractedKeyValue | null => {
  const trimmed = claim.trim().replace(/[.!?]+$/u, "");
  const sepMatch = COLON_OR_EQ_KV.exec(trimmed);
  if (sepMatch !== null) {
    const keyTokens = new Set(tokenizeForMatching(sepMatch[1] ?? ""));
    const valueTokens = new Set(tokenizeForMatching(sepMatch[2] ?? ""));
    if (keyTokens.size > 0 && valueTokens.size > 0) {
      return { key: keyTokens, value: valueTokens, strictFunctional: true };
    }
  }
  const verbMatch = VERB_KV.exec(trimmed);
  if (verbMatch === null) return null;
  const rawLeft = verbMatch[1] ?? "";
  const verb = (verbMatch[2] ?? "").toLowerCase();
  let rawRight = verbMatch[3] ?? "";
  const keyTokens = new Set(tokenizeForMatching(rawLeft));
  // Move shared trailing purpose ("uses Linear for issues" -> key gets "issues", value is "linear")
  const trailing = TRAILING_FOR_CLAUSE.exec(rawRight);
  if (trailing !== null) {
    rawRight = trailing[1] ?? rawRight;
    for (const token of tokenizeForMatching(trailing[2] ?? "")) {
      keyTokens.add(token);
    }
  }
  const valueTokens = new Set(tokenizeForMatching(rawRight));
  if (keyTokens.size === 0 || valueTokens.size === 0) return null;
  const isUsesVerb = /^uses?$/u.test(verb);
  return {
    key: keyTokens,
    value: valueTokens,
    strictFunctional: !isUsesVerb,
  };
};

export type ClaimRelationship = "duplicate" | "contradiction" | "distinct";

const ORDER_SENSITIVE_RELATIONAL_TERM =
  /\b(?:before|after|prior|then|instead|rather|into|onto|above|below|over|under|from|to|until|without|except|versus|vs)\b|->|=>/iu;

const ARTICLE_TOKENS = new Set(["a", "an", "the"]);

/**
 * True when either claim contains an order-sensitive relational term (e.g. `before`, `after`,
 * `from`, `to`, `->`) and the two claims do not preserve the same stemmed token order.
 */
export function hasReorderedRelationalTerms(a: string, b: string): boolean {
  if (!ORDER_SENSITIVE_RELATIONAL_TERM.test(a) && !ORDER_SENSITIVE_RELATIONAL_TERM.test(b)) {
    return false;
  }
  const orderedA = tokenizeRaw(a)
    .filter((token) => !ARTICLE_TOKENS.has(token))
    .map(lightStem);
  const orderedB = tokenizeRaw(b)
    .filter((token) => !ARTICLE_TOKENS.has(token))
    .map(lightStem);
  if (orderedA.length !== orderedB.length) return true;
  for (let i = 0; i < orderedA.length; i += 1) {
    if (orderedA[i] !== orderedB[i]) return true;
  }
  return false;
}

/**
 * Classifies how a candidate knowledge claim relates to an existing claim.
 * Checks near-duplicate wording, opposing polarity/antonyms, conflicting numeric/version values,
 * and key-value disagreements on shared subjects.
 */
export function detectClaimRelationship(
  existingClaim: string,
  candidateClaim: string,
): ClaimRelationship {
  const existingTrimmed = existingClaim.trim();
  const candidateTrimmed = candidateClaim.trim();
  if (existingTrimmed === "" || candidateTrimmed === "") return "distinct";

  if (nearDuplicate(existingTrimmed, candidateTrimmed)) return "duplicate";

  // 0. Pending/uncompleted state vs completed/live state on the same subject, milestone, and
  // environment. When one claim is pending and the other is completed but does NOT supersede it
  // (e.g. "was approved" vs "is not yet set up", or production vs staging), treat them as
  // coexisting facts rather than falling through to raw negation-polarity contradiction.
  const isPendingVsCompleted =
    (isPendingStateClaim(existingTrimmed) && isCompletedStateClaim(candidateTrimmed)) ||
    (isPendingStateClaim(candidateTrimmed) && isCompletedStateClaim(existingTrimmed));
  if (
    supersedesPendingState(existingTrimmed, candidateTrimmed) ||
    supersedesPendingState(candidateTrimmed, existingTrimmed)
  ) {
    return "contradiction";
  }

  const rawA = tokenizeRaw(existingTrimmed);
  const rawB = tokenizeRaw(candidateTrimmed);
  const rawSetA = new Set(rawA);
  const rawSetB = new Set(rawB);
  const stemmedA = new Set(tokenizeForMatching(existingTrimmed));
  const stemmedB = new Set(tokenizeForMatching(candidateTrimmed));

  if (stemmedA.size === 0 || stemmedB.size === 0) return "distinct";

  const negA = hasNegativePolarity(existingTrimmed, rawA);
  const negB = hasNegativePolarity(candidateTrimmed, rawB);
  const antonymConflict = hasAntonymConflict(rawSetA, rawSetB);

  // 1. Opposing polarity / negation or direct antonyms on shared subject tokens.
  if (!isPendingVsCompleted && (negA !== negB || antonymConflict)) {
    const subjectA = new Set(
      rawA
        .filter((t) => !STOPWORDS.has(t) && !POLARITY_STRIP_TOKENS.has(t) && t !== "on")
        .map(lightStem),
    );
    const subjectB = new Set(
      rawB
        .filter((t) => !STOPWORDS.has(t) && !POLARITY_STRIP_TOKENS.has(t) && t !== "on")
        .map(lightStem),
    );
    if (subjectA.size > 0 && subjectB.size > 0) {
      const shared = setIntersectionSize(subjectA, subjectB);
      const minSize = Math.min(subjectA.size, subjectB.size);
      const overlap = shared / minSize;
      const jaccard = setJaccard(subjectA, subjectB);
      const enoughShared = minSize >= 2 ? shared >= 2 : shared >= 1;
      if (enoughShared && overlap >= 0.65 && jaccard >= 0.6) {
        return "contradiction";
      }
    }
  }

  // 2. Conflicting numbers / versions (e.g. "port 3000" vs "port 4000", "v1" vs "v2"),
  // preserving distinct environment/platform qualifiers (e.g. "Production API" vs "Staging API").
  const scopeConflict = hasConflictingScopeQualifier(rawA, rawB);
  const numsA = new Set(rawA.filter((t) => NUMERIC_TOKEN.test(t)));
  const numsB = new Set(rawB.filter((t) => NUMERIC_TOKEN.test(t)));
  if (!scopeConflict && numsA.size > 0 && numsB.size > 0 && !setsEqual(numsA, numsB)) {
    const onlyInA = [...numsA].some((n) => !numsB.has(n));
    const onlyInB = [...numsB].some((n) => !numsA.has(n));
    if (onlyInA && onlyInB) {
      const nonNumA = new Set(
        rawA
          .filter((t) => !STOPWORDS.has(t) && !NUMERIC_TOKEN.test(t) && t !== "on")
          .map(lightStem),
      );
      const nonNumB = new Set(
        rawB
          .filter((t) => !STOPWORDS.has(t) && !NUMERIC_TOKEN.test(t) && t !== "on")
          .map(lightStem),
      );
      const anchorsA = new Set([...nonNumA].filter((t) => !LIGHT_VERBS.has(t)));
      const anchorsB = new Set([...nonNumB].filter((t) => !LIGHT_VERBS.has(t)));

      const checkSubjectMatch = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
        if (a.size === 0 || b.size === 0) return false;
        const shared = setIntersectionSize(a, b);
        const minSize = Math.min(a.size, b.size);
        const enoughShared = minSize >= 2 ? shared >= 2 : shared >= 1;
        // Recognize conflicting numeric/duration claims that share a strong multi-word subject
        // (e.g. "Session tokens expire after 7 days..." vs "Session tokens expire after 24 hours...").
        if (shared >= 3 && shared / minSize >= 0.45) return true;
        return enoughShared && setJaccard(a, b) >= 0.65;
      };

      if (checkSubjectMatch(nonNumA, nonNumB) || checkSubjectMatch(anchorsA, anchorsB)) {
        return "contradiction";
      }
    }
  }

  // 2b. Shared leading subject prefix (>=3 non-stopword tokens) with conflicting target values
  // for single-valued relationships (e.g. "Analytics Postgres primary host is pg-old-01" vs
  // "... moved to pg-prod-02"), while keeping additive requirements ("requires Node.js" vs
  // "requires pnpm") distinct.
  const seqA = rawA.filter((t) => !STOPWORDS.has(t)).map(lightStem);
  const seqB = rawB.filter((t) => !STOPWORDS.has(t)).map(lightStem);
  let sharedPrefix = 0;
  while (
    sharedPrefix < seqA.length &&
    sharedPrefix < seqB.length &&
    seqA[sharedPrefix] === seqB[sharedPrefix]
  ) {
    sharedPrefix += 1;
  }
  if (sharedPrefix >= 3 && sharedPrefix < seqA.length && sharedPrefix < seqB.length) {
    const prefixTokens = seqA.slice(0, sharedPrefix);
    const hasAdditivePrefix = prefixTokens.some((t) => ADDITIVE_PREFIX_VERBS.has(t));
    const hasSingleValuedCue =
      !hasAdditivePrefix &&
      (prefixTokens.some((t) => SINGLE_VALUED_CUES.has(t)) ||
        rawA.some((t) => SINGLE_VALUED_CUES.has(t)) ||
        rawB.some((t) => SINGLE_VALUED_CUES.has(t)));
    if (hasSingleValuedCue) {
      const tailA = new Set(
        seqA
          .slice(sharedPrefix)
          .filter((t) => !LIGHT_VERBS.has(t) && t !== "moved" && t !== "changed"),
      );
      const tailB = new Set(
        seqB
          .slice(sharedPrefix)
          .filter((t) => !LIGHT_VERBS.has(t) && t !== "moved" && t !== "changed"),
      );
      if (tailA.size > 0 && tailB.size > 0 && setIntersectionSize(tailA, tailB) === 0) {
        return "contradiction";
      }
    }
  }

  // 3. Key-value disagreement on shared subject tokens.
  const kvA = extractKeyValue(existingTrimmed);
  const kvB = extractKeyValue(candidateTrimmed);
  if (
    !isPendingVsCompleted &&
    kvA !== null &&
    kvB !== null &&
    !hasConflictingScopeQualifier(kvA.key, kvB.key)
  ) {
    const keyJaccard = setJaccard(kvA.key, kvB.key);
    if (keyJaccard >= 0.75) {
      const valShared = setIntersectionSize(kvA.value, kvB.value);
      if (valShared === 0) {
        const functionalEnough =
          (kvA.strictFunctional && kvB.strictFunctional) ||
          (kvA.value.size <= 2 && kvB.value.size <= 2);
        if (functionalEnough) {
          return "contradiction";
        }
      }
    }
  }

  // 4. High lexical equivalence with no polarity, numeric, or relational-order conflict -> duplicate.
  const factSetA = new Set(factWords(existingTrimmed).map(lightStem));
  const factSetB = new Set(factWords(candidateTrimmed).map(lightStem));
  if (
    negA === negB &&
    !antonymConflict &&
    setsEqual(numsA, numsB) &&
    !hasReorderedRelationalTerms(existingTrimmed, candidateTrimmed) &&
    setJaccard(factSetA, factSetB) >= 0.85
  ) {
    return "duplicate";
  }

  return "distinct";
}

const EMPTY_TOKENS: ReadonlyArray<string> = [];

const countTermMatches = (tokens: ReadonlyArray<string>, q: string): number => {
  let matches = 0;
  for (const token of tokens) {
    if (token === q) {
      matches += 1;
    } else if (q.length >= 4 && token.length >= 4 && (token.startsWith(q) || q.startsWith(token))) {
      matches += 0.75;
    }
  }
  return matches;
};

/**
 * Scores a pre-tokenized candidate with corpus IDF weights, alias/topic boosts, and phrase matching.
 */
const scoreTokenizedKnowledgeMatch = (input: {
  readonly topic: string;
  readonly claim: string;
  readonly aliases: ReadonlyArray<string>;
  readonly effectiveConfidence: number;
  readonly queryTokens: ReadonlyArray<string>;
  readonly normalizedQuery: string;
  readonly topicTokens: ReadonlyArray<string>;
  readonly claimTokens: ReadonlyArray<string>;
  readonly aliasTokens: ReadonlyArray<string>;
  readonly evidenceTokens: ReadonlyArray<string>;
  readonly idfWeights: ReadonlyArray<number>;
  readonly idfWeightTotal: number;
}): number => {
  const k1 = 1.2;
  const b = 0.75;
  const avgDocLen = 18;
  const docLen = Math.max(1, input.topicTokens.length + input.claimTokens.length);

  let bm25Sum = 0;
  let topicHits = 0;
  let anyHit = false;

  for (let i = 0; i < input.queryTokens.length; i += 1) {
    const q = input.queryTokens[i]!;
    const idf = input.idfWeights[i]!;
    const topicTf = countTermMatches(input.topicTokens, q);
    const aliasTf = input.aliasTokens.length > 0 ? countTermMatches(input.aliasTokens, q) : 0;
    const claimTf = countTermMatches(input.claimTokens, q);
    const evidenceTf =
      input.evidenceTokens.length > 0 ? countTermMatches(input.evidenceTokens, q) : 0;
    if (topicTf > 0 || aliasTf > 0) topicHits += 1;
    const weightedTf = topicTf * 1.8 + aliasTf * 1.4 + claimTf * 1.0 + evidenceTf * 0.4;
    if (weightedTf > 0) {
      anyHit = true;
      const denom = weightedTf + k1 * (1 - b + b * (docLen / avgDocLen));
      bm25Sum += idf * ((weightedTf * (k1 + 1)) / denom);
    }
  }

  if (!anyHit) return 0;

  const normalizedBm25 = bm25Sum / (Math.max(1e-6, input.idfWeightTotal) * (k1 + 1));
  const topicBoost = 0.3 * (topicHits / input.queryTokens.length);
  const normalizedTarget = `${input.topic} ${input.aliases.join(" ")} ${input.claim}`.toLowerCase();
  const phraseBoost =
    input.normalizedQuery.length >= 4 && normalizedTarget.includes(input.normalizedQuery)
      ? 0.15
      : 0;

  const lexical = Math.min(1.5, normalizedBm25 + topicBoost + phraseBoost);
  return Math.round(lexical * input.effectiveConfidence * 10_000) / 10_000;
};

/**
 * Lexical BM25-style match score weighted by `entry.effectiveConfidence`, corpus IDF, aliases,
 * and topic relevance.
 */
export function scoreKnowledgeMatch(
  entry: RsiKnowledgeEntry,
  query: string,
  options?: {
    readonly aliases?: ReadonlyArray<string> | undefined;
    readonly idfByToken?: ReadonlyMap<string, number> | undefined;
  },
): number {
  if (entry.status === "retracted" || entry.effectiveConfidence <= 0) return 0;

  const queryTokens = [...new Set(tokenizeForMatching(query))];
  if (queryTokens.length === 0) return 0;

  const aliases = options?.aliases ?? EMPTY_TOKENS;
  const idfByToken = options?.idfByToken;
  const idfWeights: number[] = [];
  let idfWeightTotal = 0;
  for (const q of queryTokens) {
    const idf = idfByToken?.get(q) ?? 1.0;
    idfWeights.push(idf);
    idfWeightTotal += idf;
  }

  return scoreTokenizedKnowledgeMatch({
    topic: entry.topic,
    claim: entry.claim,
    aliases,
    effectiveConfidence: entry.effectiveConfidence,
    queryTokens,
    normalizedQuery: query.trim().toLowerCase().replace(/\s+/gu, " "),
    topicTokens: tokenizeForMatching(entry.topic),
    claimTokens: tokenizeForMatching(entry.claim),
    aliasTokens: aliases.length > 0 ? aliases.flatMap(tokenizeForMatching) : EMPTY_TOKENS,
    evidenceTokens:
      entry.evidence.length > 0 ? entry.evidence.flatMap(tokenizeForMatching) : EMPTY_TOKENS,
    idfWeights,
    idfWeightTotal,
  });
}

const nextId = () =>
  SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
  );

const parseEvidence = (raw: string): ReadonlyArray<string> => {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
};

const mergeUniqueEvidence = (
  existing: ReadonlyArray<string>,
  incoming: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const item of [...existing, ...incoming]) {
    const trimmed = item.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    merged.push(trimmed);
    if (merged.length >= 50) break;
  }
  return merged;
};

const clampConfidence = (value: number): number => {
  if (!Number.isFinite(value)) return 0.5;
  return Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
};

const clampFreshnessDays = (value: number | undefined, fallback = 30): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(3650, Math.max(1, Math.round(value)));
};

const checkNoSecrets = (
  fields: ReadonlyArray<string | null | undefined>,
): Effect.Effect<void, NukoRsiError> => {
  for (const field of fields) {
    if (field !== undefined && field !== null && field !== "" && holdsSecret(field)) {
      return Effect.fail(
        new NukoRsiError({
          message: "Knowledge entry rejected: content contains a secret or credential reference.",
        }),
      );
    }
  }
  return Effect.void;
};

interface KnowledgeVersionRow {
  readonly id: string;
  readonly knowledge_id: string;
  readonly version: number;
  readonly claim: string;
  readonly evidence_json: string;
  readonly confidence: number;
  readonly status: string;
  readonly reason: string;
  readonly created_at: string;
}

export interface KnowledgeVersionRecord {
  readonly id: string;
  readonly knowledgeId: string;
  readonly version: number;
  readonly claim: string;
  readonly evidence: ReadonlyArray<string>;
  readonly confidence: number;
  readonly status: RsiKnowledgeStatus;
  readonly reason: string;
  readonly createdAt: string;
}

const insertKnowledgeVersion = Effect.fn("NukoRsi.insertKnowledgeVersion")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly knowledgeId: string;
    readonly version: number;
    readonly claim: string;
    readonly evidenceJson: string;
    readonly confidence: number;
    readonly status: RsiKnowledgeStatus;
    readonly reason: string;
    readonly createdAt: string;
  },
) {
  const versionId = yield* nextId();
  yield* sql`
    INSERT INTO nuko_rsi_knowledge_versions (
      id, knowledge_id, version, claim, evidence_json, confidence, status, reason, created_at
    ) VALUES (
      ${versionId},
      ${input.knowledgeId},
      ${input.version},
      ${input.claim.slice(0, 4_000)},
      ${input.evidenceJson},
      ${input.confidence},
      ${input.status},
      ${input.reason.slice(0, 320)},
      ${input.createdAt}
    )
  `;
});

export interface RecordKnowledgeInput {
  readonly botThreadId: ThreadId;
  readonly scope: RsiKnowledgeScope;
  readonly projectId?: ProjectId | null | undefined;
  readonly allowedProjectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly topic: string;
  readonly claim: string;
  readonly evidence: ReadonlyArray<string>;
  readonly sourceType: RsiKnowledgeSourceType;
  readonly sourceRef?: string | null | undefined;
  readonly confidence: number;
  readonly freshnessDays?: number | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly originClass?: MemoryOriginClass | undefined;
  readonly sessionKind?: MemorySessionKind | undefined;
  readonly taintedByExternal?: boolean | undefined;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly sensitivity?: "public" | "internal" | "private_owner" | "restricted" | undefined;
  readonly audience?: string | undefined;
  /** When true, always retain lower-confidence conflicts against entrenched facts as minority hypotheses. */
  readonly retainMinorityOnEntrenchedConflict?: boolean | undefined;
}

export interface RecordKnowledgeResult {
  readonly entry: RsiKnowledgeEntry;
  readonly action: "created" | "consolidated" | "contradicted_prior" | "minority_retained";
  readonly contradictedId: string | null;
  readonly minorityHypothesisId?: string | undefined;
}

const isOwnerFact = (row: KnowledgeRow): boolean =>
  row.source_type === "owner" &&
  row.origin_class === "owner" &&
  row.session_kind === "interactive" &&
  row.tainted_by_external === 0;

export const recordKnowledge = (sql: SqlClient.SqlClient, input: RecordKnowledgeInput) =>
  sql.withTransaction(recordKnowledgeInTransaction(sql, input));

const recordKnowledgeInTransaction = Effect.fn("NukoRsi.recordKnowledge")(function* (
  sql: SqlClient.SqlClient,
  input: RecordKnowledgeInput,
) {
  const topic = input.topic.trim().slice(0, 320);
  let claim = input.claim.trim().slice(0, 4_000);
  const sourceRef =
    input.sourceRef === undefined || input.sourceRef === null
      ? null
      : input.sourceRef.trim().slice(0, 320) || null;
  const evidence = mergeUniqueEvidence([], input.evidence);

  if (topic === "") {
    return yield* new NukoRsiError({ message: "Knowledge topic cannot be empty." });
  }
  if (claim === "") {
    return yield* new NukoRsiError({ message: "Knowledge claim cannot be empty." });
  }
  if (evidence.length === 0) {
    return yield* new NukoRsiError({
      message: "Knowledge claim requires at least one evidence item.",
    });
  }

  yield* checkNoSecrets([topic, claim, sourceRef, ...evidence]);

  if (input.scope === "project" && (input.projectId === undefined || input.projectId === null)) {
    return yield* new NukoRsiError({
      message: "Project-scoped knowledge requires a projectId.",
    });
  }
  const projectId: ProjectId | null = input.scope === "project" ? (input.projectId ?? null) : null;
  if (
    input.scope === "project" &&
    projectId !== null &&
    input.allowedProjectIds !== undefined &&
    !input.allowedProjectIds.includes(projectId)
  ) {
    return yield* new NukoRsiError({
      message: `Bot is not assigned to project "${projectId}".`,
    });
  }

  const expiresAt = input.expiresAt === undefined ? null : input.expiresAt;
  if (expiresAt !== null && !Number.isFinite(Date.parse(expiresAt))) {
    return yield* new NukoRsiError({
      message: "Knowledge expiresAt must be a valid ISO timestamp.",
    });
  }

  const confidence = clampConfidence(input.confidence);
  const freshnessDays = clampFreshnessDays(input.freshnessDays, 30);
  const resolvedOriginClass: MemoryOriginClass =
    input.taintedByExternal === true
      ? "external_untrusted"
      : (input.originClass ?? (input.sourceType === "owner" ? "owner" : "bot_derived"));
  const resolvedSessionKind: MemorySessionKind = input.sessionKind ?? "interactive";
  const ownerWrite =
    input.sourceType === "owner" &&
    resolvedOriginClass === "owner" &&
    resolvedSessionKind === "interactive";
  const eligibleObservation =
    isPromotionEligibleOrigin({ originClass: resolvedOriginClass }) &&
    resolvedSessionKind === "interactive";
  const canCorroborate = (ref: string) =>
    eligibleObservation &&
    (input.sourceType === "research" || (input.sourceType === "experience" && ref !== sourceRef));
  const now = yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);
  const nowMs = DateTime.toEpochMillis(now);

  const activeRows =
    projectId === null
      ? yield* sql<KnowledgeRow>`
          SELECT * FROM nuko_rsi_knowledge
          WHERE bot_thread_id = ${input.botThreadId}
            AND scope = ${input.scope}
            AND project_id IS NULL
            AND status = 'active'
          ORDER BY updated_at DESC
        `
      : yield* sql<KnowledgeRow>`
          SELECT * FROM nuko_rsi_knowledge
          WHERE bot_thread_id = ${input.botThreadId}
            AND scope = ${input.scope}
            AND project_id = ${projectId}
            AND status = 'active'
          ORDER BY updated_at DESC
        `;

  const normalizedTopic = normalizeTopic(topic);
  const sameTopicRows = activeRows.filter((row) => normalizeTopic(row.topic) === normalizedTopic);

  let duplicateRow: KnowledgeRow | undefined;
  let contradictedRow: KnowledgeRow | undefined;

  // Scope headers are compared as scopes, not words: shared header tokens must not make two
  // facts in one scope look like one subject, and facts in different scopes never collide.
  const newScope = parseScopedMemory(claim).scope;
  for (const row of sameTopicRows) {
    const rowScope = parseScopedMemory(row.claim).scope;
    if (
      newScope !== undefined &&
      rowScope !== undefined &&
      !scopesEqualForRetire(rowScope, newScope)
    ) {
      continue;
    }
    const relationship = detectClaimRelationship(
      stripMemoryEnvelope(row.claim),
      stripMemoryEnvelope(claim),
    );
    if (relationship === "duplicate") {
      if (ownerWrite && !isOwnerFact(row)) {
        claim = withStricterPrivacy(claim, row.claim);
        yield* retractKnowledge(sql, {
          knowledgeId: row.id,
          botThreadId: input.botThreadId,
          reason: "Owner confirmed the fact independently",
        });
        continue;
      }
      duplicateRow = row;
      break;
    }
    if (relationship === "contradiction" && contradictedRow === undefined) {
      contradictedRow = row;
    }
  }

  if (duplicateRow !== undefined) {
    const wasOwner = isOwnerFact(duplicateRow);
    const previousEvidence = parseEvidence(duplicateRow.evidence_json);
    const mergedEvidence =
      wasOwner && !ownerWrite ? previousEvidence : mergeUniqueEvidence(previousEvidence, evidence);
    const newEvidence = mergedEvidence.filter((ref) => !previousEvidence.includes(ref));
    const confirmedByOwner = ownerWrite && newEvidence.length > 0;
    const corroborated = confirmedByOwner || (!wasOwner && newEvidence.some(canCorroborate));
    const mergedEvidenceJson = encodeRsiJson(mergedEvidence);
    const nextConfidence = corroborated
      ? clampConfidence(Math.max(duplicateRow.confidence, confidence) + 0.05)
      : duplicateRow.confidence;
    const nextVersion = duplicateRow.version + 1;
    const nextVerifiedAt = corroborated ? nowIso : duplicateRow.verified_at;
    const nextFreshness =
      corroborated && input.freshnessDays !== undefined
        ? freshnessDays
        : duplicateRow.freshness_days;
    const earlierExpiry =
      (!wasOwner || ownerWrite) &&
      expiresAt !== null &&
      (duplicateRow.expires_at === null ||
        Date.parse(expiresAt) < Date.parse(duplicateRow.expires_at));
    const nextExpiresAt =
      (corroborated && input.expiresAt !== undefined) || earlierExpiry
        ? expiresAt
        : duplicateRow.expires_at;
    const nextSourceRef = corroborated
      ? (sourceRef ?? duplicateRow.source_ref)
      : duplicateRow.source_ref;
    // A re-save that tightens privacy tightens the kept claim too; recall reads it from the claim.
    const nextClaim = confirmedByOwner
      ? withStricterPrivacy(claim, duplicateRow.claim)
      : withStricterPrivacy(duplicateRow.claim, claim);
    if (
      !corroborated &&
      newEvidence.length === 0 &&
      nextExpiresAt === duplicateRow.expires_at &&
      nextClaim === duplicateRow.claim
    ) {
      return {
        entry: knowledgeFromRow(duplicateRow, nowMs),
        action: "consolidated",
        contradictedId: null,
      } satisfies RecordKnowledgeResult;
    }

    yield* sql`
      UPDATE nuko_rsi_knowledge
      SET claim = ${nextClaim},
          evidence_json = ${mergedEvidenceJson},
          source_ref = ${nextSourceRef},
          confidence = ${nextConfidence},
          freshness_days = ${nextFreshness},
          verified_at = ${nextVerifiedAt},
          expires_at = ${nextExpiresAt},
          version = ${nextVersion},
          updated_at = ${nowIso}
      WHERE id = ${duplicateRow.id}
    `;

    yield* insertKnowledgeVersion(sql, {
      knowledgeId: duplicateRow.id,
      version: nextVersion,
      claim: nextClaim,
      evidenceJson: mergedEvidenceJson,
      confidence: nextConfidence,
      status: "active",
      reason: "consolidated duplicate claim",
      createdAt: nowIso,
    });

    const updatedRow: KnowledgeRow = {
      ...duplicateRow,
      claim: nextClaim,
      evidence_json: mergedEvidenceJson,
      source_ref: nextSourceRef,
      confidence: nextConfidence,
      freshness_days: nextFreshness,
      verified_at: nextVerifiedAt,
      expires_at: nextExpiresAt,
      version: nextVersion,
      updated_at: nowIso,
    };

    invalidateKnowledgeRecallCache(input.botThreadId, input.scope);
    return {
      entry: knowledgeFromRow(updatedRow, nowMs),
      action: "consolidated",
      contradictedId: null,
    } satisfies RecordKnowledgeResult;
  }

  const newId = yield* nextId();
  const evidenceJson = encodeRsiJson(evidence);
  const contradictsId = contradictedRow?.id ?? null;

  // A Bot can label a save "owner". Only an authenticated owner correction can
  // overrule an unexpired owner fact, regardless of the Bot's confidence.
  const shouldRetainMinority =
    contradictedRow !== undefined &&
    !ownerWrite &&
    (contradictedRow.expires_at === null || Date.parse(contradictedRow.expires_at) > nowMs) &&
    (isOwnerFact(contradictedRow) ||
      (contradictedRow.confidence >= 0.85 &&
        (input.retainMinorityOnEntrenchedConflict === true ||
          confidence <= contradictedRow.confidence - 0.2)));
  if (shouldRetainMinority && contradictedRow !== undefined) {
    const minorityHypothesisId = yield* recordMinorityHypothesis(sql, {
      knowledgeId: contradictedRow.id,
      botThreadId: input.botThreadId,
      topic,
      competingClaim: claim,
      evidence,
      independentEvidence: evidence.filter(canCorroborate),
      confidence,
      nowIso,
    });
    return {
      entry: knowledgeFromRow(contradictedRow, nowMs),
      action: "minority_retained",
      contradictedId: contradictedRow.id,
      minorityHypothesisId,
    } satisfies RecordKnowledgeResult;
  }

  if (contradictedRow !== undefined) {
    const oldNextVersion = contradictedRow.version + 1;
    yield* sql`
      UPDATE nuko_rsi_knowledge
      SET status = 'contradicted',
          version = ${oldNextVersion},
          updated_at = ${nowIso}
      WHERE id = ${contradictedRow.id}
    `;
    yield* insertKnowledgeVersion(sql, {
      knowledgeId: contradictedRow.id,
      version: oldNextVersion,
      claim: contradictedRow.claim,
      evidenceJson: contradictedRow.evidence_json,
      confidence: contradictedRow.confidence,
      status: "contradicted",
      reason: `contradicted by ${newId}`,
      createdAt: nowIso,
    });
  }

  yield* sql`
    INSERT INTO nuko_rsi_knowledge (
      id, bot_thread_id, scope, project_id, topic, claim, evidence_json,
      source_type, source_ref, confidence, freshness_days, verified_at,
      expires_at, version, status, contradicts_id, shared_from_bot_id,
      created_at, updated_at
    ) VALUES (
      ${newId}, ${input.botThreadId}, ${input.scope}, ${projectId}, ${topic},
      ${claim}, ${evidenceJson}, ${input.sourceType}, ${sourceRef}, ${confidence},
      ${freshnessDays}, ${nowIso}, ${expiresAt}, 1, 'active', ${contradictsId},
      NULL, ${nowIso}, ${nowIso}
    )
  `;

  const resolvedTainted =
    input.taintedByExternal === true || resolvedOriginClass === "external_untrusted" ? 1 : 0;
  const resolvedAliases = [
    ...new Set(
      (input.aliases ?? []).map((alias) => alias.trim()).filter((alias) => alias.length >= 2),
    ),
  ].slice(0, 20);
  const resolvedSensitivity = input.sensitivity ?? "internal";
  const resolvedAudience = input.audience?.trim() || "owner_only";
  yield* sql`
    UPDATE nuko_rsi_knowledge
    SET origin_class = ${resolvedOriginClass},
        session_kind = ${resolvedSessionKind},
        tainted_by_external = ${resolvedTainted},
        aliases_json = ${encodeRsiJson(resolvedAliases)},
        sensitivity = ${resolvedSensitivity},
        audience = ${resolvedAudience}
    WHERE id = ${newId}
  `.pipe(Effect.ignore);

  yield* insertKnowledgeVersion(sql, {
    knowledgeId: newId,
    version: 1,
    claim,
    evidenceJson,
    confidence,
    status: "active",
    reason: contradictsId === null ? "created" : `created (contradicts ${contradictsId})`,
    createdAt: nowIso,
  });

  const insertedRow: KnowledgeRow = {
    id: newId,
    bot_thread_id: input.botThreadId,
    scope: input.scope,
    project_id: projectId,
    topic,
    claim,
    evidence_json: evidenceJson,
    source_type: input.sourceType,
    source_ref: sourceRef,
    confidence,
    freshness_days: freshnessDays,
    verified_at: nowIso,
    expires_at: expiresAt,
    version: 1,
    status: "active",
    contradicts_id: contradictsId,
    shared_from_bot_id: null,
    created_at: nowIso,
    updated_at: nowIso,
  };

  invalidateKnowledgeRecallCache(input.botThreadId, input.scope);
  return {
    entry: knowledgeFromRow(insertedRow, nowMs),
    action: contradictsId === null ? "created" : "contradicted_prior",
    contradictedId: contradictsId,
  } satisfies RecordKnowledgeResult;
});

export interface SearchKnowledgeInput {
  readonly botThreadId: ThreadId;
  readonly allowedProjectIds: ReadonlyArray<ProjectId>;
  readonly query: string;
  readonly includeStale?: boolean | undefined;
  /** Leave out superseded (contradicted) entries before ranking, as live recall needs. */
  readonly activeOnly?: boolean | undefined;
  readonly limit?: number | undefined;
}

const isExpiredTimestamp = (expiresAt: string | null, nowMs: number): boolean => {
  if (expiresAt === null) return false;
  const expMs = Date.parse(expiresAt);
  return Number.isFinite(expMs) && expMs <= nowMs;
};

interface EmptyQuerySearchRow {
  readonly scope_rank: number;
  readonly rowid: number;
  readonly id: string;
  readonly project_id: string | null;
  readonly version: number;
  readonly confidence: number;
  readonly freshness_days: number;
  readonly verified_at: string;
  readonly expires_at: string | null;
  readonly status: string;
  readonly updated_at: string;
}

interface NarrowScoringSearchRow extends EmptyQuerySearchRow {
  readonly topic: string;
  readonly claim: string;
  readonly aliases_json: string | null;
  readonly evidence_json: string | null;
}

const SQL_EXPIRY_CLAUSE =
  "(expires_at IS NULL OR NOT (expires_at GLOB '*[Zz]' OR expires_at GLOB '*[+-][0-9][0-9]:[0-9][0-9]') OR unixepoch(expires_at, 'subsec') IS NULL OR unixepoch(expires_at, 'subsec') > ?)";

const MAX_EVIDENCE_FILTER_NEEDLES = 200;

const buildEvidenceProjection = (
  queryTokens: ReadonlyArray<string>,
): { readonly sql: string; readonly params: ReadonlyArray<unknown> } => {
  if (queryTokens.length === 0) return { sql: "evidence_json", params: [] };
  const likePatterns = new Set<string>();
  const instrNeedles = new Set<string>();
  for (const token of queryTokens) {
    let stemPrefix =
      token.length < 4
        ? token.length >= 3 && token.endsWith("y")
          ? token.slice(0, -1)
          : token
        : token[3] === "y"
          ? token.slice(0, 3)
          : token.slice(0, 4);
    if (stemPrefix.length > 0) {
      const lastCode = stemPrefix.charCodeAt(stemPrefix.length - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        stemPrefix = stemPrefix.slice(0, -1);
      }
    }
    if (stemPrefix === "" || !stemPrefix.isWellFormed()) {
      return { sql: "evidence_json", params: [] };
    }
    let bestAscii = "";
    for (const match of stemPrefix.matchAll(/[a-z0-9_.-]+/gu)) {
      if (match[0].length > bestAscii.length) bestAscii = match[0];
    }
    if (bestAscii === stemPrefix || bestAscii.length >= 2) {
      likePatterns.add(`%${bestAscii.replace(/[\\_%]/gu, "\\$&")}%`);
    } else if (
      stemPrefix !== "" &&
      stemPrefix === stemPrefix.toUpperCase() &&
      /^[^"\\]+$/u.test(stemPrefix)
    ) {
      instrNeedles.add(stemPrefix);
    } else {
      return { sql: "evidence_json", params: [] };
    }
    if (likePatterns.size + instrNeedles.size > MAX_EVIDENCE_FILTER_NEEDLES) {
      return { sql: "evidence_json", params: [] };
    }
  }
  const conditions: string[] = [];
  const params: unknown[] = [];
  for (const pattern of likePatterns) {
    conditions.push("evidence_json LIKE ? ESCAPE '\\'");
    params.push(pattern);
  }
  for (const needle of instrNeedles) {
    conditions.push("instr(evidence_json, ?) > 0");
    params.push(needle);
  }
  conditions.push("instr(evidence_json, ?) > 0");
  params.push("\\u");
  return {
    sql: `CASE WHEN (${conditions.join(" OR ")}) THEN evidence_json ELSE NULL END AS evidence_json`,
    params,
  };
};

const buildScopedKnowledgeUnionQuery = (input: {
  readonly innerSelectSql: string;
  readonly outerSelectSql?: string | undefined;
  readonly outerSelectParams?: ReadonlyArray<unknown> | undefined;
  readonly botThreadId: ThreadId;
  readonly allowedProjectIds: ReadonlyArray<ProjectId>;
  readonly activeOnly: boolean;
  readonly includeStale: boolean;
  readonly nowExpiryCutoffSec: number;
}): { readonly query: string; readonly params: ReadonlyArray<unknown> } => {
  const branches: string[] = [];
  const branchParams: unknown[] = [];
  const pushBranch = (scopeRank: number, whereSql: string, whereParams: ReadonlyArray<unknown>) => {
    branches.push(
      `SELECT ${scopeRank} AS scope_rank, ${input.innerSelectSql} FROM nuko_rsi_knowledge WHERE ${whereSql}`,
    );
    branchParams.push(...whereParams);
  };
  const projectInSql =
    input.allowedProjectIds.length > 0
      ? `project_id IN (${input.allowedProjectIds.map(() => "?").join(", ")})`
      : "";

  if (input.activeOnly) {
    pushBranch(
      0,
      `scope = 'private' AND bot_thread_id = ? AND status = 'active' AND ${SQL_EXPIRY_CLAUSE}`,
      [input.botThreadId, input.nowExpiryCutoffSec],
    );
    pushBranch(1, `scope = 'shared' AND status = 'active' AND ${SQL_EXPIRY_CLAUSE}`, [
      input.nowExpiryCutoffSec,
    ]);
    if (input.allowedProjectIds.length > 0) {
      pushBranch(
        2,
        `scope = 'project' AND ${projectInSql} AND status = 'active' AND ${SQL_EXPIRY_CLAUSE}`,
        [...input.allowedProjectIds, input.nowExpiryCutoffSec],
      );
    }
  } else {
    const statusFilter = input.includeStale
      ? "status != 'retracted'"
      : "status NOT IN ('retracted', 'stale')";
    pushBranch(
      0,
      `scope = 'private' AND bot_thread_id = ? AND ${statusFilter} AND ${SQL_EXPIRY_CLAUSE}`,
      [input.botThreadId, input.nowExpiryCutoffSec],
    );
    pushBranch(1, `scope = 'shared' AND status = 'active' AND ${SQL_EXPIRY_CLAUSE}`, [
      input.nowExpiryCutoffSec,
    ]);
    pushBranch(
      1,
      `scope = 'shared' AND bot_thread_id = ? AND status != 'active' AND ${statusFilter} AND ${SQL_EXPIRY_CLAUSE}`,
      [input.botThreadId, input.nowExpiryCutoffSec],
    );
    if (input.allowedProjectIds.length > 0) {
      pushBranch(
        2,
        `scope = 'project' AND ${projectInSql} AND status = 'active' AND ${SQL_EXPIRY_CLAUSE}`,
        [...input.allowedProjectIds, input.nowExpiryCutoffSec],
      );
      pushBranch(
        2,
        `scope = 'project' AND bot_thread_id = ? AND ${projectInSql} AND status != 'active' AND ${statusFilter} AND ${SQL_EXPIRY_CLAUSE}`,
        [input.botThreadId, ...input.allowedProjectIds, input.nowExpiryCutoffSec],
      );
    }
  }

  const unionSql = branches.join(" UNION ALL ");
  if (input.outerSelectSql === undefined) {
    return { query: unionSql, params: branchParams };
  }
  return {
    query: `SELECT ${input.outerSelectSql} FROM (${unionSql})`,
    params: [...(input.outerSelectParams ?? []), ...branchParams],
  };
};

const parseAliasesJson = (raw: string | null | undefined): ReadonlyArray<string> => {
  if (raw == null || raw === "" || raw === "[]") return EMPTY_TOKENS;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim() !== "")
      : EMPTY_TOKENS;
  } catch {
    return EMPTY_TOKENS;
  }
};

export interface GetKnowledgeInput {
  readonly botThreadId: ThreadId;
  readonly allowedProjectIds: ReadonlyArray<ProjectId>;
  readonly knowledgeId: string;
}

/**
 * Authorized read-only fetch of one knowledge entry respecting private, project, and shared scope
 * boundaries so callers can inspect unclipped/paged evidence after a compact `search`.
 */
export const getKnowledge = Effect.fn("NukoRsi.getKnowledge")(function* (
  sql: SqlClient.SqlClient,
  input: GetKnowledgeInput,
) {
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const allowedProjectIds = [...new Set(input.allowedProjectIds)];
  const rows =
    allowedProjectIds.length > 0
      ? yield* sql<KnowledgeRow>`
          SELECT * FROM nuko_rsi_knowledge
          WHERE id = ${input.knowledgeId}
            AND (
              (bot_thread_id = ${input.botThreadId} AND scope = 'private')
              OR (scope = 'shared' AND (bot_thread_id = ${input.botThreadId} OR status = 'active'))
              OR (
                scope = 'project'
                AND ${sql.in("project_id", allowedProjectIds)}
                AND (bot_thread_id = ${input.botThreadId} OR status = 'active')
              )
            )
            AND status != 'retracted'
          LIMIT 1
        `
      : yield* sql<KnowledgeRow>`
          SELECT * FROM nuko_rsi_knowledge
          WHERE id = ${input.knowledgeId}
            AND (
              (bot_thread_id = ${input.botThreadId} AND scope = 'private')
              OR (scope = 'shared' AND (bot_thread_id = ${input.botThreadId} OR status = 'active'))
            )
            AND status != 'retracted'
          LIMIT 1
        `;
  const row = rows[0];
  if (row === undefined) {
    return yield* new NukoRsiError({
      message: `Knowledge entry ${input.knowledgeId} not found or not accessible.`,
    });
  }
  return knowledgeFromRow(row, nowMs);
});

export const searchKnowledge = (sql: SqlClient.SqlClient, input: SearchKnowledgeInput) =>
  searchKnowledgeScored(sql, input).pipe(Effect.map((hits) => hits.map(({ entry }) => entry)));

/**
 * `searchKnowledge` with each hit's relevance, scored with the entry's aliases and the corpus
 * weights. A caller that filters by relevance uses this score: rescoring the bare entry would
 * miss a match on an alias. With an empty query every score is 0.
 */
export const searchKnowledgeScored = Effect.fn("NukoRsi.searchKnowledge")(function* (
  sql: SqlClient.SqlClient,
  input: SearchKnowledgeInput,
) {
  const allowedProjectIds = [...new Set(input.allowedProjectIds)];
  const includeStale = input.includeStale === true;
  const activeOnly = input.activeOnly === true;
  const limit = Math.max(1, Math.min(200, Math.round(input.limit ?? 20)));
  const trimmedQuery = input.query.trim();
  const queryTokens =
    trimmedQuery === "" ? EMPTY_TOKENS : [...new Set(tokenizeForMatching(trimmedQuery))];

  if (trimmedQuery !== "" && queryTokens.length === 0) {
    return [];
  }

  const hydrateWinners = Effect.fn("NukoRsi.hydrateKnowledgeWinners")(function* (
    winners: ReadonlyArray<{
      readonly id: string;
      readonly version: number;
      readonly status: string;
      readonly updatedAt: string;
      readonly evidenceJson: string | null;
      readonly score: number;
    }>,
    scoreNowMs: number,
  ) {
    if (winners.length === 0) return { consistent: true, results: [] };
    const fullRows = yield* sql<KnowledgeRow>`
      SELECT * FROM nuko_rsi_knowledge
      WHERE ${sql.in(
        "id",
        winners.map((winner) => winner.id),
      )}
    `;
    const hydrateNowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const byId = new Map(fullRows.map((row) => [row.id, row]));
    let consistent = true;
    const results: Array<{ readonly entry: RsiKnowledgeEntry; readonly score: number }> = [];
    for (const winner of winners) {
      const row = byId.get(winner.id);
      if (
        row === undefined ||
        row.version !== winner.version ||
        row.status !== winner.status ||
        row.updated_at !== winner.updatedAt ||
        (winner.evidenceJson !== null && row.evidence_json !== winner.evidenceJson)
      ) {
        consistent = false;
        continue;
      }
      if (
        row.status === "retracted" ||
        isExpiredTimestamp(row.expires_at, hydrateNowMs) ||
        (!includeStale && row.status === "stale") ||
        (activeOnly && row.status !== "active")
      ) {
        consistent = false;
        continue;
      }
      results.push({ entry: knowledgeFromRow(row, scoreNowMs), score: winner.score });
    }
    return { consistent, results };
  });

  // SQL scope boundary: own private entries, active fleet-shared entries, or entries in currently
  // assigned projects only. Never leaks another bot's private entries or unassigned projects' entries
  // (including the bot's own entries after a project assignment is removed).
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const nowExpiryCutoffSec = (nowMs - 1) / 1000;

    if (trimmedQuery === "") {
      const built = buildScopedKnowledgeUnionQuery({
        innerSelectSql:
          "rowid, id, project_id, version, confidence, freshness_days, verified_at, expires_at, status, updated_at",
        botThreadId: input.botThreadId,
        allowedProjectIds,
        activeOnly,
        includeStale,
        nowExpiryCutoffSec,
      });
      const rows = yield* sql.unsafe<EmptyQuerySearchRow>(built.query, built.params);
      const ranked: Array<{
        readonly scopeRank: number;
        readonly projectId: string | null;
        readonly rowid: number;
        readonly id: string;
        readonly version: number;
        readonly status: string;
        readonly evidenceJson: null;
        readonly effectiveConfidence: number;
        readonly updatedAt: string;
        readonly score: number;
      }> = [];
      for (const row of rows) {
        if (row.status === "retracted") continue;
        if (isExpiredTimestamp(row.expires_at, nowMs)) continue;
        if (!includeStale && row.status === "stale") continue;
        if (activeOnly && row.status !== "active") continue;
        ranked.push({
          scopeRank: row.scope_rank,
          projectId: row.project_id,
          rowid: row.rowid,
          id: row.id,
          version: row.version,
          status: row.status,
          evidenceJson: null,
          effectiveConfidence: computeEffectiveConfidence({
            confidence: row.confidence,
            verifiedAt: row.verified_at,
            freshnessDays: row.freshness_days,
            expiresAt: row.expires_at,
            status: row.status as RsiKnowledgeStatus,
            nowMs,
          }),
          updatedAt: row.updated_at,
          score: 0,
        });
      }
      ranked.sort((left, right) => {
        if (right.effectiveConfidence !== left.effectiveConfidence) {
          return right.effectiveConfidence - left.effectiveConfidence;
        }
        const updatedDiff = right.updatedAt.localeCompare(left.updatedAt);
        if (updatedDiff !== 0) return updatedDiff;
        if (left.scopeRank !== right.scopeRank) return left.scopeRank - right.scopeRank;
        if (left.projectId !== right.projectId) {
          if (left.projectId === null) return -1;
          if (right.projectId === null) return 1;
          return left.projectId < right.projectId ? -1 : 1;
        }
        return left.rowid - right.rowid;
      });
      const hydrated = yield* hydrateWinners(ranked.slice(0, limit), nowMs);
      if (hydrated.consistent || attempt === 1) return hydrated.results;
      continue;
    }

    const evidenceProjection = buildEvidenceProjection(queryTokens);
    const built = buildScopedKnowledgeUnionQuery({
      innerSelectSql:
        "rowid, id, project_id, version, topic, claim, aliases_json, confidence, freshness_days, verified_at, expires_at, status, updated_at, evidence_json",
      outerSelectSql: `scope_rank, rowid, id, project_id, version, topic, claim, aliases_json, confidence, freshness_days, verified_at, expires_at, status, updated_at, ${evidenceProjection.sql}`,
      outerSelectParams: evidenceProjection.params,
      botThreadId: input.botThreadId,
      allowedProjectIds,
      activeOnly,
      includeStale,
      nowExpiryCutoffSec,
    });
    const rows = yield* sql.unsafe<NarrowScoringSearchRow>(built.query, built.params);

    const queryTokenIndex = new Map<string, number>();
    const longQueryTokens: string[] = [];
    for (let i = 0; i < queryTokens.length; i += 1) {
      const q = queryTokens[i]!;
      queryTokenIndex.set(q, i);
      if (q.length >= 4) longQueryTokens.push(q);
    }
    const docFreq = new Int32Array(queryTokens.length);
    const seenCandidate = new Int32Array(queryTokens.length).fill(-1);

    interface PreparedCandidate {
      readonly scopeRank: number;
      readonly projectId: string | null;
      readonly rowid: number;
      readonly id: string;
      readonly version: number;
      readonly status: string;
      readonly topic: string;
      readonly claim: string;
      readonly aliases: ReadonlyArray<string>;
      readonly topicTokens: ReadonlyArray<string>;
      readonly claimTokens: ReadonlyArray<string>;
      readonly aliasTokens: ReadonlyArray<string>;
      readonly evidenceJson: string | null;
      readonly effectiveConfidence: number;
      readonly updatedAt: string;
    }

    let candidateCount = 0;
    const matchedCandidates: PreparedCandidate[] = [];
    for (const row of rows) {
      if (row.status === "retracted") continue;
      if (isExpiredTimestamp(row.expires_at, nowMs)) continue;
      if (!includeStale && row.status === "stale") continue;
      if (activeOnly && row.status !== "active") continue;

      const candidateIdx = candidateCount;
      candidateCount += 1;

      const topicTokens = tokenizeForMatching(row.topic);
      const claimTokens = tokenizeForMatching(row.claim);
      const aliases = parseAliasesJson(row.aliases_json);
      const aliasTokens = aliases.length > 0 ? aliases.flatMap(tokenizeForMatching) : EMPTY_TOKENS;

      let matchedQuery = row.evidence_json !== null;
      const inspectTokens = (tokens: ReadonlyArray<string>) => {
        for (let i = 0; i < tokens.length; i += 1) {
          const token = tokens[i]!;
          const idx = queryTokenIndex.get(token);
          if (idx !== undefined) {
            matchedQuery = true;
            if (seenCandidate[idx] !== candidateIdx) {
              seenCandidate[idx] = candidateIdx;
              docFreq[idx] = docFreq[idx]! + 1;
            }
          } else if (!matchedQuery && token.length >= 4 && longQueryTokens.length > 0) {
            for (let j = 0; j < longQueryTokens.length; j += 1) {
              const q = longQueryTokens[j]!;
              if (token.startsWith(q) || q.startsWith(token)) {
                matchedQuery = true;
                break;
              }
            }
          }
        }
      };
      inspectTokens(topicTokens);
      inspectTokens(claimTokens);
      if (aliasTokens.length > 0) inspectTokens(aliasTokens);

      if (!matchedQuery) continue;

      const effectiveConfidence = computeEffectiveConfidence({
        confidence: row.confidence,
        verifiedAt: row.verified_at,
        freshnessDays: row.freshness_days,
        expiresAt: row.expires_at,
        status: row.status as RsiKnowledgeStatus,
        nowMs,
      });
      if (effectiveConfidence <= 0) continue;

      matchedCandidates.push({
        scopeRank: row.scope_rank,
        projectId: row.project_id,
        rowid: row.rowid,
        id: row.id,
        version: row.version,
        status: row.status,
        topic: row.topic,
        claim: row.claim,
        aliases,
        topicTokens,
        claimTokens,
        aliasTokens,
        evidenceJson: row.evidence_json,
        effectiveConfidence,
        updatedAt: row.updated_at,
      });
    }

    if (matchedCandidates.length === 0) return [];

    const idfWeights: number[] = [];
    let idfWeightTotal = 0;
    for (let i = 0; i < queryTokens.length; i += 1) {
      const df = docFreq[i]!;
      // Smooth BM25 IDF normalized around 1.0 so single-entry corpora keep backward-compatible scale.
      const idf =
        df === 0
          ? 1.0
          : Math.max(
              0.5,
              Math.min(2.2, 0.7 + Math.log(1 + (candidateCount - df + 0.5) / (df + 0.5))),
            );
      idfWeights.push(idf);
      idfWeightTotal += idf;
    }

    const normalizedQuery = trimmedQuery.toLowerCase().replace(/\s+/gu, " ");
    const scored: Array<{
      readonly scopeRank: number;
      readonly projectId: string | null;
      readonly rowid: number;
      readonly id: string;
      readonly version: number;
      readonly status: string;
      readonly evidenceJson: string | null;
      readonly score: number;
      readonly effectiveConfidence: number;
      readonly updatedAt: string;
    }> = [];

    for (const candidate of matchedCandidates) {
      const evidenceTokens =
        candidate.evidenceJson === null
          ? EMPTY_TOKENS
          : parseEvidence(candidate.evidenceJson).flatMap(tokenizeForMatching);
      const score = scoreTokenizedKnowledgeMatch({
        topic: candidate.topic,
        claim: candidate.claim,
        aliases: candidate.aliases,
        effectiveConfidence: candidate.effectiveConfidence,
        queryTokens,
        normalizedQuery,
        topicTokens: candidate.topicTokens,
        claimTokens: candidate.claimTokens,
        aliasTokens: candidate.aliasTokens,
        evidenceTokens,
        idfWeights,
        idfWeightTotal,
      });
      if (score > 0) {
        scored.push({
          scopeRank: candidate.scopeRank,
          projectId: candidate.projectId,
          rowid: candidate.rowid,
          id: candidate.id,
          version: candidate.version,
          status: candidate.status,
          evidenceJson: candidate.evidenceJson,
          score,
          effectiveConfidence: candidate.effectiveConfidence,
          updatedAt: candidate.updatedAt,
        });
      }
    }

    scored.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      if (right.effectiveConfidence !== left.effectiveConfidence) {
        return right.effectiveConfidence - left.effectiveConfidence;
      }
      const updatedDiff = right.updatedAt.localeCompare(left.updatedAt);
      if (updatedDiff !== 0) return updatedDiff;
      if (left.scopeRank !== right.scopeRank) return left.scopeRank - right.scopeRank;
      if (left.projectId !== right.projectId) {
        if (left.projectId === null) return -1;
        if (right.projectId === null) return 1;
        return left.projectId < right.projectId ? -1 : 1;
      }
      return left.rowid - right.rowid;
    });

    const hydrated = yield* hydrateWinners(scored.slice(0, limit), nowMs);
    if (hydrated.consistent || attempt === 1) return hydrated.results;
  }
  return [];
});

export interface VerifyKnowledgeInput {
  readonly botThreadId: ThreadId;
  readonly knowledgeId: string;
  readonly confidence?: number | undefined;
  readonly addEvidence?: ReadonlyArray<string> | undefined;
  readonly freshnessDays?: number | undefined;
}

export const verifyKnowledge = Effect.fn("NukoRsi.verifyKnowledge")(function* (
  sql: SqlClient.SqlClient,
  input: VerifyKnowledgeInput,
) {
  const rows = yield* sql<KnowledgeRow>`
    SELECT * FROM nuko_rsi_knowledge
    WHERE id = ${input.knowledgeId} AND bot_thread_id = ${input.botThreadId}
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return yield* new NukoRsiError({ message: "Knowledge entry not found." });
  }
  if (row.status === "retracted") {
    return yield* new NukoRsiError({ message: "Cannot verify a retracted knowledge entry." });
  }

  const extraEvidence = input.addEvidence ?? [];
  yield* checkNoSecrets(extraEvidence);

  const mergedEvidence = mergeUniqueEvidence(parseEvidence(row.evidence_json), extraEvidence);
  const mergedEvidenceJson = encodeRsiJson(mergedEvidence);
  const nextConfidence =
    input.confidence === undefined ? row.confidence : clampConfidence(input.confidence);
  const nextFreshness = clampFreshnessDays(input.freshnessDays, row.freshness_days);
  const nextStatus: RsiKnowledgeStatus =
    row.status === "stale" ? "active" : (row.status as RsiKnowledgeStatus);
  const nextVersion = row.version + 1;
  const now = yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);
  const nowMs = DateTime.toEpochMillis(now);

  yield* sql`
    UPDATE nuko_rsi_knowledge
    SET evidence_json = ${mergedEvidenceJson},
        confidence = ${nextConfidence},
        freshness_days = ${nextFreshness},
        verified_at = ${nowIso},
        status = ${nextStatus},
        version = ${nextVersion},
        updated_at = ${nowIso}
    WHERE id = ${row.id}
  `;

  yield* insertKnowledgeVersion(sql, {
    knowledgeId: row.id,
    version: nextVersion,
    claim: row.claim,
    evidenceJson: mergedEvidenceJson,
    confidence: nextConfidence,
    status: nextStatus,
    reason: "verified",
    createdAt: nowIso,
  });

  invalidateKnowledgeRecallCache(input.botThreadId, row.scope);
  return knowledgeFromRow(
    {
      ...row,
      evidence_json: mergedEvidenceJson,
      confidence: nextConfidence,
      freshness_days: nextFreshness,
      verified_at: nowIso,
      status: nextStatus,
      version: nextVersion,
      updated_at: nowIso,
    },
    nowMs,
  );
});

export interface ShareKnowledgeInput {
  readonly botThreadId: ThreadId;
  readonly knowledgeId: string;
  readonly targetScope: "project" | "shared";
  readonly projectId?: ProjectId | null | undefined;
  readonly allowedProjectIds?: ReadonlyArray<ProjectId> | undefined;
}

const SHARE_CONFIDENCE_THRESHOLD = 0.7;

export const shareKnowledge = Effect.fn("NukoRsi.shareKnowledge")(function* (
  sql: SqlClient.SqlClient,
  input: ShareKnowledgeInput,
) {
  const rows = yield* sql<KnowledgeRow>`
    SELECT * FROM nuko_rsi_knowledge
    WHERE id = ${input.knowledgeId} AND bot_thread_id = ${input.botThreadId}
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return yield* new NukoRsiError({
      message: "Knowledge entry not found or not owned by this bot.",
    });
  }

  const now = yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);
  const nowMs = DateTime.toEpochMillis(now);
  const sourceEntry = knowledgeFromRow(row, nowMs);

  if (sourceEntry.status !== "active") {
    return yield* new NukoRsiError({
      message: `Cannot share knowledge with status '${sourceEntry.status}'; entry must be active.`,
    });
  }
  if (
    sourceEntry.scope === "project" &&
    sourceEntry.projectId !== null &&
    input.allowedProjectIds !== undefined &&
    !input.allowedProjectIds.includes(sourceEntry.projectId)
  ) {
    return yield* new NukoRsiError({
      message: `Bot is no longer assigned to source project "${sourceEntry.projectId}".`,
    });
  }
  const rowOriginClass = (row.origin_class ?? "bot_derived") as MemoryOriginClass;
  const rowSessionKind = (row.session_kind ?? "interactive") as MemorySessionKind;
  const rowTainted = row.tainted_by_external === 1;
  if (
    !isPromotionEligibleOrigin({
      originClass: rowOriginClass,
      sessionKind: rowSessionKind,
      taintedByExternal: rowTainted,
    })
  ) {
    return yield* new NukoRsiError({
      message: `Cannot share knowledge with origin '${rowOriginClass}' (${rowSessionKind}${rowTainted ? ", externally tainted" : ""}); untrusted or routine-origin facts are structurally ineligible for promotion.`,
    });
  }
  if (sourceEntry.effectiveConfidence < SHARE_CONFIDENCE_THRESHOLD) {
    return yield* new NukoRsiError({
      message: `Cannot share knowledge with effectiveConfidence ${sourceEntry.effectiveConfidence} (< ${SHARE_CONFIDENCE_THRESHOLD}).`,
    });
  }
  if (sourceEntry.evidence.length === 0) {
    return yield* new NukoRsiError({
      message: "Cannot share knowledge without supporting evidence.",
    });
  }

  yield* checkNoSecrets([
    sourceEntry.topic,
    sourceEntry.claim,
    sourceEntry.sourceRef,
    ...sourceEntry.evidence,
  ]);

  const targetProjectId: ProjectId | null =
    input.targetScope === "project" ? (input.projectId ?? null) : null;
  if (input.targetScope === "project" && targetProjectId === null) {
    return yield* new NukoRsiError({
      message: "Sharing knowledge to 'project' scope requires a projectId.",
    });
  }
  if (
    input.targetScope === "project" &&
    targetProjectId !== null &&
    input.allowedProjectIds !== undefined &&
    !input.allowedProjectIds.includes(targetProjectId)
  ) {
    return yield* new NukoRsiError({
      message: `Bot is not assigned to project "${targetProjectId}".`,
    });
  }

  const existingCopies =
    targetProjectId === null
      ? yield* sql<KnowledgeRow>`
          SELECT * FROM nuko_rsi_knowledge
          WHERE shared_from_bot_id = ${input.botThreadId}
            AND scope = ${input.targetScope}
            AND project_id IS NULL
            AND status = 'active'
            AND id != ${sourceEntry.id}
          ORDER BY updated_at DESC
        `
      : yield* sql<KnowledgeRow>`
          SELECT * FROM nuko_rsi_knowledge
          WHERE shared_from_bot_id = ${input.botThreadId}
            AND scope = ${input.targetScope}
            AND project_id = ${targetProjectId}
            AND status = 'active'
            AND id != ${sourceEntry.id}
          ORDER BY updated_at DESC
        `;

  const normalizedTopic = normalizeTopic(sourceEntry.topic);
  const matchingCopy = existingCopies.find(
    (copy) =>
      normalizeTopic(copy.topic) === normalizedTopic &&
      detectClaimRelationship(copy.claim, sourceEntry.claim) === "duplicate",
  );

  if (matchingCopy !== undefined) {
    const mergedEvidence = mergeUniqueEvidence(
      parseEvidence(matchingCopy.evidence_json),
      sourceEntry.evidence,
    );
    const mergedEvidenceJson = encodeRsiJson(mergedEvidence);
    const nextConfidence = clampConfidence(
      Math.max(matchingCopy.confidence, sourceEntry.confidence),
    );
    const nextVersion = matchingCopy.version + 1;

    yield* sql`
      UPDATE nuko_rsi_knowledge
      SET claim = ${sourceEntry.claim},
          evidence_json = ${mergedEvidenceJson},
          source_type = ${sourceEntry.sourceType},
          source_ref = ${sourceEntry.sourceRef},
          confidence = ${nextConfidence},
          freshness_days = ${sourceEntry.freshnessDays},
          verified_at = ${sourceEntry.verifiedAt},
          expires_at = ${sourceEntry.expiresAt},
          version = ${nextVersion},
          updated_at = ${nowIso}
      WHERE id = ${matchingCopy.id}
    `;

    yield* insertKnowledgeVersion(sql, {
      knowledgeId: matchingCopy.id,
      version: nextVersion,
      claim: sourceEntry.claim,
      evidenceJson: mergedEvidenceJson,
      confidence: nextConfidence,
      status: "active",
      reason: `updated shared copy from ${sourceEntry.id}`,
      createdAt: nowIso,
    });

    invalidateKnowledgeRecallCache(input.botThreadId, input.targetScope);
    return knowledgeFromRow(
      {
        ...matchingCopy,
        claim: sourceEntry.claim,
        evidence_json: mergedEvidenceJson,
        source_type: sourceEntry.sourceType,
        source_ref: sourceEntry.sourceRef,
        confidence: nextConfidence,
        freshness_days: sourceEntry.freshnessDays,
        verified_at: sourceEntry.verifiedAt,
        expires_at: sourceEntry.expiresAt,
        version: nextVersion,
        updated_at: nowIso,
      },
      nowMs,
    );
  }

  const copyId = yield* nextId();
  const evidenceJson = encodeRsiJson(sourceEntry.evidence);

  // Reconcile any active contradictory same-topic copy previously published to this destination scope.
  const contradictingCopies = existingCopies.filter(
    (copy) =>
      normalizeTopic(copy.topic) === normalizedTopic &&
      detectClaimRelationship(copy.claim, sourceEntry.claim) === "contradiction",
  );
  let contradictsId: string | null = null;
  for (const prior of contradictingCopies) {
    contradictsId ??= prior.id;
    const priorNextVersion = prior.version + 1;
    yield* sql`
      UPDATE nuko_rsi_knowledge
      SET status = 'contradicted',
          version = ${priorNextVersion},
          updated_at = ${nowIso}
      WHERE id = ${prior.id}
    `;
    yield* insertKnowledgeVersion(sql, {
      knowledgeId: prior.id,
      version: priorNextVersion,
      claim: prior.claim,
      evidenceJson: prior.evidence_json,
      confidence: prior.confidence,
      status: "contradicted",
      reason: `superseded by shared copy ${copyId}`,
      createdAt: nowIso,
    });
  }

  yield* sql`
    INSERT INTO nuko_rsi_knowledge (
      id, bot_thread_id, scope, project_id, topic, claim, evidence_json,
      source_type, source_ref, confidence, freshness_days, verified_at,
      expires_at, version, status, contradicts_id, shared_from_bot_id,
      created_at, updated_at
    ) VALUES (
      ${copyId}, ${input.botThreadId}, ${input.targetScope}, ${targetProjectId},
      ${sourceEntry.topic}, ${sourceEntry.claim}, ${evidenceJson},
      ${sourceEntry.sourceType}, ${sourceEntry.sourceRef}, ${sourceEntry.confidence},
      ${sourceEntry.freshnessDays}, ${sourceEntry.verifiedAt}, ${sourceEntry.expiresAt},
      1, 'active', ${contradictsId}, ${input.botThreadId}, ${nowIso}, ${nowIso}
    )
  `;

  yield* insertKnowledgeVersion(sql, {
    knowledgeId: copyId,
    version: 1,
    claim: sourceEntry.claim,
    evidenceJson,
    confidence: sourceEntry.confidence,
    status: "active",
    reason:
      contradictsId === null
        ? `shared from ${sourceEntry.id} to ${input.targetScope}`
        : `shared from ${sourceEntry.id} to ${input.targetScope} (contradicts ${contradictsId})`,
    createdAt: nowIso,
  });

  invalidateKnowledgeRecallCache(input.botThreadId, input.targetScope);
  return knowledgeFromRow(
    {
      id: copyId,
      bot_thread_id: input.botThreadId,
      scope: input.targetScope,
      project_id: targetProjectId,
      topic: sourceEntry.topic,
      claim: sourceEntry.claim,
      evidence_json: evidenceJson,
      source_type: sourceEntry.sourceType,
      source_ref: sourceEntry.sourceRef,
      confidence: sourceEntry.confidence,
      freshness_days: sourceEntry.freshnessDays,
      verified_at: sourceEntry.verifiedAt,
      expires_at: sourceEntry.expiresAt,
      version: 1,
      status: "active",
      contradicts_id: contradictsId,
      shared_from_bot_id: input.botThreadId,
      created_at: nowIso,
      updated_at: nowIso,
    },
    nowMs,
  );
});

export interface RetractKnowledgeInput {
  readonly botThreadId: ThreadId;
  readonly knowledgeId: string;
  readonly reason: string;
}

export const retractKnowledge = Effect.fn("NukoRsi.retractKnowledge")(function* (
  sql: SqlClient.SqlClient,
  input: RetractKnowledgeInput,
) {
  const rows = yield* sql<KnowledgeRow>`
    SELECT * FROM nuko_rsi_knowledge
    WHERE id = ${input.knowledgeId} AND bot_thread_id = ${input.botThreadId}
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return yield* new NukoRsiError({ message: "Knowledge entry not found." });
  }

  const reason = input.reason.trim() || "retracted";
  yield* checkNoSecrets([reason]);

  const nextVersion = row.version + 1;
  const now = yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);
  const nowMs = DateTime.toEpochMillis(now);

  yield* sql`
    UPDATE nuko_rsi_knowledge
    SET status = 'retracted',
        version = ${nextVersion},
        updated_at = ${nowIso}
    WHERE id = ${row.id}
  `;

  yield* insertKnowledgeVersion(sql, {
    knowledgeId: row.id,
    version: nextVersion,
    claim: row.claim,
    evidenceJson: row.evidence_json,
    confidence: row.confidence,
    status: "retracted",
    reason,
    createdAt: nowIso,
  });

  invalidateKnowledgeRecallCache(input.botThreadId, row.scope);
  return knowledgeFromRow(
    {
      ...row,
      status: "retracted",
      version: nextVersion,
      updated_at: nowIso,
    },
    nowMs,
  );
});

/**
 * Undo of a memory save: removes its evidence from the row it backs (by id) and from any copy,
 * whatever their status, retracting a row the save alone backed. A retracted current row restores
 * the row it superseded only while that row still has evidence, so an undone fact stays gone.
 */
export const withdrawKnowledgeEvidence = Effect.fn("NukoRsi.withdrawKnowledgeEvidence")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly evidenceRef: string;
    readonly knowledgeId?: string | undefined;
    readonly reason: string;
  },
) {
  const hasTable = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nuko_rsi_knowledge'
  `;
  if (hasTable.length === 0) return;
  // A read error fails the Undo, which stays undoable, rather than reading as nothing to withdraw.
  const rows = yield* sql<{
    readonly id: string;
    readonly bot_thread_id: string;
    readonly evidence_json: string;
    readonly contradicts_id: string | null;
    readonly status: string;
  }>`
    SELECT id, bot_thread_id, evidence_json, contradicts_id, status FROM nuko_rsi_knowledge
    WHERE status != 'retracted'
      AND (
        id = ${input.knowledgeId ?? null}
        OR EXISTS (SELECT 1 FROM json_each(evidence_json) WHERE value = ${input.evidenceRef})
      )
  `;
  for (const row of rows) {
    const evidence = parseEvidence(row.evidence_json);
    if (!evidence.includes(input.evidenceRef)) continue;
    const remaining = evidence.filter((ref) => ref !== input.evidenceRef);
    if (remaining.length > 0) {
      yield* sql`
        UPDATE nuko_rsi_knowledge SET evidence_json = ${encodeRsiJson(remaining)}
        WHERE id = ${row.id}
      `;
      continue;
    }
    yield* retractKnowledge(sql, {
      botThreadId: ThreadId.make(row.bot_thread_id),
      knowledgeId: row.id,
      reason: input.reason,
    });
    if (row.contradicts_id === null || row.status === "contradicted") continue;
    // The fact this one superseded comes back, skipping rows withdrawn since (A -> B -> C with B
    // undone first restores A when C is undone).
    let displaced: KnowledgeRow | undefined;
    const visited = new Set<string>([row.id]);
    for (let nextId: string | null = row.contradicts_id; nextId !== null && !visited.has(nextId);) {
      visited.add(nextId);
      const candidate: KnowledgeRow | undefined = (yield* sql<KnowledgeRow>`
        SELECT * FROM nuko_rsi_knowledge WHERE id = ${nextId} LIMIT 1
      `)[0];
      if (candidate?.status !== "retracted") {
        displaced = candidate?.status === "contradicted" ? candidate : undefined;
        break;
      }
      nextId = candidate.contradicts_id;
    }
    if (displaced === undefined || parseEvidence(displaced.evidence_json).length === 0) continue;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE nuko_rsi_knowledge
      SET status = 'active', version = ${displaced.version + 1}, updated_at = ${nowIso}
      WHERE id = ${displaced.id}
    `;
    yield* insertKnowledgeVersion(sql, {
      knowledgeId: displaced.id,
      version: displaced.version + 1,
      claim: displaced.claim,
      evidenceJson: displaced.evidence_json,
      confidence: displaced.confidence,
      status: "active",
      reason: `restored: ${input.reason}`.slice(0, 300),
      createdAt: nowIso,
    });
    invalidateKnowledgeRecallCache(ThreadId.make(displaced.bot_thread_id), displaced.scope);
  }
  // A minority hypothesis loses the save as an observation; one left without any is resolved.
  const hasHypotheses = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nuko_rsi_minority_hypotheses'
  `;
  if (hasHypotheses.length > 0) {
    const hypotheses = yield* sql<{
      readonly hypothesis_id: string;
      readonly evidence_json: string;
      readonly status: string;
    }>`
      SELECT hypothesis_id, evidence_json, status FROM nuko_rsi_minority_hypotheses
      WHERE status != 'resolved'
        AND EXISTS (SELECT 1 FROM json_each(evidence_json) WHERE value = ${input.evidenceRef})
    `;
    for (const hypothesis of hypotheses) {
      const remaining = parseEvidence(hypothesis.evidence_json).filter(
        (ref) => ref !== input.evidenceRef,
      );
      const status =
        remaining.length === 0
          ? "resolved"
          : remaining.length >= MINORITY_REVISIT_THRESHOLD
            ? hypothesis.status
            : "retained";
      yield* sql`
        UPDATE nuko_rsi_minority_hypotheses
        SET evidence_json = ${encodeRsiJson(remaining)},
            observation_count = ${Math.max(1, remaining.length)},
            status = ${status}
        WHERE hypothesis_id = ${hypothesis.hypothesis_id}
      `;
    }
  }
  // A graph edge the save alone supported ends with it, though its knowledge row may stay.
  const hasEdges = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nuko_kg_edges'
  `;
  if (hasEdges.length === 0) return;
  const edges = yield* sql<{ readonly edge_id: string; readonly evidence_json: string }>`
    SELECT edge_id, evidence_json FROM nuko_kg_edges
    WHERE invalidated_at IS NULL
      AND EXISTS (SELECT 1 FROM json_each(evidence_json) WHERE value = ${input.evidenceRef})
  `;
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  for (const edge of edges) {
    const remaining = parseEvidence(edge.evidence_json).filter((ref) => ref !== input.evidenceRef);
    yield* remaining.length > 0
      ? sql`
          UPDATE nuko_kg_edges SET evidence_json = ${encodeRsiJson(remaining)}
          WHERE edge_id = ${edge.edge_id}
        `
      : sql`
          UPDATE nuko_kg_edges
          SET evidence_json = '[]', invalidated_at = ${nowIso},
              valid_to = COALESCE(valid_to, ${nowIso})
          WHERE edge_id = ${edge.edge_id}
        `;
  }
});

export interface RollbackKnowledgeVersionInput {
  readonly botThreadId: ThreadId;
  readonly knowledgeId: string;
  readonly targetVersion: number;
}

export const rollbackKnowledgeVersion = Effect.fn("NukoRsi.rollbackKnowledgeVersion")(function* (
  sql: SqlClient.SqlClient,
  input: RollbackKnowledgeVersionInput,
) {
  const rows = yield* sql<KnowledgeRow>`
    SELECT * FROM nuko_rsi_knowledge
    WHERE id = ${input.knowledgeId} AND bot_thread_id = ${input.botThreadId}
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return yield* new NukoRsiError({ message: "Knowledge entry not found." });
  }

  const versionRows = yield* sql<KnowledgeVersionRow>`
    SELECT * FROM nuko_rsi_knowledge_versions
    WHERE knowledge_id = ${input.knowledgeId} AND version = ${input.targetVersion}
    LIMIT 1
  `;
  const target = versionRows[0];
  if (target === undefined) {
    return yield* new NukoRsiError({
      message: `Knowledge version ${input.targetVersion} not found for entry ${input.knowledgeId}.`,
    });
  }

  const nextVersion = row.version + 1;
  const now = yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);
  const nowMs = DateTime.toEpochMillis(now);
  const restoredStatus = target.status as RsiKnowledgeStatus;

  yield* sql`
    UPDATE nuko_rsi_knowledge
    SET claim = ${target.claim},
        evidence_json = ${target.evidence_json},
        confidence = ${target.confidence},
        status = ${restoredStatus},
        version = ${nextVersion},
        updated_at = ${nowIso}
    WHERE id = ${row.id}
  `;

  yield* insertKnowledgeVersion(sql, {
    knowledgeId: row.id,
    version: nextVersion,
    claim: target.claim,
    evidenceJson: target.evidence_json,
    confidence: target.confidence,
    status: restoredStatus,
    reason: `rolled back to version ${input.targetVersion}`,
    createdAt: nowIso,
  });

  invalidateKnowledgeRecallCache(input.botThreadId, row.scope);
  return knowledgeFromRow(
    {
      ...row,
      claim: target.claim,
      evidence_json: target.evidence_json,
      confidence: target.confidence,
      status: restoredStatus,
      version: nextVersion,
      updated_at: nowIso,
    },
    nowMs,
  );
});

export const markKnowledgeStale = Effect.fn("NukoRsi.markKnowledgeStale")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly knowledgeId: string;
    readonly reason?: string | undefined;
  },
) {
  const rows = yield* sql<KnowledgeRow>`
    SELECT * FROM nuko_rsi_knowledge
    WHERE id = ${input.knowledgeId} AND bot_thread_id = ${input.botThreadId}
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return yield* new NukoRsiError({ message: "Knowledge entry not found." });
  }
  if (row.status === "retracted") {
    return yield* new NukoRsiError({ message: "Cannot mark a retracted knowledge entry stale." });
  }

  const reason = input.reason?.trim() || "marked stale";
  yield* checkNoSecrets([reason]);

  const nextVersion = row.version + 1;
  const now = yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);
  const nowMs = DateTime.toEpochMillis(now);

  yield* sql`
    UPDATE nuko_rsi_knowledge
    SET status = 'stale',
        version = ${nextVersion},
        updated_at = ${nowIso}
    WHERE id = ${row.id}
  `;

  yield* insertKnowledgeVersion(sql, {
    knowledgeId: row.id,
    version: nextVersion,
    claim: row.claim,
    evidenceJson: row.evidence_json,
    confidence: row.confidence,
    status: "stale",
    reason,
    createdAt: nowIso,
  });

  invalidateKnowledgeRecallCache(input.botThreadId, row.scope);
  return knowledgeFromRow(
    {
      ...row,
      status: "stale",
      version: nextVersion,
      updated_at: nowIso,
    },
    nowMs,
  );
});

const GAP_CONFIDENCE_THRESHOLD = 0.55;

const gapPriority = (status: RsiKnowledgeStatus): number => {
  if (status === "contradicted") return 0;
  if (status === "stale") return 1;
  return 2;
};

export const findKnowledgeGaps = Effect.fn("NukoRsi.findKnowledgeGaps")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  limit = 30,
  allowedProjectIds?: ReadonlyArray<ProjectId>,
) {
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const projectIds = allowedProjectIds === undefined ? undefined : [...new Set(allowedProjectIds)];
  const rows =
    projectIds === undefined
      ? yield* sql<KnowledgeRow>`
          SELECT * FROM nuko_rsi_knowledge
          WHERE bot_thread_id = ${botThreadId} AND status != 'retracted'
          ORDER BY updated_at DESC
        `
      : projectIds.length > 0
        ? yield* sql<KnowledgeRow>`
            SELECT * FROM nuko_rsi_knowledge
            WHERE bot_thread_id = ${botThreadId}
              AND status != 'retracted'
              AND (scope != 'project' OR ${sql.in("project_id", projectIds)})
            ORDER BY updated_at DESC
          `
        : yield* sql<KnowledgeRow>`
            SELECT * FROM nuko_rsi_knowledge
            WHERE bot_thread_id = ${botThreadId}
              AND status != 'retracted'
              AND scope != 'project'
            ORDER BY updated_at DESC
          `;

  return rows
    .map((row) => knowledgeFromRow(row, nowMs))
    .filter(
      (entry) =>
        entry.status === "contradicted" ||
        entry.status === "stale" ||
        entry.effectiveConfidence < GAP_CONFIDENCE_THRESHOLD,
    )
    .toSorted((left, right) => {
      const pDiff = gapPriority(left.status) - gapPriority(right.status);
      if (pDiff !== 0) return pDiff;
      if (left.effectiveConfidence !== right.effectiveConfidence) {
        return left.effectiveConfidence - right.effectiveConfidence;
      }
      return right.updatedAt.localeCompare(left.updatedAt);
    })
    .slice(0, Math.max(1, Math.round(limit)));
});

export const listBotKnowledge = Effect.fn("NukoRsi.listBotKnowledge")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  limit = 100,
) {
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const rows = yield* sql<KnowledgeRow>`
    SELECT * FROM nuko_rsi_knowledge
    WHERE bot_thread_id = ${botThreadId}
    ORDER BY updated_at DESC
    LIMIT ${Math.max(1, Math.round(limit))}
  `;
  return rows.map((row) => knowledgeFromRow(row, nowMs));
});

export const listKnowledgeVersions = Effect.fn("NukoRsi.listKnowledgeVersions")(function* (
  sql: SqlClient.SqlClient,
  knowledgeId: string,
) {
  const rows = yield* sql<KnowledgeVersionRow>`
    SELECT * FROM nuko_rsi_knowledge_versions
    WHERE knowledge_id = ${knowledgeId}
    ORDER BY version DESC
  `;
  return rows.map((row): KnowledgeVersionRecord => ({
    id: row.id,
    knowledgeId: row.knowledge_id,
    version: row.version,
    claim: row.claim,
    evidence: parseEvidence(row.evidence_json),
    confidence: row.confidence,
    status: row.status as RsiKnowledgeStatus,
    reason: row.reason,
    createdAt: row.created_at,
  }));
});

export interface MinorityHypothesisRecord {
  readonly hypothesisId: string;
  readonly knowledgeId: string;
  readonly botThreadId: ThreadId;
  readonly topic: string;
  readonly competingClaim: string;
  readonly evidence: ReadonlyArray<string>;
  readonly observationCount: number;
  readonly confidence: number;
  readonly status: "retained" | "revisit_triggered" | "resolved";
  readonly createdAt: string;
  readonly updatedAt: string;
}

const MINORITY_REVISIT_THRESHOLD = 2;

const ensureMinorityHypothesesTable = Effect.fn("NukoRsi.ensureMinorityHypothesesTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_rsi_minority_hypotheses (
        hypothesis_id TEXT PRIMARY KEY,
        knowledge_id TEXT NOT NULL,
        bot_thread_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        competing_claim TEXT NOT NULL,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        observation_count INTEGER NOT NULL DEFAULT 1,
        confidence REAL NOT NULL DEFAULT 0.5,
        status TEXT NOT NULL DEFAULT 'retained',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_nuko_rsi_minority_bot_status
      ON nuko_rsi_minority_hypotheses (bot_thread_id, status, updated_at DESC)
    `;
});

/**
 * Records or strengthens a competing minority hypothesis against an entrenched knowledge entry.
 * Once `observationCount >= 2`, flips status to `revisit_triggered` so nightly dreaming re-evaluates it.
 */
const recordMinorityHypothesis = Effect.fn("NukoRsi.recordMinorityHypothesis")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly knowledgeId: string;
    readonly botThreadId: ThreadId;
    readonly topic: string;
    readonly competingClaim: string;
    readonly evidence: ReadonlyArray<string>;
    readonly independentEvidence: ReadonlyArray<string>;
    readonly confidence: number;
    readonly nowIso?: string | undefined;
  },
) {
  yield* ensureMinorityHypothesesTable(sql);
  const nowIso = input.nowIso ?? DateTime.formatIso(yield* DateTime.now);
  const existing = yield* sql<{
    readonly hypothesis_id: string;
    readonly competing_claim: string;
    readonly evidence_json: string;
    readonly observation_count: number;
    readonly confidence: number;
    readonly status: string;
  }>`
    SELECT hypothesis_id, competing_claim, evidence_json, observation_count, confidence, status
    FROM nuko_rsi_minority_hypotheses
    WHERE knowledge_id = ${input.knowledgeId}
      AND bot_thread_id = ${input.botThreadId}
      AND status != 'resolved'
    ORDER BY updated_at DESC
    LIMIT 10
  `;

  const match = existing.find(
    (row) => detectClaimRelationship(row.competing_claim, input.competingClaim) === "duplicate",
  );
  if (match !== undefined) {
    const priorEvidence = parseEvidence(match.evidence_json);
    const mergedEvidence = mergeUniqueEvidence(priorEvidence, input.independentEvidence);
    // Only new evidence counts as another observation; replaying one source is not corroboration.
    if (mergedEvidence.length <= priorEvidence.length) return match.hypothesis_id;
    const nextCount = match.observation_count + 1;
    const nextConf = Math.min(0.89, Math.max(match.confidence, input.confidence) + 0.08);
    const nextStatus =
      match.status === "revisit_triggered" || nextCount >= MINORITY_REVISIT_THRESHOLD
        ? "revisit_triggered"
        : "retained";
    yield* sql`
      UPDATE nuko_rsi_minority_hypotheses
      SET evidence_json = ${encodeRsiJson(mergedEvidence)},
          observation_count = ${nextCount},
          confidence = ${nextConf},
          status = ${nextStatus},
          updated_at = ${nowIso}
      WHERE hypothesis_id = ${match.hypothesis_id}
    `;
    return match.hypothesis_id;
  }

  const hypothesisId = `mh_${yield* nextId()}`;
  const evidence = mergeUniqueEvidence([], input.evidence);
  yield* sql`
    INSERT INTO nuko_rsi_minority_hypotheses (
      hypothesis_id, knowledge_id, bot_thread_id, topic, competing_claim,
      evidence_json, observation_count, confidence, status, created_at, updated_at
    ) VALUES (
      ${hypothesisId}, ${input.knowledgeId}, ${input.botThreadId}, ${input.topic.slice(0, 320)},
      ${input.competingClaim.slice(0, 2_000)}, ${encodeRsiJson(evidence)}, 1,
      ${Math.max(0.1, Math.min(0.95, input.confidence))}, 'retained', ${nowIso}, ${nowIso}
    )
  `;
  return hypothesisId;
});

/** Lists minority hypotheses that reached >=2 independent observations (read-only safe). */
export const listTriggeredMinorityHypotheses = Effect.fn("NukoRsi.listTriggeredMinorityHypotheses")(
  function* (sql: SqlClient.SqlClient, botThreadId: ThreadId, limit = 6) {
    const exists = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nuko_rsi_minority_hypotheses'
    `.pipe(
      Effect.map((r) => r.length > 0),
      Effect.orElseSucceed(() => false),
    );
    if (!exists) return [] as ReadonlyArray<MinorityHypothesisRecord>;
    const rows = yield* sql<{
      readonly hypothesis_id: string;
      readonly knowledge_id: string;
      readonly bot_thread_id: string;
      readonly topic: string;
      readonly competing_claim: string;
      readonly evidence_json: string;
      readonly observation_count: number;
      readonly confidence: number;
      readonly status: string;
      readonly created_at: string;
      readonly updated_at: string;
    }>`
      SELECT * FROM nuko_rsi_minority_hypotheses
      WHERE bot_thread_id = ${botThreadId} AND status = 'revisit_triggered'
      ORDER BY observation_count DESC, updated_at DESC
      LIMIT ${Math.max(1, Math.min(20, Math.round(limit)))}
    `.pipe(Effect.orElseSucceed(() => []));

    return rows.map((row): MinorityHypothesisRecord => ({
      hypothesisId: row.hypothesis_id,
      knowledgeId: row.knowledge_id,
      botThreadId: row.bot_thread_id as ThreadId,
      topic: row.topic,
      competingClaim: row.competing_claim,
      evidence: parseEvidence(row.evidence_json),
      observationCount: row.observation_count,
      confidence: row.confidence,
      status: row.status as MinorityHypothesisRecord["status"],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  },
);

export function formatMinorityHypothesesForDream(
  hypotheses: ReadonlyArray<MinorityHypothesisRecord>,
  maxChars = 500,
): string | null {
  if (hypotheses.length === 0) return null;
  const header =
    "Competing minority hypotheses awaiting dream revisit (>=2 independent observations contradicting entrenched facts):\n";
  let out = header;
  for (const h of hypotheses) {
    const line = `- [${h.topic}, obs=${h.observationCount}] ${h.competingClaim.slice(0, 140)}\n`;
    if (out.length + line.length > maxChars) break;
    out += line;
  }
  return out === header ? null : out.trimEnd();
}
