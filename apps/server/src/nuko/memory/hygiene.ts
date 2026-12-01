/** How long a status line ("the deletion is running") is worth showing before each turn. */
const STATUS_LIFETIME_MS = 24 * 60 * 60 * 1_000;

// Graphiti's dates, which `datedFact` appends, are not part of what a fact says.
const DATE_SUFFIX = /\s*\((?:true from|true since|no longer true since|learned) [^)]*\)$/u;
// Work in progress, which is true for hours, not days: the verb ends its clause ("the deletion is
// running", "is waiting on approval"), unlike "is running PostgreSQL 16" or "is running on Linux".
const STATUS =
  /\b(?:is|are|was|were) (?:still |now |currently )?(?:(?:running|in progress|in flight|underway|ongoing|starting|being \w+)(?=\s*(?:$|[.,;:!)]|(?:for|since|until)\b))|(?:pending|queued)(?=\s*(?:$|[.,;:!)]|(?:for|since|until)\b))|waiting(?=\s*(?:$|[.,;:!)]|(?:on|for|since|until)\b)))/iu;

// Words that change no fact. "on" is not one: "on" and "off" are two states.
const FILLER = new Set(
  "a an the is are was were be been of to in at for still now currently also just that this it its".split(
    " ",
  ),
);

// A word, a comparison ("!=", ">="), or one symbol that carries meaning ("$", ">", "%", "&").
// Punctuation, spaces and Markdown's ` only separate words, so they never decide a match.
const WORD = /[\p{L}\p{N}]+|!=|[<>=]=|[^\s\p{L}\p{N}.,;:!?'"‘’“”()[\]{}\-‐–—_/\\…`]/gu;

/** What `nearDuplicate` compares, worth computing once per line when comparing many. */
export function factWords(text: string): ReadonlyArray<string> {
  return (
    (
      text
        .replace(DATE_SUFFIX, "")
        // Markdown emphasis is not part of a fact; a lone "*", as in "*.env", is.
        .replace(
          /\*\*(\S(?:.*?\S)?)\*\*|(?<![\p{L}\p{N}*])\*(\S(?:.*?\S)?)\*(?![\p{L}\p{N}*])/gu,
          "$1$2",
        )
        .toLowerCase()
        // A sign is part of the number: "-500", "−500" and "-$500" read "minus 500" and "minus $ 500".
        .replace(/(^|[^\p{L}\p{N}])[-\u2212]([$€£¥]?)(?=\p{N})/gu, "$1 minus $2")
        .match(WORD) ?? []
    ).filter((word) => !FILLER.has(word))
  );
}

// Words that turn a fact into another when added: negations ("isn't" splits into "isn" and "t")
// and connectors ("Alice and Bob" is not "Alice or Bob").
const CHANGES_MEANING = new Set([
  "not",
  "no",
  "never",
  "without",
  "nor",
  "t",
  "off",
  "minus",
  "and",
  "or",
  "but",
  "unless",
  "except",
  "only",
]);

/**
 * Two lines say nearly the same thing: one's words, in order and ignoring case, punctuation,
 * filler and Graphiti's dates, all appear in the other, which adds at most a quarter more and no
 * negation or connector. A changed or moved word ("Monday" for "Tuesday") always makes two facts.
 */
export function nearDuplicate(a: string, b: string) {
  return sameFact(factWords(a), factWords(b));
}

export function sameFact(a: ReadonlyArray<string>, b: ReadonlyArray<string>) {
  const [small, large] = a.length <= b.length ? [a, b] : [b, a];
  if (small.length === 0 || small.length / large.length < 0.75) return false;
  let next = 0;
  for (const word of large) {
    if (word === small[next]) next += 1;
    // An extra number or symbol changes the fact: "500" is not "1,500", "50%" is not "50".
    else if (CHANGES_MEANING.has(word) || !/^\p{L}/u.test(word)) return false;
  }
  return next === small.length;
}

/** The same words in the same order, filler aside: what a write may treat as one fact. */
export function sameWording(a: string, b: string) {
  return factWords(a).join(" ") === factWords(b).join(" ");
}

export type Staleness = "ended" | "old status";

/**
 * Why a recalled line no longer describes now: the engine says it stopped being true, or it
 * reports work in progress and was said more than a day ago. Undated lines are kept.
 */
export function staleness(
  fact: {
    readonly text: string;
    readonly said?: string | null | undefined;
    readonly ended?: string | null | undefined;
  },
  now: number,
): Staleness | undefined {
  const ended = fact.ended == null ? Number.NaN : Date.parse(fact.ended);
  if (ended <= now) return "ended";
  const said = fact.said == null ? Number.NaN : Date.parse(fact.said);
  if (now - said > STATUS_LIFETIME_MS && STATUS.test(fact.text.replace(DATE_SUFFIX, ""))) {
    return "old status";
  }
  return undefined;
}
