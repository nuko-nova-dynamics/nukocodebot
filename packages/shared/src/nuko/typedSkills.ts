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

type SkillMessage = Pick<OrchestrationV2ConversationMessage, "text" | "context">;

const skillNames = (parts: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...new Set(
    parts.flatMap((part) =>
      [...part.matchAll(MENTION_ANYWHERE)].flatMap((match) =>
        isPath(part, match[1]!, match.index + match[0].length) ? [] : [match[2]!],
      ),
    ),
  ),
];

export function nukoSkillsInOwnWords(text: string): ReadonlyArray<string> {
  const own: string[] = [];
  let cursor = 0;
  const quotes = [...collectComposerContextReferences(text), ...collectAssistantCitations(text)];
  for (const quote of quotes.sort((a, b) => a.start - b.start)) {
    own.push(text.slice(cursor, quote.start));
    cursor = quote.end;
  }
  return skillNames([...own, text.slice(cursor)]);
}

export function nukoSkillsInComments({ text, context }: SkillMessage): ReadonlyArray<string> {
  return skillNames([
    ...collectAssistantCitations(text).map(({ citation }) => citation.comment ?? ""),
    ...(context?.records ?? []).map((record) => {
      if ("payload" in record) return "";
      if (record.kind === "review-comment") return record.text;
      return record.kind === "preview-annotation" ? record.comment : "";
    }),
  ]);
}

export const nukoTypedSkills = (message: SkillMessage): ReadonlyArray<string> => [
  ...new Set([...nukoSkillsInOwnWords(message.text), ...nukoSkillsInComments(message)]),
];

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
