import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { findAssistantCitationText } from "@t3tools/shared/assistantCitations";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  nukoBubbleMenuActions,
  nukoPlainQuote,
  nukoReplyKind,
  nukoWholeMessageCitation,
} from "./bubbleMenu";

const isCitation = Schema.is(AssistantCitation);

const source = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("message-1"),
};

describe("the long-press menu", () => {
  const reply = {
    hasText: true,
    canReply: true,
    canSelect: true,
    canReadAloud: false,
    canFork: true,
    hasSender: false,
  };

  it("keeps fork on a reply that is only an image or a file", () => {
    expect(nukoBubbleMenuActions(reply)).toEqual(["reply", "copy", "select", "share", "fork"]);
    expect(nukoBubbleMenuActions({ ...reply, hasText: false })).toEqual(["fork"]);
  });

  it("offers Read aloud when it is turned on, since the reply has no button row", () => {
    expect(nukoBubbleMenuActions({ ...reply, canReadAloud: true })).toContain("read-aloud");
  });
});

describe("how Reply quotes a message", () => {
  it("distinguishes citation, plain quote, and non-replyable messages", () => {
    expect(nukoReplyKind({ role: "assistant", id: "message-1", fromBot: false })).toBe("citation");
    expect(nukoReplyKind({ role: "assistant", id: "turn-item:tool:7", fromBot: false })).toBe(
      "citation",
    );
    expect(nukoReplyKind({ role: "assistant", id: "bot-greeting", fromBot: false })).toBe("plain");
    expect(
      nukoReplyKind({ role: "assistant", id: "sent-message:inherited:a:b", fromBot: false }),
    ).toBe("plain");
    expect(nukoReplyKind({ role: "user", id: "message-2", fromBot: true })).toBe("plain");
    expect(nukoReplyKind({ role: "user", id: "message-3", fromBot: false })).toBeNull();
  });

  it("drops textless replies and formats plain Markdown quotes", () => {
    expect(nukoWholeMessageCitation("![chart](chart.png)", source)).toBeNull();
    expect(nukoWholeMessageCitation("```mermaid\ngraph TD; A-->B\n```", source)).toBeNull();
    expect(nukoPlainQuote("![chart](chart.png)")).toBeNull();
    expect(nukoPlainQuote("First line.\n\nSecond **line**.")).toEqual({
      text: "> First line.\n> Second line.",
      truncated: false,
    });
  });
});

describe("whole message citation", () => {
  it("quotes rendered text and truncates at the limit without splitting surrogate pairs", () => {
    const short = nukoWholeMessageCitation("## Plan\n\nShip **the fix** today.\n", source);
    expect(short?.truncated).toBe(false);
    expect(short?.citation).toMatchObject({
      version: 1,
      ...source,
      text: "Plan\nShip the fix today.",
      prefix: "",
      suffix: "",
    });
    expect(isCitation(short?.citation)).toBe(true);

    const longMd = Array.from({ length: 2_000 }, (_, index) => `w${index}`).join(" ");
    const long = nukoWholeMessageCitation(longMd, source);
    expect(long?.truncated).toBe(true);
    expect(long?.citation.text).toHaveLength(ASSISTANT_CITATION_MAX_TEXT_LENGTH);
    expect(isCitation(long?.citation)).toBe(true);
    expect(findAssistantCitationText(longMd, long!.citation)).toEqual({
      start: 0,
      end: ASSISTANT_CITATION_MAX_TEXT_LENGTH,
    });

    const emoji = nukoWholeMessageCitation(
      `${"a".repeat(ASSISTANT_CITATION_MAX_TEXT_LENGTH - 1)}😀 more`,
      source,
    );
    expect(emoji?.truncated).toBe(true);
    expect(emoji?.citation.text).toHaveLength(ASSISTANT_CITATION_MAX_TEXT_LENGTH - 1);
  });
});
