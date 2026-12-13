import type { RsiDomain } from "@t3tools/contracts";

import { ownerWords } from "../owner.ts";
import { holdsSecret } from "./secrets.ts";

/**
 * Deterministic provenance and safety guards for nightly dream consolidation proposals:
 * enforces verbatim quotes from attested owner messages (pre-filtered for question marks,
 * truncation, and explicit conditional keywords), grounded numbers/paths/URLs, secret/hoarding
 * bans, and <=25% shrink.
 */

const QUESTION_MARK = /[?？¿]/u;
const HYPOTHETICAL =
  /\b(?:suppose|imagine|what\s+if|if|hypothetically|pretend|assume\s+for\s+a\s+second|for\s+example|say\s+we|unless|assuming|in\s+case|provided\s+that|subject\s+to|contingent\s+(?:on|upon)|pending\s+(?:approval|confirmation|review|sign-?off)|depending\s+on|barring)\b|(?<![\p{L}\p{M}\p{N}_])(?:supongamos\s+que|imaginemos\s+que|en\s+caso\s+de\s+que|a\s+menos\s+que|siempre\s+y\s+cuando)(?![\p{L}\p{M}\p{N}_])/iu;
// Match a delimited leading `si` clause, not accented `sí` or an all-capitals `SI` name.
const SPANISH_LEADING_IF = /(?:^|[.!;:\n]\s*)[Ss]i[ \t]+[^,;:\n]+[,:]/u;
const LOCATION_PATTERN =
  /https?:\/\/[^\s<>[\]()]+|(?:~\/|\.\.?\/|(?<![\p{L}\p{N}_-])\/[\p{L}\p{N}_.]|[A-Za-z]:\\)[^\s<>[\](),;]*|(?<![\p{L}\p{N}_/@:-])(?:[\p{L}\p{N}._-]+(?:\/[\p{L}\p{N}._-]+)*\/[\p{L}\p{N}_-]+\.[A-Za-z0-9]{1,8}|[\p{L}\p{N}._-]+(?:\/[\p{L}\p{N}._-]+){2,})/gu;
