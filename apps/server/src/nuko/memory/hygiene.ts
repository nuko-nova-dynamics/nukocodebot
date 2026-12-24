import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import {
  accountsMatch,
  evaluateMemoryScope,
  extractAccountTokens,
  extractMachineMentions,
  extractPurposeCategories,
  extractServiceMentions,
  stripMemoryEnvelope,
} from "./scope.ts";

/** Clips text to at most `limit` UTF-16 code units without splitting a UTF-16 surrogate pair. */
export function clipMemoryText(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  const cut = Math.max(0, limit - 1);
  return `${text.slice(0, splitsSurrogatePair(text, cut) ? cut - 1 : cut)}…`;
}

/** How long a status line ("the deletion is running") is worth showing before each turn. */
const STATUS_LIFETIME_MS = 24 * 60 * 60 * 1_000;

// Graphiti's dates, which `datedFact` appends, are not part of what a fact says.
const DATE_SUFFIX = /\s*\((?:true from|true since|no longer true since|learned) [^)]*\)$/u;
// Hindsight recall displays optional `| When: ... | Where: ...` context after the fact text.
const RECALL_META_SUFFIX = /\s*\|\s*(?:When|Where):[\s\S]*$/iu;
// Trailing temporary-fact expiry written by `t3_bot_remember` / `t3_bot_share`.
const UNTIL_SUFFIX = /\s*\(until\s+(\d{4}-\d{2}-\d{2})\)\.?\s*$/iu;

/** Removes trailing `| When: ... | Where: ...` recall annotations when quoting a line to forget. */
export function stripRecallMetaSuffix(text: string): string {
  return text.replace(RECALL_META_SUFFIX, "").trim();
}

/**
 * A quoted recall line without the `| When: …` context Hindsight's recall adds. A line that ends
 * with Graphiti's dates is Graphiti's, whose fact may itself hold such text, so it stays whole.
 */
export function stripQuoteContext(text: string): string {
  return carriesDates(text) ? text.trim() : stripRecallMetaSuffix(text);
}

export const carriesDates = (text: string): boolean => DATE_SUFFIX.test(text.trim());

export const recalledWords = (text: string): string =>
  stripQuoteContext(text).replace(DATE_SUFFIX, "");

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/u;

/**
 * End of `day` (`YYYY-MM-DD`) in `Etc/GMT+12` (UTC+12h into the next day), so no timezone
 * prematurely expires a fact on its own end date. Returns undefined for invalid calendar dates.
 */
export function isoDayEndMs(day: string): number | undefined {
  const match = ISO_DAY.exec(day.trim());
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  if (month < 1 || month > 12 || date < 1) return undefined;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  if (date > maxDay) return undefined;
  return Date.UTC(year, month - 1, date + 1, 12, 0, 0);
}

/** Trailing valid `(until YYYY-MM-DD)` expiry carried at the end of `text`, in epoch ms. */
export function expiryFromText(text: string): number | undefined {
  const stripped = text.replace(DATE_SUFFIX, "");
  const match = UNTIL_SUFFIX.exec(stripped);
  return match === null ? undefined : isoDayEndMs(match[1] ?? "");
}

/** nuko: The valid `YYYY-MM-DD` of a trailing `(until …)` suffix, as remember and share write it. */
export function untilDayFromText(text: string): string | undefined {
  const day = UNTIL_SUFFIX.exec(text.replace(DATE_SUFFIX, ""))?.[1];
  return day !== undefined && isoDayEndMs(day) !== undefined ? day : undefined;
}

/** Appends `(until YYYY-MM-DD)` when `until` is a valid ISO day not already carried in `text`. */
export function formatWithUntil(text: string, until?: string | undefined): string | undefined {
  if (until === undefined) return text;
  const trimmed = until.trim();
  if (isoDayEndMs(trimmed) === undefined) return undefined;
  const tag = `(until ${trimmed})`;
  return text.toLowerCase().includes(tag.toLowerCase()) ? text : `${text.trimEnd()} ${tag}`;
}
// Work in progress, which is true for hours, not days: the verb ends its clause ("the deletion is
// running", "is waiting on approval"), unlike "is running PostgreSQL 16" or "is running on Linux".
const STATUS =
  /\b(?:is|are|was|were) (?:still |now |currently )?(?:(?:running|in progress|in flight|underway|ongoing|starting|being \w+)(?=\s*(?:$|[.,;:!)]|(?:for|since|until)\b))|(?:pending|queued)(?=\s*(?:$|[.,;:!)]|(?:for|since|until)\b))|waiting(?=\s*(?:$|[.,;:!)]|(?:on|for|since|until)\b)))/iu;

