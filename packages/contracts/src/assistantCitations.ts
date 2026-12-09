import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { EnvironmentId, MessageId, NonNegativeInt, ThreadId } from "./baseSchemas.ts";

export const ASSISTANT_CITATION_MAX_TEXT_LENGTH = 8_000;
export const ASSISTANT_CITATION_MAX_COMMENT_LENGTH = 8_000;
export const ASSISTANT_CITATION_CONTEXT_LENGTH = 32;
// Provider message IDs nest and re-encode their thread and turn IDs, so they outgrow a few hundred characters.
export const ASSISTANT_CITATION_MAX_ID_LENGTH = 4_096;

/** Positions are UTF-16 offsets, not Markdown offsets. */
export const AssistantCitation = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId.check(Schema.isMaxLength(ASSISTANT_CITATION_MAX_ID_LENGTH)),
  threadId: ThreadId.check(Schema.isMaxLength(ASSISTANT_CITATION_MAX_ID_LENGTH)),
  messageId: MessageId.check(Schema.isMaxLength(ASSISTANT_CITATION_MAX_ID_LENGTH)),
  text: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(ASSISTANT_CITATION_MAX_TEXT_LENGTH),
  ),
  comment: Schema.optional(
    Schema.String.check(Schema.isMaxLength(ASSISTANT_CITATION_MAX_COMMENT_LENGTH)),
  ),
  start: NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  end: NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  prefix: Schema.String.check(Schema.isMaxLength(ASSISTANT_CITATION_CONTEXT_LENGTH)),
  suffix: Schema.String.check(Schema.isMaxLength(ASSISTANT_CITATION_CONTEXT_LENGTH)),
}).check(
  Schema.makeFilter((citation) => citation.end > citation.start && citation.text.trim().length > 0),
);
export type AssistantCitation = typeof AssistantCitation.Type;

export const ASSISTANT_CITATION_PROTOCOL = "t3-citation:";
export const ASSISTANT_CITATION_HREF_PREFIX = `${ASSISTANT_CITATION_PROTOCOL}//v1/`;
// Percent encoding needs up to nine characters per UTF-16 code unit; 1k covers keys and offsets.
export const ASSISTANT_CITATION_MAX_HREF_LENGTH =
  9 *
    (ASSISTANT_CITATION_MAX_TEXT_LENGTH +
      ASSISTANT_CITATION_MAX_COMMENT_LENGTH +
      3 * ASSISTANT_CITATION_MAX_ID_LENGTH +
      2 * ASSISTANT_CITATION_CONTEXT_LENGTH) +
  1_000;
export const ASSISTANT_CITATION_LINK_PATTERN = new RegExp(
  String.raw`\[Assistant quote\]\((${ASSISTANT_CITATION_HREF_PREFIX}[^\s)]{1,${ASSISTANT_CITATION_MAX_HREF_LENGTH - ASSISTANT_CITATION_HREF_PREFIX.length}})\)`,
  "g",
);

const decodeCitation = Schema.decodeUnknownOption(AssistantCitation);
const REQUIRED_CITATION_KEYS = ["text", "start", "end", "prefix", "suffix"] as const;

export function parseAssistantCitationHref(href: string): AssistantCitation | null {
  if (
    !href.startsWith(ASSISTANT_CITATION_HREF_PREFIX) ||
    href.length > ASSISTANT_CITATION_MAX_HREF_LENGTH
  ) {
    return null;
  }
  try {
    const url = new URL(href);
    // URL canonicalizes "." and ".." path segments, which are valid IDs.
    const parts = href.slice(ASSISTANT_CITATION_HREF_PREFIX.length).split("?", 1)[0]!.split("/");
    if (
      url.protocol !== ASSISTANT_CITATION_PROTOCOL ||
      url.hostname !== "v1" ||
      parts.length !== 3 ||
      url.username ||
      url.password ||
      url.port ||
      url.hash
    ) {
      return null;
    }
    const comment = url.searchParams.get("comment");
    if (
      url.searchParams.size !== REQUIRED_CITATION_KEYS.length + (comment === null ? 0 : 1) ||
      REQUIRED_CITATION_KEYS.some((key) => url.searchParams.getAll(key).length !== 1)
    ) {
      return null;
    }
    const start = url.searchParams.get("start") ?? "";
    const end = url.searchParams.get("end") ?? "";
    if (!/^\d{1,16}$/.test(start) || !/^\d{1,16}$/.test(end)) return null;
    return Option.getOrNull(
      decodeCitation({
        version: 1,
        environmentId: decodeURIComponent(parts[0]!),
        threadId: decodeURIComponent(parts[1]!),
        messageId: decodeURIComponent(parts[2]!),
        text: url.searchParams.get("text"),
        start: Number(start),
        end: Number(end),
        prefix: url.searchParams.get("prefix"),
        suffix: url.searchParams.get("suffix"),
        ...(comment === null ? {} : { comment }),
      }),
    );
  } catch {
    return null;
  }
}
