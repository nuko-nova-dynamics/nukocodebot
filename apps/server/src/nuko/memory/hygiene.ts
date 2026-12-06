import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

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
// Trailing temporary-fact expiry written by `t3_bot_remember` / `t3_bot_share`.
const UNTIL_SUFFIX = /\s*\(until\s+(\d{4}-\d{2}-\d{2})\)\.?\s*$/iu;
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

const isStatusLine = (text: string): boolean => {
  const body = text.replace(DATE_SUFFIX, "").replace(UNTIL_SUFFIX, "");
  return STATUS.test(body) || SPANISH_PROGRESS.test(body.trim());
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
