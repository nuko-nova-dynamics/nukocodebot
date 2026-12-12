import { isoDayEndMs } from "../nuko/memory/hygiene.ts";

/**
 * A Bot note is `notes/<slug>.md`: a small header with its title and one-line summary (plus
 * optional wiki metadata: triggers, entities, links, aliases, supersedes, verifiedAt), then the
 * body. The header is the index, so hand edits and deletes can never leave the index stale.
 */
export interface ParsedNote {
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  /** Optional YYYY-MM-DD expiry date for temporary working notes. */
  readonly until?: string | undefined;
  /** Optional trigger phrases that surface this note in PrefEval / search. */
  readonly triggers?: ReadonlyArray<string> | undefined;
  /** Optional named entities referenced by this note. */
  readonly entities?: ReadonlyArray<string> | undefined;
  /** Optional outbound wiki note slugs linked from this note. */
  readonly links?: ReadonlyArray<string> | undefined;
  /** Optional synonym/alias titles for this concept page. */
  readonly aliases?: ReadonlyArray<string> | undefined;
  /** Optional older note slugs superseded by this note. */
  readonly supersedes?: ReadonlyArray<string> | undefined;
  /** Optional ISO date/timestamp when this note was last verified. */
  readonly verifiedAt?: string | undefined;
}

export interface BotWikiNoteEntry extends ParsedNote {
  readonly slug: string;
  readonly updatedAt?: string | undefined;
}

export interface BotWikiLintIssue {
  readonly kind: "borges_map_bloat" | "broken_link" | "duplicate_concept" | "orphan_note";
  readonly slug: string;
  readonly detail: string;
}

export interface BotWikiLintReport {
  readonly ok: boolean;
  readonly noteCount: number;
  readonly issues: ReadonlyArray<BotWikiLintIssue>;
}

/** Bounded wiki index budgets (Anthropic / Karpathy LLM Wiki cap). */
export const BOT_WIKI_INDEX_MAX_LINES = 200;
export const BOT_WIKI_INDEX_MAX_BYTES = 25_000;
const DEFAULT_MAX_ABSTRACTION_RATIO = 0.75;
const MAX_SINGLE_NOTE_UNSPLIT_CHARS = 12_000;

const HEADER = /^---\n([\s\S]*?)\n---\n?/u;
const WIKI_LINK_RE = /\[\[([a-z0-9][a-z0-9-]{0,63})(?:\|[^\]]+)?\]\]/gu;
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?$/u;

const headerValue = (header: string, key: string): string | undefined => {
  const line = header.split("\n").find((entry) => entry.startsWith(`${key}:`));
  return line?.slice(key.length + 1).trim();
};

