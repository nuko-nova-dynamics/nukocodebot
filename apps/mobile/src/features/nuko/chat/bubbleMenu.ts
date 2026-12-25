import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { createAssistantTextSelector } from "@t3tools/shared/assistantCitations";
import { type M, mSource } from "gt-react-native";

import { nukoCitationSegments } from "../../../lib/assistantCitationSelection";

export type NukoBubbleAction =
  | "reply"
  | "copy"
  | "select"
  | "read-aloud"
  | "share"
  | "fork"
  | "open-sender";

/** The entries of a bubble's long-press menu, in the order the menu shows them. */
export function nukoBubbleMenuActions(input: {
  readonly hasText: boolean;
  readonly canReply: boolean;
  readonly canSelect: boolean;
  readonly canReadAloud: boolean;
  readonly canFork: boolean;
  readonly hasSender: boolean;
}): ReadonlyArray<NukoBubbleAction> {
  return [
    ...(input.hasText && input.canReply ? (["reply"] as const) : []),
    ...(input.hasText ? (["copy"] as const) : []),
    ...(input.hasText && input.canSelect ? (["select"] as const) : []),
    ...(input.canReadAloud ? (["read-aloud"] as const) : []),
    ...(input.hasText ? (["share"] as const) : []),
    ...(input.canFork ? (["fork"] as const) : []),
    ...(input.hasSender ? (["open-sender"] as const) : []),
  ];
}

/**
 * How Reply quotes a message in a Bot's chat: as a citation the reader can open (the Bot's
 * replies, and `send_to_user` rows carrying their tool item id), as a plain `>` quote where no
 * viewer can open the source (the greeting, which is stored nowhere; another Bot's message, which
 * the receiving chat stores as a user message the web rejects), or not at all (the user's own).
 */
export function nukoReplyKind(message: {
  readonly role: string;
  readonly id: string;
  readonly fromBot: boolean;
}): "citation" | "plain" | null {
  if (message.role === "assistant") {
    return message.id === "bot-greeting" || message.id.startsWith("sent-message:")
      ? "plain"
      : "citation";
  }
  return message.role === "user" && message.fromBot ? "plain" : null;
}

// Hermes lacks Intl.Segmenter, so the cut steps back over what joins a character to the one before.
const JOINS_PREVIOUS = /^[\p{M}‍\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}]/u;
const REGIONAL_INDICATOR = /^[\u{1f1e6}-\u{1f1ff}]$/u;

function previousCodePoint(text: string, offset: number): string {
  const low = text.charCodeAt(offset - 1);
  const high = text.charCodeAt(offset - 2);
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff
    ? text.slice(offset - 2, offset)
    : text.slice(offset - 1, offset);
}

/** The nearest offset at or before `cut` that does not split a character or an emoji. */
export function nukoClusterBoundary(text: string, cut: number, floor = 0): number {
  let end = cut;
  while (end > floor) {
    const previous = previousCodePoint(text, end);
    const next = String.fromCodePoint(text.codePointAt(end) ?? 0x20);
    const lowSurrogate = /[\udc00-\udfff]/.test(text[end] ?? "");
    if (lowSurrogate || JOINS_PREVIOUS.test(next) || previous === "‍") {
      end -= lowSurrogate ? 1 : previous.length;
      continue;
    }
    if (REGIONAL_INDICATOR.test(next) && REGIONAL_INDICATOR.test(previous)) {
      // Flags are pairs: an odd run before the cut means the cut splits one.
      let flags = 0;
      let at = end;
      while (at > floor && REGIONAL_INDICATOR.test(previousCodePoint(text, at))) {
        at -= 2;
        flags += 1;
      }
      if (flags % 2 === 1) {
        end -= previous.length;
        continue;
      }
    }
    break;
  }
  return end;
}

/** The message's text as its bubble shows it, cut to the citation limit. */
function quotedText(markdown: string, m: M) {
  const text = nukoCitationSegments(markdown, undefined, undefined, m)
    .map((segment) => segment.text)
    .filter((segment) => segment.trim().length > 0)
    .join("\n");
  const start = text.length - text.trimStart().length;
  const end = text.trimEnd().length;
  if (end <= start) return null;
  const cut = nukoClusterBoundary(
    text,
    Math.min(end, start + ASSISTANT_CITATION_MAX_TEXT_LENGTH),
    start,
  );
  return cut > start ? { text, start, cut, truncated: cut < end } : null;
}

/**
 * A quote of the whole message, from the same rendered markdown a selection's Cite reads. A
 * message past the citation limit is quoted up to the limit, and `truncated` says so.
 */
export function nukoWholeMessageCitation(
  markdown: string,
  source: Pick<AssistantCitation, "environmentId" | "threadId" | "messageId">,
  m: M = mSource,
): { readonly citation: AssistantCitation; readonly truncated: boolean } | null {
  const quoted = quotedText(markdown, m);
  if (quoted === null) return null;
  const selector = createAssistantTextSelector(quoted.text, quoted.start, quoted.cut);
  if (selector === null) return null;
  return { citation: { version: 1, ...source, ...selector }, truncated: quoted.truncated };
}

/** The same text as a Markdown block quote, for a message no viewer can open a citation of. */
export function nukoPlainQuote(
  markdown: string,
  m: M = mSource,
): { readonly text: string; readonly truncated: boolean } | null {
  const quoted = quotedText(markdown, m);
  if (quoted === null) return null;
  const lines = quoted.text.slice(quoted.start, quoted.cut).trimEnd().split("\n");
  return {
    text: lines.map((line) => (line.trim() === "" ? ">" : `> ${line}`)).join("\n"),
    truncated: quoted.truncated,
  };
}
