import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";

import { collectAssistantCitations } from "../assistantCitations.ts";
import { collectComposerContextReferences } from "../composerContextReferences.ts";
import { SCRIPT_PUNCTUATION } from "../markdownLinks.ts";
const MENTION_ANYWHERE = new RegExp(
  String.raw`(\p{Sc}|(?<=^|\s|${SCRIPT_PUNCTUATION.source})\/)(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)`,
  "gu",
);
const CODEX_SKILL_LINK_TARGET = /\]\s*\(/y;

const WORD_JOINER = "\u2060";

export function nukoTypedSkills(
  message: Pick<OrchestrationV2ConversationMessage, "text" | "context">,
): ReadonlyArray<string> {
  const { text } = message;
  const citations = collectAssistantCitations(text);
  const typed: string[] = [];
  let cursor = 0;
  const quotes = [...collectComposerContextReferences(text), ...citations];
  for (const quote of quotes.sort((a, b) => a.start - b.start)) {
    typed.push(text.slice(cursor, quote.start));
    cursor = quote.end;
  }
  typed.push(text.slice(cursor));
  for (const { citation } of citations) typed.push(citation.comment ?? "");
  for (const record of message.context?.records ?? []) {
    if ("payload" in record) continue;
    if (record.kind === "review-comment") typed.push(record.text);
    if (record.kind === "preview-annotation") typed.push(record.comment);
  }
  const names = typed.flatMap((part) =>
    [...part.matchAll(MENTION_ANYWHERE)].flatMap((match) =>
      isPath(part, match[1]!, match.index + match[0].length) ? [] : [match[2]!],
    ),
  );
  return [...new Set(names)];
}

const isPath = (text: string, sigil: string, end: number) => sigil === "/" && text[end] === "/";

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
