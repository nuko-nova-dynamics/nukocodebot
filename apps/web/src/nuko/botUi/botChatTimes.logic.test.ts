import { MessageId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";
import { nukoChatDayKey, nukoMarkTimeGaps, nukoOpensTimeGroup } from "./botChatTimes.logic";

const message = (id: string, createdAt: string): MessagesTimelineRow => ({
  kind: "message",
  id,
  createdAt,
  message: {
    id: MessageId.make(id),
    role: "user",
    text: id,
    runId: null,
    createdAt,
    updatedAt: createdAt,
    streaming: false,
  },
  showAssistantMeta: false,
  showAssistantCopyButton: false,
  assistantCopyStreaming: false,
});

describe("nukoMarkTimeGaps", () => {
  it("puts a time above the first message and after each pause of half an hour", () => {
    const rows = nukoMarkTimeGaps([
      message("first", "2026-11-28T10:00:00Z"),
      message("soon", "2026-11-28T10:10:00Z"),
      { kind: "bot-presence", id: "bot-presence", createdAt: null, presence: { kind: "idle" } },
      message("later", "2026-11-28T10:40:00Z"),
    ]);
    expect(
      rows.flatMap((row) =>
        row.kind === "message" ? [[row.id, nukoOpensTimeGroup(row)] as const] : [],
      ),
    ).toEqual([
      ["first", true],
      ["soon", false],
      ["later", true],
    ]);
  });
});

describe("nukoChatDayKey", () => {
  const now = new Date(2026, 10, 28, 18, 0);
  it("names today, yesterday, this week and older days", () => {
    expect(nukoChatDayKey(new Date(2026, 10, 28, 1, 0), now)).toBe("today");
    expect(nukoChatDayKey(new Date(2026, 10, 27, 23, 0), now)).toBe("yesterday");
    expect(nukoChatDayKey(new Date(2026, 10, 24, 9, 0), now)).toBe("week");
    expect(nukoChatDayKey(new Date(2026, 10, 2, 9, 0), now)).toBe("date");
  });
});