const parseHeaderList = (header: string, key: string): ReadonlyArray<string> | undefined => {
  const raw = headerValue(header, key);
  if (raw === undefined || raw === "") return undefined;
  const unwrapped = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1).trim() : raw;
  const items = unwrapped
    .split(",")
    .map((entry) =>
      entry
        .trim()
        .replace(/^["']|["']$/gu, "")
        .trim(),
    )
    .filter((entry) => entry !== "");
  if (items.length === 0) return undefined;
  return [...new Set(items)];
};

/** Extracts `[[slug]]` wiki-links from a Markdown note body. */
export function extractWikiLinks(body: string): ReadonlyArray<string> {
  const links = new Set<string>();
  for (const match of body.matchAll(WIKI_LINK_RE)) {
    const slug = match[1];
    if (slug !== undefined) links.add(slug);
  }
  return [...links];
}

/** A file without a header (written by hand) is all body, titled after its slug. */
export function parseNote(slug: string, text: string): ParsedNote {
  const match = HEADER.exec(text);
  if (match === null) return { title: slug, summary: "", body: text };
  const header = match[1] ?? "";
  const until = headerValue(header, "until");
  const triggers = parseHeaderList(header, "triggers");
  const entities = parseHeaderList(header, "entities");
  const links = parseHeaderList(header, "links");
  const aliases = parseHeaderList(header, "aliases");
  const supersedes = parseHeaderList(header, "supersedes");
  const verifiedAtRaw = headerValue(header, "verifiedAt");
  const verifiedAt =
    verifiedAtRaw !== undefined && ISO_DATE_PREFIX_RE.test(verifiedAtRaw)
      ? verifiedAtRaw
      : undefined;
  return {
    title: headerValue(header, "title") || slug,
    summary: headerValue(header, "summary") ?? "",
    body: text.slice(match[0].length),
    ...(until !== undefined && isoDayEndMs(until) !== undefined ? { until } : {}),
    ...(triggers !== undefined ? { triggers } : {}),
    ...(entities !== undefined ? { entities } : {}),
    ...(links !== undefined ? { links } : {}),
    ...(aliases !== undefined ? { aliases } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    ...(verifiedAt !== undefined ? { verifiedAt } : {}),
  };
}

const oneLine = (value: string) => value.replace(/\s+/gu, " ").trim();

const serializeListLine = (key: string, values: ReadonlyArray<string> | undefined): string => {
  if (values === undefined || values.length === 0) return "";
  const cleaned = [...new Set(values.map(oneLine).filter((v) => v !== ""))];
  if (cleaned.length === 0) return "";
  return `${key}: ${cleaned.join(", ")}\n`;
};

export function serializeNote(note: ParsedNote): string {
  const body = note.body.endsWith("\n") || note.body === "" ? note.body : `${note.body}\n`;
  const untilLine =
    note.until !== undefined && isoDayEndMs(note.until) !== undefined
      ? `until: ${note.until.trim()}\n`
      : "";
  const triggersLine = serializeListLine("triggers", note.triggers);
  const entitiesLine = serializeListLine("entities", note.entities);
  const linksLine = serializeListLine("links", note.links);
  const aliasesLine = serializeListLine("aliases", note.aliases);
  const supersedesLine = serializeListLine("supersedes", note.supersedes);
  const verifiedAtLine =
    note.verifiedAt !== undefined && ISO_DATE_PREFIX_RE.test(note.verifiedAt.trim())
      ? `verifiedAt: ${note.verifiedAt.trim()}\n`
      : "";
  return (
    `---\n` +
    `title: ${oneLine(note.title)}\n` +
    `summary: ${oneLine(note.summary)}\n` +
    `${untilLine}${triggersLine}${entitiesLine}${linksLine}${aliasesLine}${supersedesLine}${verifiedAtLine}` +
    `---\n` +
    body
  );
}

export function isNoteExpired(note: Pick<ParsedNote, "until">, nowMs: number): boolean {
  if (note.until === undefined) return false;
  const endMs = isoDayEndMs(note.until);
  return endMs !== undefined && endMs <= nowMs;
}

/**
 * Generates a bounded, deterministic `INDEX.md` catalog of a Bot's wiki notes, strictly capped at
 * `BOT_WIKI_INDEX_MAX_LINES` (200 lines) and `BOT_WIKI_INDEX_MAX_BYTES` (25 KB).
 */
export function buildBotWikiIndex(
  notes: ReadonlyArray<BotWikiNoteEntry>,
  options?: {
    readonly maxLines?: number | undefined;
    readonly maxBytes?: number | undefined;
  },
): string {
  const maxLines = Math.max(
    5,
    Math.min(BOT_WIKI_INDEX_MAX_LINES, options?.maxLines ?? BOT_WIKI_INDEX_MAX_LINES),
  );
  const maxBytes = Math.max(
    512,
    Math.min(BOT_WIKI_INDEX_MAX_BYTES, options?.maxBytes ?? BOT_WIKI_INDEX_MAX_BYTES),
  );

  const sorted = [...notes].toSorted((a, b) => {
    const timeCmp = (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
    return timeCmp !== 0 ? timeCmp : a.slug.localeCompare(b.slug);
  });

  const lines: string[] = [
    "# Bot Knowledge Index",
    `<!-- Generated deterministically. Hard cap: ${maxLines} lines / ${maxBytes} bytes. -->`,
    "",
  ];
  let byteCount = Buffer.byteLength(lines.join("\n") + "\n", "utf8");
  let omitted = 0;

  for (const note of sorted) {
    const summaryPart =
      note.summary.trim() === "" ? "" : `: ${oneLine(note.summary).slice(0, 140)}`;
    const tags: string[] = [];
    if (note.triggers && note.triggers.length > 0) {
      tags.push(`triggers: ${note.triggers.slice(0, 4).join(", ")}`);
    }
    const allLinks = [...new Set([...(note.links ?? []), ...extractWikiLinks(note.body)])];
    if (allLinks.length > 0) {
      tags.push(`links: ${allLinks.slice(0, 4).join(", ")}`);
    }
    if (note.until !== undefined) {
      tags.push(`until: ${note.until}`);
    }
    const metaPart = tags.length > 0 ? ` (${tags.join("; ")})` : "";
    const entryLine = `- \`${note.slug}\` **${oneLine(note.title).slice(0, 80)}**${summaryPart}${metaPart}`;
    const entryBytes = Buffer.byteLength(`${entryLine}\n`, "utf8");

    // Reserve 1 line / 80 bytes for truncation notice if more notes remain.
    if (lines.length + 1 >= maxLines || byteCount + entryBytes + 80 > maxBytes) {
      omitted += 1;
      continue;
    }
    lines.push(entryLine);
    byteCount += entryBytes;
  }

  if (omitted > 0) {
    lines.push(`- … (${omitted} more note(s) omitted to stay within index budget)`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Lints a Bot's wiki notes for Borges-Map bloat (notes approaching raw-source length), broken
 * outbound wiki-links, duplicate concept pages (single-writer hygiene), and unlinked orphans.
 */
export function lintBotWiki(
  notes: ReadonlyArray<BotWikiNoteEntry>,
  options?: {
    readonly sourceCharsBySlug?: Readonly<Record<string, number>> | undefined;
    readonly maxAbstractionRatio?: number | undefined;
  },
): BotWikiLintReport {
  const maxRatio = options?.maxAbstractionRatio ?? DEFAULT_MAX_ABSTRACTION_RATIO;
  const slugSet = new Set(notes.map((n) => n.slug));
  const inboundCounts = new Map<string, number>();
  const conceptOwners = new Map<string, string>();
  const issues: BotWikiLintIssue[] = [];

  for (const note of notes) {
    // 1. Borges-Map anti-pattern: note shouldn't mirror or exceed source length.
    const sourceChars = options?.sourceCharsBySlug?.[note.slug];
    if (sourceChars !== undefined && sourceChars > 0) {
      const ratio = note.body.length / sourceChars;
      if (ratio > maxRatio) {
        issues.push({
          kind: "borges_map_bloat",
          slug: note.slug,
          detail: `Note body is ${Math.round(ratio * 100)}% of source length (cap ${Math.round(maxRatio * 100)}%); condense to high-signal abstractions.`,
        });
      }
    } else if (note.body.length > MAX_SINGLE_NOTE_UNSPLIT_CHARS) {
      issues.push({
        kind: "borges_map_bloat",
        slug: note.slug,
        detail: `Note body is ${note.body.length} chars (>${MAX_SINGLE_NOTE_UNSPLIT_CHARS}); split or distill into linked concept pages.`,
      });
    }

    // 2. Broken links check (frontmatter `links` + body `[[slug]]`).
    const outbound = new Set([...(note.links ?? []), ...extractWikiLinks(note.body)]);
    for (const target of outbound) {
      if (!slugSet.has(target)) {
        issues.push({
          kind: "broken_link",
          slug: note.slug,
          detail: `Links to missing note slug "${target}".`,
        });
      } else if (target !== note.slug) {
        inboundCounts.set(target, (inboundCounts.get(target) ?? 0) + 1);
      }
    }

    // 3. Single-writer concept-page hygiene (duplicate canonical titles / aliases).
    const conceptKeys = [note.title, ...(note.aliases ?? [])]
      .map((label) => oneLine(label).toLowerCase())
      .filter((label) => label.length >= 3);
    for (const key of conceptKeys) {
      const owner = conceptOwners.get(key);
      if (owner !== undefined && owner !== note.slug) {
        issues.push({
          kind: "duplicate_concept",
          slug: note.slug,
          detail: `Concept label "${key}" collides with note "${owner}"; merge or disambiguate.`,
        });
      } else if (owner === undefined) {
        conceptOwners.set(key, note.slug);
      }
    }
  }

  // 4. Orphan notes (when wiki has >=3 notes and a note has no triggers and no inbound links).
  if (notes.length >= 3) {
    for (const note of notes) {
      const hasInbound = (inboundCounts.get(note.slug) ?? 0) > 0;
      const hasTriggers = (note.triggers?.length ?? 0) > 0;
      if (!hasInbound && !hasTriggers) {
        issues.push({
          kind: "orphan_note",
          slug: note.slug,
          detail: `Note has no inbound links and no trigger phrases; link it or add triggers.`,
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    noteCount: notes.length,
    issues,
  };
}