// Negative-readiness phrases explicitly marked temporary with "yet" ("is not yet set up",
// "isn't live yet", "has not yet been purchased"); durable negations without "yet" stay kept.
const NOT_YET_MILESTONE =
  "(?:set\\s+up|configured|deployed|built|live|up|running|ready|purchased|bought|paid|approved|confirmed|enabled|active|operational|installed|migrated|completed|finished|merged|shipped)";
const NOT_YET_STATUS = new RegExp(
  String.raw`(?:\b(?:is|are|was|were)\s+(?:still\s+|currently\s+)?(?:not\s+yet\s+${NOT_YET_MILESTONE}|not\s+${NOT_YET_MILESTONE}\s+yet)|\b(?:isn't|aren't|wasn't|weren't)\s+(?:yet\s+${NOT_YET_MILESTONE}|${NOT_YET_MILESTONE}\s+yet)|\b(?:has|have|had)\s+not\s+(?:yet\s+been\s+${NOT_YET_MILESTONE}|been\s+${NOT_YET_MILESTONE}\s+yet)|\b(?:hasn't|haven't|hadn't)\s+(?:yet\s+been\s+${NOT_YET_MILESTONE}|been\s+${NOT_YET_MILESTONE}\s+yet))\b`,
  "iu",
);

// Keep Spanish recognition to atomic progress reports, not embedded quotes or conditionals.
const SPANISH_PROGRESS =
  /^(?:la (?:migración|transferencia) (?:sigue|está)|estado de la (?:migración|transferencia):) en curso\.?$/iu;

// Words that change no fact. "on" is not one: "on" and "off" are two states.
const FILLER = new Set(
  "a an the is are was were be been of to in at for still now currently also just that this it its".split(
    " ",
  ),
);