const NUMBER_PATTERN = /(?:(?<![\p{L}\p{N}_])[-−])?\p{N}+(?:[.,:/-]\p{N}+)*%?/gu;
const NEGATIVE_TOOL_CLAIM =
  /\b(?:tool|mcp|server|plugin|integration|connector)\b.{0,40}\b(?:unavailable|missing|failed|broken|offline|disabled|cannot\s+access|no\s+access|not\s+configured|permission\s+denied)\b|\b(?:cannot|can't|unable\s+to|does\s+not\s+have|lacks?)\s+(?:access|permission|connect|reach|call|run)\b.{0,40}\b(?:tool|mcp|api|server|github|behest|calendar|mail|browser)\b/iu;

const MAX_LEARNED = 6;
const MAX_OUTDATED = 5;
const MAX_IDEAS = 3;
const MAX_HYPOTHESES = 4;
const MAX_WEAKNESSES = 4;
const MAX_CLAIM_CHARS = 300;
const MAX_BASIS_CHARS = 240;
const MAX_TEST_PLAN_CHARS = 240;
const MAX_WEAKNESS_TITLE_CHARS = 200;
const MAX_SUMMARY_CHARS = 24_000;
const DREAM_MIN_CONFIDENCE = 0.7;
const ANTI_LOOP_COOLDOWN_REASON = "Recently proposed in a prior dream (anti-loop cooldown).";

const VALID_RSI_DOMAINS: ReadonlySet<string> = new Set<RsiDomain>([
  "software",
  "memory",
  "dreaming",
  "knowledge",
  "behavior",
  "meta_rsi",
]);

export interface DreamLearnedClaim {
  readonly text: string;
  readonly from: ReadonlyArray<number>;
  readonly evidence: ReadonlyArray<string>;
  readonly messages: ReadonlyArray<string>;
  readonly shared?: boolean;
  readonly confidence?: number;
}

export interface DreamOutdatedClaim {
  readonly target: string;
  readonly now: string;
  readonly from: ReadonlyArray<number>;
  readonly evidence: ReadonlyArray<string>;
  readonly messages: ReadonlyArray<string>;
}

export interface DreamIdea {
  readonly text: string;
  readonly from: ReadonlyArray<number>;
  readonly messages: ReadonlyArray<string>;
}

export interface DreamHypothesis {
  readonly text: string;
  readonly basis: string;
  readonly testPlan: string;
  readonly from: ReadonlyArray<number>;
}

export interface DreamWeakness {
  readonly title: string;
  readonly domain: RsiDomain;
  readonly evidence: string;
  readonly severity: number;
}

export interface DreamVerifiedProposals {
  readonly learned: ReadonlyArray<DreamLearnedClaim>;
  readonly outdated: ReadonlyArray<DreamOutdatedClaim>;
  readonly ideas: ReadonlyArray<DreamIdea>;
  readonly hypotheses: ReadonlyArray<DreamHypothesis>;
  readonly weaknesses: ReadonlyArray<DreamWeakness>;
  readonly rejected: ReadonlyArray<{ readonly text: string; readonly reason: string }>;
}

export interface ParseDreamProposalsOptions {
  readonly maxLearned?: number;
  readonly maxOutdated?: number;
  readonly maxIdeas?: number;
  readonly maxHypotheses?: number;
  readonly maxWeaknesses?: number;
  readonly minConfidence?: number;
  readonly suppressedFingerprints?: ReadonlySet<string>;
}

export type DreamCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

const trimTokenPunctuation = (token: string) => token.replace(/[.,:;!?'"]+$/u, "");

const extractTokens = (
  text: string,
  pattern: RegExp,
  preserveCase: boolean,
): ReadonlyArray<string> =>
  Array.from(text.matchAll(pattern), (match) => {
    const cleaned = trimTokenPunctuation(match[0]);
    return preserveCase ? cleaned : cleaned.toLowerCase();
  });

/** Extend existing location matches, whose relative-path branch can end at the first
 * extension or at eight extension characters even while the same token continues. */
function* locationSpans(text: string) {
  let end = 0;
  for (const match of text.matchAll(LOCATION_PATTERN)) {
    const offset = match.index;
    if (offset < end) continue;
    end = offset + match[0].length;
    const tail = /^[\p{L}\p{M}\p{N}._/-]+/u.exec(text.slice(end))?.[0];
    if (tail !== undefined) end += tail.length;
    yield [offset, trimTokenPunctuation(text.slice(offset, end))] as const;
  }
}

const attestQuotedLocations = (ownerMessage: string, quote: string, missing: Set<string>): void => {
  const quoted = Array.from(locationSpans(quote)).filter(([, token]) => missing.has(token));
  if (quoted.length === 0) return;

  const source = new Map(locationSpans(ownerMessage));
  // A literal quote can occur more than once; only a full path/URL at the same offset can
  // attest a detail. One clipped detail must not invalidate other whole tokens in the quote.
  for (
    let start = ownerMessage.indexOf(quote);
    start !== -1 && missing.size > 0;
    start = ownerMessage.indexOf(quote, start + 1)
  ) {
    for (const [offset, token] of quoted) {
      if (source.get(start + offset) === token) missing.delete(token);
    }
  }
};

const cleanSentence = (raw: unknown, maxChars = MAX_CLAIM_CHARS): string =>
  typeof raw === "string"
    ? raw
        .replace(/\s+/gu, " ")
        .replace(/^\s*(?:[-*•]|\d+[.)])\s+/u, "")
        .trim()
        .slice(0, maxChars)
    : "";

/**
 * Normalized lowercase alphanumeric fingerprint used to suppress repeated unacted proposals
 * across consecutive nightly dreams within the anti-loop cooldown window.
 */
export function dreamProposalFingerprint(kind: string, text: string): string {
  const normalizedKind = kind
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "")
    .slice(0, 32);
  const normalizedText = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ")
    .slice(0, 160);
  return `${normalizedKind}:${normalizedText}`;
}

export function collectDreamProposalFingerprints(
  proposals: DreamVerifiedProposals,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const add = (kind: string, text: string) => {
    const fp = dreamProposalFingerprint(kind, text);
    if (!fp.endsWith(":")) seen.add(fp);
  };
  for (const item of proposals.learned) add("learned", item.text);
  for (const item of proposals.outdated) add("outdated", `${item.target} ${item.now}`);
  for (const item of proposals.ideas) add("idea", item.text);
  for (const item of proposals.hypotheses) add("hypothesis", item.text);
  for (const item of proposals.weaknesses) add("weakness", item.title);
  return Array.from(seen);
}

const isSuppressed = (
  suppressed: ReadonlySet<string> | undefined,
  kinds: ReadonlyArray<string>,
  text: string,
): boolean => {
  if (suppressed === undefined || suppressed.size === 0) return false;
  return kinds.some((kind) => suppressed.has(dreamProposalFingerprint(kind, text)));
};

const failsSafetyCheck = (raw: unknown, cleaned: string): boolean => {
  const rawText = typeof raw === "string" ? raw : "";
  return (
    holdsSecret(rawText) ||
    holdsSecret(cleaned) ||
    NEGATIVE_TOOL_CLAIM.test(rawText) ||
    NEGATIVE_TOOL_CLAIM.test(cleaned)
  );
};

const isTruncatedMessage = (text: string): boolean => {
  const trimmed = text.trim();
  return trimmed.endsWith("…") || trimmed.endsWith("...");
};

/**
 * Deterministic provenance and punctuation/conditional pre-filter for a quote inside an attested
 * owner message. Unpunctuated questions and subtler caveats are judged by the Bot from the owner's
 * full attested message included in the wake summary.
 */
export function statedInOwnerMessage(ownerMessage: string, quote: string): boolean {
  const trimmed = quote.trim();
  const message = ownerMessage.trim();
  if (trimmed.length < 3 || !message.includes(trimmed)) return false;
  if (isTruncatedMessage(message)) return false;
  return (
    !QUESTION_MARK.test(message) && !HYPOTHETICAL.test(message) && !SPANISH_LEADING_IF.test(message)
  );
}

/**
 * One closing "(<owner>, message [n])" at the very end of a claim cites its own `from` index, so
 * that note alone skips number grounding; numbers anywhere else are still grounded.
 */
const sourceNote = (): RegExp =>
  new RegExp(
    String.raw`(?<=\s)\(\s*${ownerWords().Name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")},\s*(?:messages?|msgs?)\s*((?:\[\s*\d+\s*\]|\d+)(?:\s*(?:,|and|&)\s*(?:\[\s*\d+\s*\]|\d+))*)\s*\)(?=[\s.!]*$)`,
    "iu",
  );
const withoutCitedIndices = (text: string, from: ReadonlyArray<number> | undefined): string =>
  // A claim at the length cap may have been clipped, so its end is not known to close it. The
  // clip can leave one trailing space that is trimmed later, hence the one-character margin.
  from === undefined || from.length === 0 || text.length >= MAX_CLAIM_CHARS - 1
    ? text
    : text.replace(sourceNote(), (note, indices: string) =>
        (indices.match(/\d+/gu) ?? []).every((index) => from.includes(Number(index))) ? " " : note,
      );

/**
 * Verifies a single dream claim against attested owner messages, secret guards, anti-hoarding
 * rules, and grounded numbers/paths/URLs (preserving sign and path case).
 */
export function verifyDreamClaim(input: {
  readonly text: string;
  readonly evidence: ReadonlyArray<string> | undefined;
  readonly from?: ReadonlyArray<number> | undefined;
  readonly ownerMessages: ReadonlyArray<string>;
  readonly shared?: boolean | undefined;
}): DreamCheckResult {
  const text = input.text.trim();
  if (text === "") return { ok: false, reason: "Claim is empty." };
  if (input.shared === true) {
    return { ok: false, reason: "Dream runs never auto-write shared memory." };
  }
  if (holdsSecret(text)) {
    return { ok: false, reason: "Claim contains a secret or credential." };
  }
  if (NEGATIVE_TOOL_CLAIM.test(text)) {
    return {
      ok: false,
      reason: "Negative tool or capability failure claims are not durable memories.",
    };
  }
  const evidence = input.evidence;
  if (evidence === undefined || evidence.length === 0) {
    return { ok: false, reason: "Claim has no verbatim owner evidence." };
  }
  if (input.from !== undefined && input.from.length !== evidence.length) {
    return { ok: false, reason: "Evidence quotes must match cited message indices one-to-one." };
  }
  const missingLocations = new Set(Array.from(locationSpans(text), ([, token]) => token));
  for (let index = 0; index < evidence.length; index += 1) {
    const quote = evidence[index]?.trim() ?? "";
    if (quote === "") return { ok: false, reason: "Evidence quote is empty." };
    if (holdsSecret(quote)) {
      return { ok: false, reason: "Evidence quote contains a secret or credential." };
    }
    const candidates =
      input.from !== undefined
        ? (() => {
            const msgIndex = input.from[index];
            if (msgIndex === undefined || !Number.isInteger(msgIndex)) return [];
            const msg = input.ownerMessages[msgIndex - 1];
            return msg === undefined ? [] : [msg];
          })()
        : input.ownerMessages;
    let attested = false;
    for (const message of candidates) {
      if (!statedInOwnerMessage(message, quote)) continue;
      attested = true;
      if (missingLocations.size === 0) break;
      attestQuotedLocations(message, quote, missingLocations);
    }
    if (!attested) {
      return {
        ok: false,
        reason: "Evidence quote was not stated declaratively by the owner in the cited message.",
      };
    }
  }
  const combinedEvidence = evidence.join("\n");
  for (const [pattern, preserveCase] of [
    [NUMBER_PATTERN, false],
    [LOCATION_PATTERN, true],
  ] as const) {
    const comparisonKey = (token: string) =>
      pattern === NUMBER_PATTERN ? token.replace(/^−/u, "-") : token;
    const allowed = new Set(
      extractTokens(combinedEvidence, pattern, preserveCase).map(comparisonKey),
    );
    const checked = pattern === NUMBER_PATTERN ? withoutCitedIndices(text, input.from) : text;
    for (const token of extractTokens(checked, pattern, preserveCase)) {
      if (!allowed.has(comparisonKey(token))) {
        return {
          ok: false,
          reason: `Detail "${token}" does not appear in the cited owner quotes.`,
        };
      }
    }
  }
  // The earlier checks retain validation order. A lexical location match also needs a
  // complete token at the same position in an eligible occurrence of the cited quote.
  const missingLocation = missingLocations.values().next().value;
  if (missingLocation !== undefined) {
    return {
      ok: false,
      reason: `Detail "${missingLocation}" does not appear in the cited owner quotes.`,
    };
  }
  return { ok: true };
}

/**
 * Prevents catastrophic truncation when consolidating preferences.md or Bot notes: refuses rewrites
 * that drop more than `maxLossRatio` (default 25%) of non-whitespace content in a single pass.
 */
export function checkDreamShrinkGuard(
  before: string,
  after: string,
  maxLossRatio = 0.25,
): DreamCheckResult {
  const beforeLen = before.replace(/\s+/gu, "").length;
  if (beforeLen === 0) return { ok: true };
  const afterLen = after.replace(/\s+/gu, "").length;
  const lossRatio = (beforeLen - afterLen) / beforeLen;
  if (lossRatio > maxLossRatio) {
    return {
      ok: false,
      reason: `Rewrite drops ${Math.round(lossRatio * 100)}% of content (max allowed ${Math.round(maxLossRatio * 100)}%).`,
    };
  }
  return { ok: true };
}

const extractJsonObject = (raw: string): Record<string, unknown> | null => {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  if (!candidate.startsWith("{") || !candidate.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(candidate);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const strictCitedIndices = (
  raw: unknown,
  max: number,
  min: number,
): ReadonlyArray<number> | null => {
  if (!Array.isArray(raw) || raw.length < min) return null;
  const seen = new Set<number>();
  const result: Array<number> = [];
  for (const item of raw) {
    const value =
      typeof item === "string" && /^\d+$/u.test(item.trim()) ? Number(item.trim()) : item;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
      return null;
    }
    if (seen.has(value)) return null;
    seen.add(value);
    result.push(value);
  }
  return result;
};

const stringArray = (raw: unknown): ReadonlyArray<string> | undefined =>
  Array.isArray(raw) && raw.every((item) => typeof item === "string") ? raw : undefined;

const validOutdatedTarget = (target: string, allowedNoteSlugs?: ReadonlySet<string>): boolean => {
  if (target === "" || holdsSecret(target)) return false;
  if (target === "preferences.md") return true;
  if (allowedNoteSlugs === undefined) return false;
  return allowedNoteSlugs.has(target);
};

/**
 * Parses a structured JSON dream reply and filters every item through deterministic checks.
 * Returns `null` when the reply is not a structured JSON dream payload.
 */
export function parseDreamProposals(
  raw: string,
  ownerMessages: ReadonlyArray<string>,
  allowedNoteSlugs?: ReadonlySet<string>,
  options?: ParseDreamProposalsOptions,
): DreamVerifiedProposals | null {
  const parsed = extractJsonObject(raw);
  if (parsed === null) return null;
  if (
    !Array.isArray(parsed["learned"]) &&
    !Array.isArray(parsed["outdated"]) &&
    !Array.isArray(parsed["ideas"]) &&
    !Array.isArray(parsed["hypotheses"]) &&
    !Array.isArray(parsed["weaknesses"])
  ) {
    return null;
  }
  const maxLearned = options?.maxLearned ?? MAX_LEARNED;
  const maxOutdated = options?.maxOutdated ?? MAX_OUTDATED;
  const maxIdeas = options?.maxIdeas ?? MAX_IDEAS;
  const maxHypotheses = options?.maxHypotheses ?? MAX_HYPOTHESES;
  const maxWeaknesses = options?.maxWeaknesses ?? MAX_WEAKNESSES;
  const minConfidence = options?.minConfidence ?? DREAM_MIN_CONFIDENCE;
  const suppressedFingerprints = options?.suppressedFingerprints;

  const learned: Array<DreamLearnedClaim> = [];
  const outdated: Array<DreamOutdatedClaim> = [];
  const ideas: Array<DreamIdea> = [];
  const hypotheses: Array<DreamHypothesis> = [];
  const weaknesses: Array<DreamWeakness> = [];
  const rejected: Array<{ readonly text: string; readonly reason: string }> = [];

  for (const item of Array.isArray(parsed["learned"]) ? parsed["learned"] : []) {
    if (learned.length >= maxLearned || item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const text = cleanSentence(record["text"]);
    const from = strictCitedIndices(record["from"], ownerMessages.length, 1);
    const evidence = stringArray(record["evidence"]);
    const rawConfidence = record["confidence"];
    const shared = record["shared"] === true || record["aboutUser"] === true;
    if (text === "") continue;
    if (rawConfidence !== undefined) {
      if (
        typeof rawConfidence !== "number" ||
        !Number.isFinite(rawConfidence) ||
        rawConfidence < minConfidence ||
        rawConfidence > 1
      ) {
        rejected.push({
          text,
          reason: `Confidence ${String(rawConfidence)} must be between ${minConfidence} and 1.`,
        });
        continue;
      }
    }
    if (from === null) {
      rejected.push({ text, reason: "Invalid or duplicate owner message citations." });
      continue;
    }
    const check = verifyDreamClaim({ text, evidence, from, ownerMessages, shared });
    if (!check.ok) {
      rejected.push({ text, reason: check.reason });
      continue;
    }
    if (isSuppressed(suppressedFingerprints, ["learned"], text)) {
      rejected.push({ text, reason: ANTI_LOOP_COOLDOWN_REASON });
      continue;
    }
    learned.push({
      text,
      from,
      evidence: evidence!,
      messages: from.map((idx) => ownerMessages[idx - 1]!),
      ...(rawConfidence === undefined ? {} : { confidence: rawConfidence }),
    });
  }

  for (const item of Array.isArray(parsed["outdated"]) ? parsed["outdated"] : []) {
    if (outdated.length >= maxOutdated || item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const target = cleanSentence(record["target"]);
    const now = cleanSentence(record["now"]);
    const from = strictCitedIndices(record["from"], ownerMessages.length, 1);
    const evidence = stringArray(record["evidence"]);
    if (target === "" || now === "") continue;
    if (!validOutdatedTarget(target, allowedNoteSlugs)) {
      rejected.push({
        text: now,
        reason: `Target "${holdsSecret(target) ? "[redacted]" : target}" is not preferences.md or an active note from the snapshot.`,
      });
      continue;
    }
    if (from === null) {
      rejected.push({ text: now, reason: "Invalid or duplicate owner message citations." });
      continue;
    }
    const check = verifyDreamClaim({ text: now, evidence, from, ownerMessages });
    if (!check.ok) {
      rejected.push({ text: now, reason: check.reason });
      continue;
    }
    if (
      isSuppressed(suppressedFingerprints, ["outdated"], `${target} ${now}`) ||
      isSuppressed(suppressedFingerprints, ["outdated"], now)
    ) {
      rejected.push({ text: now, reason: ANTI_LOOP_COOLDOWN_REASON });
      continue;
    }
    outdated.push({
      target,
      now,
      from,
      evidence: evidence!,
      messages: from.map((idx) => ownerMessages[idx - 1]!),
    });
  }

  for (const item of Array.isArray(parsed["ideas"]) ? parsed["ideas"] : []) {
    if (ideas.length >= maxIdeas || item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const text = cleanSentence(record["text"]);
    const from = strictCitedIndices(record["from"], ownerMessages.length, 2);
    if (text === "") continue;
    if (from === null) {
      rejected.push({
        text,
        reason: "Recurring ideas must cite at least 2 distinct owner messages.",
      });
      continue;
    }
    if (holdsSecret(text) || NEGATIVE_TOOL_CLAIM.test(text)) {
      rejected.push({ text, reason: "Idea failed secret or anti-hoarding check." });
      continue;
    }
    const citedMessages = from.map((idx) => ownerMessages[idx - 1]!);
    if (citedMessages.some(isTruncatedMessage)) {
      rejected.push({ text, reason: "Idea cites a truncated owner message." });
      continue;
    }
    if (isSuppressed(suppressedFingerprints, ["idea", "ideas"], text)) {
      rejected.push({ text, reason: ANTI_LOOP_COOLDOWN_REASON });
      continue;
    }
    ideas.push({ text, from, messages: citedMessages });
  }

  for (const item of Array.isArray(parsed["hypotheses"]) ? parsed["hypotheses"] : []) {
    if (hypotheses.length >= maxHypotheses || item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const text = cleanSentence(record["text"], MAX_CLAIM_CHARS);
    const basis = cleanSentence(record["basis"], MAX_BASIS_CHARS);
    const testPlan = cleanSentence(record["testPlan"], MAX_TEST_PLAN_CHARS);
    if (text === "") continue;
    if (
      failsSafetyCheck(record["text"], text) ||
      failsSafetyCheck(record["basis"], basis) ||
      failsSafetyCheck(record["testPlan"], testPlan)
    ) {
      rejected.push({ text, reason: "Hypothesis failed secret or anti-hoarding check." });
      continue;
    }
    if (basis === "" || testPlan === "") {
      rejected.push({
        text,
        reason: "Hypothesis must include non-empty basis and testPlan.",
      });
      continue;
    }
    const from =
      record["from"] === undefined
        ? []
        : strictCitedIndices(record["from"], ownerMessages.length, 0);
    if (from === null) {
      rejected.push({ text, reason: "Invalid or duplicate owner message citations." });
      continue;
    }
    if (isSuppressed(suppressedFingerprints, ["hypothesis", "hypotheses"], text)) {
      rejected.push({ text, reason: ANTI_LOOP_COOLDOWN_REASON });
      continue;
    }
    hypotheses.push({ text, basis, testPlan, from });
  }

  for (const item of Array.isArray(parsed["weaknesses"]) ? parsed["weaknesses"] : []) {
    if (weaknesses.length >= maxWeaknesses || item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const title = cleanSentence(record["title"], MAX_WEAKNESS_TITLE_CHARS);
    const evidence = cleanSentence(record["evidence"], MAX_CLAIM_CHARS);
    const rawDomain = typeof record["domain"] === "string" ? record["domain"].trim() : "";
    if (title === "") continue;
    if (
      failsSafetyCheck(record["title"], title) ||
      failsSafetyCheck(record["evidence"], evidence)
    ) {
      rejected.push({ text: title, reason: "Weakness failed secret or anti-hoarding check." });
      continue;
    }
    if (evidence === "") {
      rejected.push({ text: title, reason: "Weakness must include non-empty evidence." });
      continue;
    }
    if (!VALID_RSI_DOMAINS.has(rawDomain)) {
      rejected.push({
        text: title,
        reason: `Weakness domain "${holdsSecret(rawDomain) ? "[redacted]" : rawDomain}" is not a valid RSI domain.`,
      });
      continue;
    }
    const rawSeverity = record["severity"];
    const severity =
      typeof rawSeverity === "number" && Number.isFinite(rawSeverity)
        ? Math.min(5, Math.max(1, Math.round(rawSeverity)))
        : 2;
    if (isSuppressed(suppressedFingerprints, ["weakness", "weaknesses"], title)) {
      rejected.push({ text: title, reason: ANTI_LOOP_COOLDOWN_REASON });
      continue;
    }
    weaknesses.push({
      title,
      domain: rawDomain as RsiDomain,
      evidence,
      severity,
    });
  }

  return { learned, outdated, ideas, hypotheses, weaknesses, rejected };
}

const formatCitationRefs = (from: ReadonlyArray<number>): string =>
  from.map((idx) => `[${idx}]`).join(", ");

const formatAttestedMessageLine = (idx: number, message: string): string =>
  `- [${idx}] "${message.trim()}"`;

/**
 * Formats filtered dream proposals for the Bot's wake turn; null when nothing survived checks.
 * Includes each cited attested message from the owner once (referenced by index) and keeps total
 * output well below the 120,000-char orchestrator message cap without truncating messages.
 */
export function formatVerifiedDreamSummary(proposals: DreamVerifiedProposals): string | null {
  const hypotheses = proposals.hypotheses ?? [];
  const weaknesses = proposals.weaknesses ?? [];
  if (
    proposals.learned.length === 0 &&
    proposals.outdated.length === 0 &&
    proposals.ideas.length === 0 &&
    hypotheses.length === 0 &&
    weaknesses.length === 0
  ) {
    return null;
  }
  const { name, possessive } = ownerWords();
  const intro = `Each item below cites unclipped attested message(s) sent by ${name}. Candidate memories and outdated-entry proposals are pre-filtered for question marks, truncation, and common conditional wording; recurring ideas cite unclipped messages without conditional filtering. Read ${possessive} full message(s) below to confirm they state a settled fact rather than a question, condition, or caveat before saving. Dream summaries and ideas are unverified model proposals; never write shared memory during a dream wake.`;

  const includedMessages = new Map<number, string>();
  const keptLearned: Array<string> = [];
  const keptOutdated: Array<string> = [];
  const keptIdeas: Array<string> = [];
  const keptHypotheses: Array<string> = [];
  const keptWeaknesses: Array<string> = [];

  // Reserve space for section headings and separators.
  let usedChars = intro.length + 512;

  const tryAddCited = (
    from: ReadonlyArray<number>,
    messages: ReadonlyArray<string>,
    lineCost: number,
  ): boolean => {
    let addedCost = lineCost;
    const pending = new Map<number, string>();
    from.forEach((idx, pos) => {
      const msg = messages[pos];
      if (msg === undefined || includedMessages.has(idx) || pending.has(idx)) return;
      pending.set(idx, msg);
      addedCost += formatAttestedMessageLine(idx, msg).length + 1;
    });
    if (usedChars + addedCost > MAX_SUMMARY_CHARS) return false;
    for (const [idx, msg] of pending) includedMessages.set(idx, msg);
    usedChars += addedCost;
    return true;
  };

  for (const item of proposals.learned) {
    const line = `- Cites ${formatCitationRefs(item.from)} | Unverified proposal: ${item.text}`;
    if (tryAddCited(item.from, item.messages, line.length + 1)) keptLearned.push(line);
  }
  for (const item of proposals.outdated) {
    const line = `- Target: ${item.target} | Cites ${formatCitationRefs(item.from)} | Unverified proposal: ${item.now}`;
    if (tryAddCited(item.from, item.messages, line.length + 1)) keptOutdated.push(line);
  }
  for (const item of proposals.ideas) {
    const line = `- Cites ${formatCitationRefs(item.from)} | ${item.text}`;
    if (tryAddCited(item.from, item.messages, line.length + 1)) keptIdeas.push(line);
  }
  for (const item of hypotheses) {
    const citePrefix = item.from.length > 0 ? `Cites ${formatCitationRefs(item.from)} | ` : "";
    const line = `- ${citePrefix}${item.text} (basis: ${item.basis}; test: ${item.testPlan})`;
    if (usedChars + line.length + 1 <= MAX_SUMMARY_CHARS) {
      usedChars += line.length + 1;
      keptHypotheses.push(line);
    }
  }
  for (const item of weaknesses) {
    const line = `- [${item.domain}, sev ${item.severity}/5] ${item.title}: ${item.evidence}`;
    if (usedChars + line.length + 1 <= MAX_SUMMARY_CHARS) {
      usedChars += line.length + 1;
      keptWeaknesses.push(line);
    }
  }

  if (
    keptLearned.length === 0 &&
    keptOutdated.length === 0 &&
    keptIdeas.length === 0 &&
    keptHypotheses.length === 0 &&
    keptWeaknesses.length === 0
  ) {
    return null;
  }

  const sections: Array<string> = [intro];
  if (includedMessages.size > 0) {
    const sorted = Array.from(includedMessages.entries()).toSorted((a, b) => a[0] - b[0]);
    sections.push(
      [
        `Full attested messages from ${name}:`,
        ...sorted.map(([idx, msg]) => formatAttestedMessageLine(idx, msg)),
      ].join("\n"),
    );
  }
  if (keptLearned.length > 0) {
    sections.push(
      [
        `Candidate memories (check ${possessive} full message above before saving):`,
        ...keptLearned,
      ].join("\n"),
    );
  }
  if (keptOutdated.length > 0) {
    sections.push(
      [
        `Possibly outdated preferences or notes (check ${possessive} full message above before editing):`,
        ...keptOutdated,
      ].join("\n"),
    );
  }
  if (keptIdeas.length > 0) {
    sections.push(
      [
        `Unverified recurring workflow ideas (propose to ${name} only if helpful):`,
        ...keptIdeas,
      ].join("\n"),
    );
  }
  if (keptHypotheses.length > 0) {
    sections.push(["Hypotheses to test:", ...keptHypotheses].join("\n"));
  }
  if (keptWeaknesses.length > 0) {
    sections.push(["Weaknesses spotted:", ...keptWeaknesses].join("\n"));
  }
  return sections.join("\n\n");
}
