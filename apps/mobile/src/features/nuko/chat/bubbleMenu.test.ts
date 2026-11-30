import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  AssistantCitation,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { findAssistantCitationText } from "@t3tools/shared/assistantCitations";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  nukoBubbleMenuActions,
  nukoClusterBoundary,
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

describe("bubble menu actions", () => {
  it("offers reply and select text on a Bot's reply the composer can quote", () => {
    expect(
      nukoBubbleMenuActions({ canReply: true, canSelect: true, canFork: true, hasSender: false }),
    ).toEqual(["reply", "copy", "select", "share", "fork"]);
  });

  it("offers reply on another Bot's message, with its chat", () => {
    expect(
      nukoBubbleMenuActions({ canReply: true, canSelect: false, canFork: false, hasSender: true }),
    ).toEqual(["reply", "copy", "share", "open-sender"]);
  });

  it("keeps copy and share when the composer cannot take a quote", () => {
    expect(
      nukoBubbleMenuActions({
        canReply: false,
        canSelect: false,
        canFork: false,
        hasSender: false,
      }),
    ).toEqual(["copy", "share"]);
  });
});

describe("how Reply quotes a message", () => {
  it("cites the Bot's reply and a send_to_user message by its tool item id", () => {
    expect(nukoReplyKind({ role: "assistant", id: "message-1", fromBot: false })).toBe("citation");
    expect(nukoReplyKind({ role: "assistant", id: "turn-item:tool:7", fromBot: false })).toBe(
      "citation",
    );
  });

  it("quotes plainly what no viewer can open", () => {
    expect(nukoReplyKind({ role: "assistant", id: "bot-greeting", fromBot: false })).toBe("plain");
    expect(
      nukoReplyKind({ role: "assistant", id: "sent-message:inherited:a:b", fromBot: false }),
    ).toBe("plain");
    expect(nukoReplyKind({ role: "user", id: "message-2", fromBot: true })).toBe("plain");
  });

  it("offers no Reply on the user's own message", () => {
    expect(nukoReplyKind({ role: "user", id: "message-3", fromBot: false })).toBeNull();
  });

  it("has no quote for a reply with no text, so Reply is not offered", () => {
    expect(nukoWholeMessageCitation("![chart](chart.png)", source)).toBeNull();
    expect(nukoWholeMessageCitation("```mermaid\ngraph TD; A-->B\n```", source)).toBeNull();
    expect(nukoPlainQuote("![chart](chart.png)")).toBeNull();
  });

  it("quotes another Bot's message as Markdown quote lines", () => {
    expect(nukoPlainQuote("First line.\n\nSecond **line**.")).toEqual({
      text: "> First line.\n> Second line.",
      truncated: false,
    });
  });
});

describe("whole message citation", () => {
  it("quotes the rendered text of the whole message", () => {
    const result = nukoWholeMessageCitation("## Plan\n\nShip **the fix** today.\n", source);
    expect(result?.truncated).toBe(false);
    expect(result?.citation).toMatchObject({
      version: 1,
      ...source,
      text: "Plan\nShip the fix today.",
      prefix: "",
      suffix: "",
    });
    expect(isCitation(result?.citation)).toBe(true);
  });

  it("quotes up to the limit of a longer message and says it was cut", () => {
    const markdown = Array.from({ length: 2_000 }, (_, index) => `w${index}`).join(" ");
    const result = nukoWholeMessageCitation(markdown, source);
    expect(result?.truncated).toBe(true);
    expect(result?.citation.text).toHaveLength(ASSISTANT_CITATION_MAX_TEXT_LENGTH);
    expect(isCitation(result?.citation)).toBe(true);
    expect(findAssistantCitationText(markdown, result!.citation)).toEqual({
      start: 0,
      end: ASSISTANT_CITATION_MAX_TEXT_LENGTH,
    });
  });

  it("does not cut an emoji in half at the limit", () => {
    const markdown = `${"a".repeat(ASSISTANT_CITATION_MAX_TEXT_LENGTH - 1)}😀 more`;
    const result = nukoWholeMessageCitation(markdown, source);
    expect(result?.truncated).toBe(true);
    expect(result?.citation.text).toHaveLength(ASSISTANT_CITATION_MAX_TEXT_LENGTH - 1);
  });

  it("does not cut a joined, toned or flag emoji", () => {
    const family = "👨\u200d👩\u200d👧";
    expect(nukoClusterBoundary(`ab${family}`, 2 + 3)).toBe(2);
    expect(nukoClusterBoundary(`ab${family}`, 2 + 6)).toBe(2);
    expect(nukoClusterBoundary("ab👍🏽", 4)).toBe(2);
    expect(nukoClusterBoundary("ab🇨🇴🇸🇪", 4)).toBe(2);
    expect(nukoClusterBoundary("ab🇨🇴🇸🇪", 6)).toBe(6);
    expect(nukoClusterBoundary("ab👍🏽 c", 6)).toBe(6);
  });

  it("has nothing to quote in an empty message", () => {
    expect(nukoWholeMessageCitation("   ", source)).toBeNull();
  });
});
