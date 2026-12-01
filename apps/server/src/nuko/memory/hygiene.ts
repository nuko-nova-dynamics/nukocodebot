/** How long a status line ("the deletion is running") is worth showing before each turn. */
const STATUS_LIFETIME_MS = 24 * 60 * 60 * 1_000;

// Graphiti's dates, which `datedFact` appends, are not part of what a fact says.
const DATE_SUFFIX = /\s*\((?:true from|true since|no longer true since|learned) [^)]*\)$/u;
// Words that describe work in progress, which is true for hours, not days.
const STATUS =
  /\b(?:is|are|was|were) (?:still |now |currently )?(?:running|in progress|underway|pending|ongoing|waiting|queued|starting|being \w+)\b|\b(?:currently|right now|in flight|so far)\b/iu;

// Words that change no fact, so "the hold is still on" repeats "hold is on".
const FILLER = new Set(
  "a an the is are was were be been on of to in at for and or still now currently also just that this it its".split(
    " ",
  ),
);

/** What `nearDuplicate` compares, worth computing once per line when comparing many. */
export function factWords(text: string): ReadonlySet<string> {
  return new Set(
    text
      .replace(DATE_SUFFIX, "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word !== "" && !FILLER.has(word)),
  );
}

// "isn't" splits into "isn" and "t".
const NEGATION = new Set(["not", "no", "never", "without", "nor", "t"]);

/**
 * Two lines say nearly the same thing: one's words, ignoring case, punctuation, filler and
 * Graphiti's dates, all appear in the other, which adds at most a quarter more and no negation.
 * A changed word ("Monday" for "Tuesday") always makes two facts.
 */
export function nearDuplicate(a: string, b: string) {
  return sameFact(factWords(a), factWords(b));
}

export function sameFact(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size === 0 || small.size / large.size < 0.75) return false;
  for (const word of small) if (!large.has(word)) return false;
  for (const word of large) if (!small.has(word) && NEGATION.has(word)) return false;
  return true;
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
