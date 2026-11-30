import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadFeedEntry } from "../../../lib/threadActivity";
import { nukoFeedHoldsSentMessage, nukoSentMessageItemId } from "./sentMessageId";

const threadId = ThreadId.make("bot:chief");
const sent = (id: string): ThreadFeedEntry => ({
  type: "sent-message",
  id,
  createdAt: "2026-11-30T00:00:00Z",
  runId: null,
  text: "PR merged.",
});

describe("send_to_user message id", () => {
  it("reads the tool item id of the chat's own row, colons and all", () => {
    expect(nukoSentMessageItemId(`sent-message:local:${threadId}:turn-item:tool:7`, threadId)).toBe(
      "turn-item:tool:7",
    );
  });

  it("reads nothing from another thread's or an inherited row", () => {
    expect(nukoSentMessageItemId("sent-message:local:other:item-1", threadId)).toBeNull();
    expect(nukoSentMessageItemId(`sent-message:inherited:${threadId}:item-1`, threadId)).toBeNull();
    expect(nukoSentMessageItemId(`sent-message:local:${threadId}:`, threadId)).toBeNull();
  });

  it("finds the row a quote of the tool item id points at", () => {
    const feed = [sent(`sent-message:local:${threadId}:item-1`)];
    expect(nukoFeedHoldsSentMessage(feed, threadId, "item-1")).toBe(true);
    expect(nukoFeedHoldsSentMessage(feed, threadId, "item-2")).toBe(false);
  });
});
