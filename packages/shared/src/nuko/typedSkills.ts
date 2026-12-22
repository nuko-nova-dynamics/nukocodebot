import type { ComposerContextRecord, OrchestrationV2ConversationMessage } from "@t3tools/contracts";

import { collectAssistantCitations } from "../assistantCitations.ts";
import { collectComposerContextReferences } from "../composerContextReferences.ts";
import { SCRIPT_PUNCTUATION } from "../markdownLinks.ts";
const MENTION_ANYWHERE = new RegExp(
  String.raw`(\p{Sc}|(?<=^|\s|${SCRIPT_PUNCTUATION.source})\/)(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)`,
  "gu",
);
const CODEX_SKILL_LINK_TARGET = /\]\s*\(/y;

const WORD_JOINER = "\u2060";
const MASK = "\uE000";

const AUTHORED_FIELD: Readonly<Record<string, string>> = {
  "review-comment": "text",
  "preview-annotation": "comment",
};

const mapStrings = (value: unknown, map: (text: string) => string): unknown => {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, mapStrings(item, map)]),
  );
};

export function nukoQuoteRecord(
  record: ComposerContextRecord,
  quote: (text: string) => string,
): ComposerContextRecord {
  const { kind, contextId } = record;
  const field = AUTHORED_FIELD[kind];
  const authored = Object.entries(record).filter(([key]) => key === field);
  return {
    ...(mapStrings(record, quote) as ComposerContextRecord),
    ...Object.fromEntries(authored),
    kind,
    contextId,
  } as ComposerContextRecord;
}

export function nukoTypedSkills({
  text,
  context,
}: Pick<OrchestrationV2ConversationMessage, "text" | "context">): ReadonlyArray<string> {
  const typed: string[] = [];
  let cursor = 0;
  const citations = collectAssistantCitations(text);
  const quotes = [...collectComposerContextReferences(text), ...citations];
  for (const quote of quotes.sort((a, b) => a.start - b.start)) {
    typed.push(text.slice(cursor, quote.start));
    cursor = quote.end;
  }
  typed.push(text.slice(cursor), ...citations.map(({ citation }) => citation.comment ?? ""));
  for (const record of context?.records ?? []) {
    const authored = Object.entries(record).find(([key]) => key === AUTHORED_FIELD[record.kind]);
    if (typeof authored?.[1] === "string") typed.push(authored[1]);
  }
  const names = typed.flatMap((part) =>
    [...part.matchAll(MENTION_ANYWHERE)].flatMap((match) =>
      isPath(part, match[1]!, match.index + match[0].length) ? [] : [match[2]!],
    ),
  );
  return [...new Set(names)];
}

const isPath = (text: string, sigil: string, end: number) => sigil === "/" && text[end] === "/";

const maskMentions = (text: string) =>
  text.replace(MENTION_ANYWHERE, (match, sigil: string, name: string) =>
    sigil === "/" ? match : MASK.repeat(sigil.length) + name,
  );

export function nukoWithQuotedMentions(build: (quote: (quoted: string) => string) => string): {
  readonly text: string;
  readonly quotedAt: ReadonlyArray<number>;
} {
  const text = build((quoted) => quoted);
  const masked = build(maskMentions);
  const quotedAt: number[] = [];
  for (let at = masked.indexOf(MASK); at !== -1; at = masked.indexOf(MASK, at + 1)) {
    if (text[at] !== MASK) quotedAt.push(at);
  }
  return { text, quotedAt };
}

export function nukoInertSkills(
  text: string,
  typed: ReadonlyArray<string> | undefined,
  isSkill: (name: string, sigil: string) => boolean,
): string {
  if (typed === undefined) return text;
  return text.replace(MENTION_ANYWHERE, (match, sigil: string, name: string, index: number) => {
    const end = index + match.length;
    if (typed.includes(name) || isPath(text, sigil, end)) return match;
    CODEX_SKILL_LINK_TARGET.lastIndex = end;
    return isSkill(name, sigil) || (sigil !== "/" && CODEX_SKILL_LINK_TARGET.test(text))
      ? `${sigil}${WORD_JOINER}${name}`
      : match;
  });
}
