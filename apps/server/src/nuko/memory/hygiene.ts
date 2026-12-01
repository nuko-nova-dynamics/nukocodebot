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

// Punctuation at a word's edges, which never decides whether two lines say the same. "!" and "?"
// end a sentence but start "!=".
const EDGE = /^[.,;:'"‘’“”([{…]+|[.,;:!?'"‘’“”)\]}…]+$/gu;

/**
 * What `nearDuplicate` compares: the line's words, split only at spaces, so a symbol stays with the
 * text it touches ("release*" is not "*backup*", "$500" is not "€500"). When unsure, two lines
 * stay apart: a missed repeat costs a line, a false match hides or retires a fact.
 */
export function factWords(text: string): ReadonlyArray<string> {
  return (
    text
      .replace(DATE_SUFFIX, "")
      // Markdown code marks only format a word.
      .replace(/`/gu, "")
      .toLowerCase()
      .split(/\s+/u)
      // A sign is part of the number: "-500", "−500" and "minus 500" all read "minus 500".
      .flatMap((word) => {
        const bare = word.replace(EDGE, "");
        const signed = /^[-\u2212]([$€£¥]?\p{N}.*)$/u.exec(bare);
        return signed === null ? [bare] : ["minus", signed[1] ?? ""];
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
    // An extra word that is not plain letters changes the fact: "500" is not "1,500", "50%" is not "50".
    else if (CHANGES_MEANING.has(word) || !/^\p{L}+$/u.test(word)) return false;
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