// Punctuation at a word's edges, which never decides whether two lines say the same. Sentence
// marks only end a word: "!=", "./dist" and ".env" start with one.
const EDGE = /^['"‘“”([{]+|[.,;:!?'"‘“”)\]}…]+$/gu;

// A plain multi-component POSIX path, not a slash command, network path or URL.
const ABSOLUTE_PATH = /^\/(?:[\p{L}\p{N}._-]+\/)+[\p{L}\p{N}._-]+\/?$/u;

/**
 * What `nearDuplicate` compares: the line's words, split only at spaces, so a symbol stays with the
 * text it touches ("release*" is not "*backup*", "$500" is not "€500"). When unsure, two lines
 * stay apart: a missed repeat costs a line, a false match hides or retires a fact.
 * Callers can opt in to preserving the case of plain absolute path tokens.
 */
export function factWords(
  text: string,
  mode: "ordinary" | "casefulPaths" = "ordinary",
): ReadonlyArray<string> {
  const body = text
    .replace(DATE_SUFFIX, "")
    .replace(UNTIL_SUFFIX, "")
    // Markdown code marks only format a word.
    .replace(/`/gu, "");
  const sourceWords =
    mode === "casefulPaths" && body.includes("/") ? body.split(/\s+/u) : undefined;
  return (
    body
      .toLowerCase()
      // A curly apostrophe is the same letter: "don’t" is "don't".
      .replace(/’/gu, "'")
      .split(/\s+/u)
      .map((word, index) => {
        const original = sourceWords?.[index]?.replace(EDGE, "");
        return original !== undefined && ABSOLUTE_PATH.test(original)
          ? original
          : word.replace(EDGE, "");
      })
      // A dash on its own separates ("500 - 600", a list item); it says nothing.
      .filter((word) => word !== "" && !/^[-‐–—]+$/u.test(word) && !FILLER.has(word))
  );
}

// Words that turn a fact into another when added: negations and connectors ("Alice and Bob" is
// not "Alice or Bob"). Any other extra word must be plain letters; "isn't" or "backup*" is not.
const CHANGES_MEANING = new Set([
  "not",
  "no",
  "never",
  "without",
  "nor",
  "off",
  "minus",
  "and",
  "or",
  "but",
  "unless",
  "except",
  "only",
  // These Spanish negations can reverse an otherwise identical claim.
  "nunca",
  "jamás",
]);

// In recall, don't discard a restriction just because one result omits it. "Solo" can also
// mean "alone"; either reading can matter. Legacy metadata and write matching keep their rules.
const RECALL_RESTRICTIONS = new Set(["sin", "solo", "sólo"]);

/**
 * Two lines say nearly the same thing: one's words, in order and ignoring case, punctuation,
 * filler and Graphiti's dates, all appear in the other, which adds at most a quarter more and no
 * negation or connector. A changed or moved word ("Monday" for "Tuesday") always makes two facts.
 */
export function nearDuplicate(a: string, b: string) {
  return sameFact(factWords(a), factWords(b));
}

export function sameFact(a: ReadonlyArray<string>, b: ReadonlyArray<string>, purpose?: "recall") {
  const [small, large] = a.length <= b.length ? [a, b] : [b, a];
  if (small.length === 0 || small.length / large.length < 0.75) return false;
  let next = 0;
  for (const word of large) {
    if (word === small[next]) next += 1;
    // An extra word that is not plain letters changes the fact: "500" is not "1,500", "50%" is not "50".
    else if (
      CHANGES_MEANING.has(word) ||
      (purpose === "recall" && RECALL_RESTRICTIONS.has(word)) ||
      !/^\p{L}+$/u.test(word)
    )
      return false;
  }
  return next === small.length;
}

/** The same words in the same order, filler aside: what a write may treat as one fact. */
export function sameWording(a: string, b: string) {
  return factWords(a).join(" ") === factWords(b).join(" ");
}

const SUMMARY_GLUE = new Set([
  "on",
  "by",
  "from",
  "with",
  "both",
  "and",
  "or",
  "into",
  "over",
  "after",
  "before",
  "about",
  "using",
  "use",
  "avoid",
  "any",
  "all",
  "so",
  "as",
  "per",
  "via",
]);

const NEGATION_WORDS = new Set([
  "not",
  "no",
  "never",
  "without",
  "nor",
  "don't",
  "doesn't",
  "isn't",
  "aren't",
]);

const summaryContentWords = (text: string): ReadonlySet<string> =>
  new Set(
    factWords(stripRecallMetaSuffix(text)).filter(
      (word) => !SUMMARY_GLUE.has(word) && !NEGATION_WORDS.has(word) && word.length >= 2,
    ),
  );

const hasNegation = (text: string): boolean =>
  factWords(stripRecallMetaSuffix(text)).some((word) => NEGATION_WORDS.has(word));

/**
 * True when a Hindsight observation's source fact actually supports the compressed summary text
 * within the same service/account/machine/purpose scope, rejecting unrelated or differently scoped sources.
 */
export function supportsObservationSummary(sourceText: string, summaryText: string): boolean {
  const cleanSource = stripRecallMetaSuffix(sourceText);
  const cleanSummary = stripRecallMetaSuffix(summaryText);

  // Reject a source whose explicit scope or service/account/machine/purpose disagrees with the summary.
  if (evaluateMemoryScope(cleanSource, cleanSummary).status === "out_of_scope") return false;
  if (evaluateMemoryScope(cleanSummary, cleanSource).status === "out_of_scope") return false;
  const sourceServices = extractServiceMentions(cleanSource);
  const summaryServices = extractServiceMentions(cleanSummary);
  if (
    sourceServices.length > 0 &&
    summaryServices.length > 0 &&
    !sourceServices.some((s) => summaryServices.includes(s))
  ) {
    return false;
  }
  const sourceMachines = extractMachineMentions(cleanSource);
  const summaryMachines = extractMachineMentions(cleanSummary);
  if (
    sourceMachines.length > 0 &&
    summaryMachines.length > 0 &&
    !sourceMachines.some((m) => summaryMachines.includes(m))
  ) {
    return false;
  }
  const sourceAccounts = extractAccountTokens(cleanSource);
  const summaryAccounts = extractAccountTokens(cleanSummary);
  if (
    sourceAccounts.length > 0 &&
    summaryAccounts.length > 0 &&
    !sourceAccounts.some((sa) => summaryAccounts.some((qa) => accountsMatch(sa, qa)))
  ) {
    return false;
  }
  const sourcePurposes = extractPurposeCategories(cleanSource);
  const summaryPurposes = extractPurposeCategories(cleanSummary);
  if (
    sourcePurposes.length > 0 &&
    summaryPurposes.length > 0 &&
    !sourcePurposes.some((p) => summaryPurposes.includes(p))
  ) {
    return false;
  }

  // Compare only claim bodies after scope checks so shared `[Scope: ... | Source: ...]` headers
  // never inflate word overlap between unrelated facts in the same scope.
  const sourceBody = stripMemoryEnvelope(cleanSource);
  const summaryBody = stripMemoryEnvelope(cleanSummary);
  if (nearDuplicate(sourceBody, summaryBody)) return true;

  const sourceWords = summaryContentWords(sourceBody);
  const summaryWords = summaryContentWords(summaryBody);
  const smaller = Math.min(sourceWords.size, summaryWords.size);
  if (smaller < 3) return false;
  // When the source is no longer than the summary, do not match across a polarity flip.
  if (
    sourceWords.size <= summaryWords.size &&
    hasNegation(sourceBody) !== hasNegation(summaryBody)
  ) {
    return false;
  }
  let shared = 0;
  for (const word of sourceWords) {
    if (summaryWords.has(word)) shared += 1;
  }
  if (smaller === 3) return shared >= 3;
  return shared >= 4 && shared / smaller >= 0.65;
}

export type Staleness = "ended" | "old status";

export interface StalenessFact {
  readonly text: string;
  readonly said?: string | null | undefined;
  readonly ended?: string | null | undefined;
  /**
   * Authoritative expiry timestamp (e.g. from Hindsight metadata or local expiry store).
   * `null` means explicitly permanent (overrides any stale inline `(until ...)` suffix).
   */
  readonly expiresAtMs?: number | null | undefined;
}

const CONDITIONAL_OR_INSTRUCTION_PREFIX =
  /^(?:if|when|whenever|unless|until|while|in\s+case|assuming|provided(?:\s+that)?|always|never|remember\s+to|make\s+sure|be\s+sure\s+to|check\s+(?:whether|if)|verify\s+(?:whether|if))\b/iu;

const CONDITIONAL_BEFORE_MATCH =
  /\b(?:if|when|whenever|unless|until|while|whether|in\s+case)\b[^.!?;]*$/iu;

const hasAssertedStatus = (text: string, pattern: RegExp): boolean => {
  const match = pattern.exec(text);
  if (match === null) return false;
  const before = text.slice(0, match.index);
  return !CONDITIONAL_BEFORE_MATCH.test(before);
};

export const isStatusLine = (text: string): boolean => {
  const body = stripRecallMetaSuffix(text)
    .replace(DATE_SUFFIX, "")
    .replace(UNTIL_SUFFIX, "")
    .replace(/’/gu, "'")
    .trim()
    .replace(/^(?:\[(?:Scope|Source):[^\]]*\]\s*)+/iu, "")
    .trim();
  if (body === "") return false;
  const sentences = body
    .split(/(?:(?<=[.!?])(?:\s+|$)|[\n;]+|\s+\|\s+)/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  if (sentences.length === 0) return false;
  let statusSentences = 0;
  for (const sentence of sentences) {
    if (sentence.endsWith("?")) return false;
    if (CONDITIONAL_OR_INSTRUCTION_PREFIX.test(sentence)) return false;
    const isStatus =
      hasAssertedStatus(sentence, STATUS) ||
      hasAssertedStatus(sentence, NOT_YET_STATUS) ||
      SPANISH_PROGRESS.test(sentence);
    if (!isStatus) return false;
    statusSentences += 1;
  }
  return statusSentences > 0;
};

const effectiveUntil = (fact: StalenessFact): number | undefined =>
  fact.expiresAtMs === null ? undefined : (fact.expiresAtMs ?? expiryFromText(fact.text));

/**
 * Earliest epoch ms at which `fact` stops being current (due to `ended`, explicit/text expiry, or
 * a work-in-progress status line aging past 24 hours). Returns undefined when it does not age out.
 */
export function stalenessDeadlineMs(fact: StalenessFact): number | undefined {
  let earliest: number | undefined;
  const take = (at: number | undefined) => {
    if (at !== undefined && Number.isFinite(at) && (earliest === undefined || at < earliest)) {
      earliest = at;
    }
  };
  if (fact.ended != null) take(Date.parse(fact.ended));
  // Use the same expiry precedence as `staleness`: authoritative metadata overrides trailing text.
  take(effectiveUntil(fact));
  if (fact.said != null && isStatusLine(fact.text)) {
    const said = Date.parse(fact.said);
    if (Number.isFinite(said)) take(said + STATUS_LIFETIME_MS);
  }
  return earliest;
}

/**
 * Why a recalled line no longer describes now: the engine says it stopped being true, or it
 * reports work in progress and was said more than a day ago. Undated lines are kept.
 */
export function staleness(fact: StalenessFact, now: number): Staleness | undefined {
  const ended = fact.ended == null ? Number.NaN : Date.parse(fact.ended);
  if (ended <= now) return "ended";
  const until = effectiveUntil(fact);
  if (until !== undefined && until <= now) return "ended";
  const said = fact.said == null ? Number.NaN : Date.parse(fact.said);
  if (now - said >= STATUS_LIFETIME_MS && isStatusLine(fact.text)) {
    return "old status";
  }
  return undefined;
}
