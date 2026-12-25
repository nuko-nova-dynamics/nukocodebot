import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";

import { collectAssistantCitations } from "../assistantCitations.ts";
import { collectComposerContextReferences } from "../composerContextReferences.ts";
import { SCRIPT_PUNCTUATION } from "../markdownLinks.ts";
const BEFORE_SLASH = String.raw`^|\s|${SCRIPT_PUNCTUATION.source}|(?<!=)["']|(?<!\])\(|[“”‘’‚‛«»„‟‹›[{]`;
const MENTION_ANYWHERE = new RegExp(
  String.raw`(\p{Sc}|(?<=${BEFORE_SLASH})\/)(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)`,
  "gu",
);
const LINK_TARGET = /\]\s*\(([^)]*)\)/y;
const DOTTED_REST = /(?:\.[a-zA-Z0-9_-]+)*/y;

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
      isPath(part, match[1]!, match.index + match[0].length)
        ? []
        : [mentionOf(match[1]!, match[2]!)],
    ),
  );
  return [...new Set(names)];
}

const mentionOf = (sigil: string, name: string) => (sigil === "/" ? "/" : "$") + name;

const isPath = (text: string, sigil: string, end: number) => sigil === "/" && text[end] === "/";

const maskMentions = (text: string) =>
  text.replace(
    MENTION_ANYWHERE,
    (_match, sigil: string, name: string) => MASK.repeat(sigil.length) + name,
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

export interface NukoAuthoredMentions {
  readonly text: string;
  readonly nukoTypedSkills?: ReadonlyArray<string> | undefined;
  readonly nukoAddedLength?: number | undefined;
  readonly nukoQuotedMentions?: ReadonlyArray<number> | undefined;
}

export const NUKO_NOTHING_AUTHORED: NukoAuthoredMentions = { text: "", nukoTypedSkills: [] };

export const nukoOwnCommandText = (message: NukoAuthoredMentions): string => {
  const { text } = message;
  const addedFrom = text.trimEnd().length - (message.nukoAddedLength ?? 0);
  const isAdded = message.nukoTypedSkills !== undefined && text.search(/\S/) >= addedFrom;
  const inert = nukoInertSkills(text, message, () => true).trimStart();
  return isAdded || inert.startsWith(`/${WORD_JOINER}`) ? "" : text;
};

export const nukoMentionsIn = (text: string): ReadonlyArray<number> =>
  nukoWithQuotedMentions((quote) => quote(text)).quotedAt;

export function nukoAppendText<Message extends NukoAuthoredMentions>(
  message: Message,
  text: string,
): Message {
  const added = text.trimEnd().length - message.text.trimEnd().length;
  return {
    ...message,
    text,
    ...(message.nukoTypedSkills === undefined
      ? {}
      : {
          nukoAddedLength: (message.nukoAddedLength ?? 0) + added,
          nukoQuotedMentions: message.nukoQuotedMentions?.map((fromEnd) => fromEnd + added) ?? [],
        }),
  };
}

export function nukoInertSkills(
  text: string,
  message: NukoAuthoredMentions,
  isSkill: (name: string, sigil: string, linkTarget: string | undefined) => boolean,
): string {
  const typed = message.nukoTypedSkills;
  if (typed === undefined) return text;
  const messageEnd = message.text.trimEnd().length;
  const addedFrom = messageEnd - (message.nukoAddedLength ?? 0);
  const quotedAt = new Set(message.nukoQuotedMentions?.map((fromEnd) => messageEnd - fromEnd));
  return text.replace(MENTION_ANYWHERE, (match, sigil: string, name: string, index: number) => {
    const end = index + match.length;
    const isAuthored =
      index < addedFrom && !quotedAt.has(index) && typed.includes(mentionOf(sigil, name));
    DOTTED_REST.lastIndex = end;
    const dotted = DOTTED_REST.exec(text)?.[0] ?? "";
    if (isAuthored || isPath(text, sigil, end + dotted.length)) return match;
    LINK_TARGET.lastIndex = end;
    const link = LINK_TARGET.exec(text)?.[1]?.trim();
    const known = dotted
      .split(".")
      .some((_part, last, parts) =>
        isSkill(name + parts.slice(0, last + 1).join("."), sigil, link),
      );
    return known ? `${sigil}${WORD_JOINER}${name}` : match;
  });
}
