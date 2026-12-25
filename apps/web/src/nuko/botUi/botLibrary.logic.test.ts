import {
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { NukoShows } from "@t3tools/contracts/nuko/botTurnNote";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { nukoBotLibraryItems, nukoBotLibrarySources, nukoLibraryGroups } from "./botLibrary.logic";

describe("nukoBotLibraryItems & nukoLibraryGroups", () => {
  it("lists pages/media newest first, deduplicates URLs, and preserves balanced parentheses", () => {
    const wiki = "https://en.wikipedia.org/wiki/Mercury_(planet)";
    const items = nukoBotLibraryItems([
      {
        text: "See [catch-up plan](https://handout.example/plan).",
        at: "2026-11-20T10:00:00.000Z",
      },
      {
        text: `See ![check](https://cdn.example/check.png), https://example.com/video.mp4, [updated plan](https://handout.example/plan), and (read ${wiki}).`,
        at: "2026-11-28T10:00:00.000Z",
      },
    ]);
    expect(items).toEqual([
      {
        url: "https://handout.example/plan",
        label: "updated plan",
        host: "handout.example",
        kind: "page",
        at: "2026-11-28T10:00:00.000Z",
      },
      expect.objectContaining({ url: "https://cdn.example/check.png", kind: "media" }),
      expect.objectContaining({
        url: "https://example.com/video.mp4",
        label: "example.com/video.mp4",
        kind: "media",
      }),
      expect.objectContaining({ url: wiki, kind: "page" }),
    ]);
  });

  it("groups by today/week/older and filters to pages or media omitting empty groups", () => {
    const now = new Date(2026, 10, 28, 18, 0);
    const at = (daysAgo: number) => new Date(2026, 10, 28 - daysAgo, 9, 0).toISOString();
    const items = nukoBotLibraryItems([
      { text: "[today](https://a.example/)", at: at(0) },
      { text: "[this week](https://b.example/x.png)", at: at(3) },
      { text: "[older](https://c.example/)", at: at(30) },
    ]);
    expect(
      nukoLibraryGroups(items, "all", now).map((g) => [g.key, g.items.map((e) => e.label)]),
    ).toEqual([
      ["today", ["today"]],
      ["week", ["this week"]],
      ["older", ["older"]],
    ]);
    expect(nukoLibraryGroups(items, "media", now).map((g) => g.key)).toEqual(["week"]);
    expect(nukoLibraryGroups(items, "page", now).map((g) => g.key)).toEqual(["today", "older"]);
  });
});

describe("nukoBotLibrarySources", () => {
  const at = DateTime.makeUnsafe("2026-11-28T10:00:00Z");
  const base = {
    threadId: ThreadId.make("bot"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const user = (id: string, runId: string, createdBy: "user" | "system", scheduled = false) => ({
    item: {
      ...base,
      id: TurnItemId.make(`item-${id}`),
      runId: RunId.make(runId),
      type: "user_message" as const,
      messageId: MessageId.make(id),
      createdBy,
      creationSource: "web" as const,
      inputIntent: "message" as const,
      text: id,
      attachments: [],
      ...(scheduled ? { scheduledTaskId: ScheduledTaskId.make("routine") } : {}),
    },
  });
  const reply = (id: string, runId: string, text: string, nukoShows?: NukoShows) => ({
    item: {
      ...base,
      id: TurnItemId.make(`item-${id}`),
      runId: RunId.make(runId),
      type: "assistant_message" as const,
      messageId: MessageId.make(id),
      text,
      streaming: false,
      nukoShows,
    },
  });

  it("takes links only from the texts the chat shows", () => {
    const shown = nukoBotLibrarySources(
      [
        user("ask", "chat-run", "user"),
        reply("thinking", "chat-run", "Checking [draft](https://a.example/draft)."),
        reply("answer", "chat-run", "Here is [the plan](https://a.example/plan).", "answer"),
        user("next", "chat-run", "user"),
        reply("reply", "chat-run", "And [the notes](https://a.example/notes).", "answer"),
        reply("own", "chat-run", "Private [list](https://a.example/list).", "kept"),
        user("routine", "routine-run", "system", true),
        reply("private", "routine-run", "Private [notes](https://a.example/private)."),
      ] as never,
      true,
      null,
    );
    expect(nukoBotLibraryItems(shown).map((e) => e.label)).toEqual(["the plan", "the notes"]);
  });

  it("takes no link from a private note of a turn the owner joined when the server decided nothing", () => {
    const wake = user("wake", "wake-run", "user");
    const shown = nukoBotLibrarySources(
      [
        { item: { ...wake.item, createdBy: "agent", creationSource: "server" } },
        reply("note", "wake-run", "Private [bill](https://a.example/bill)."),
        user("joins", "wake-run", "user"),
      ] as never,
      true,
      null,
    );
    expect(nukoBotLibraryItems(shown)).toEqual([]);
  });

  it.each(["message", undefined] as const)(
    "keeps a private turn's links from before a card answer out when the server decided nothing (%s)",
    (responseMode) => {
      const card = {
        item: {
          ...base,
          id: TurnItemId.make("item-card"),
          runId: RunId.make("wake-run"),
          type: "user_input_request" as const,
          responseMode,
          questionAnswer: { requestId: "req-1" },
        },
      };
      const note = reply("note", "wake-run", "Private [bill](https://a.example/bill).");
      const labels = (...after: ReadonlyArray<unknown>) =>
        nukoBotLibraryItems(
          nukoBotLibrarySources(
            [
              user("wake", "wake-run", "system"),
              ...(responseMode === "message"
                ? [card, note, user("async-answer:req-1", "wake-run", "user")]
                : [note, card]),
              ...after,
            ] as never,
            true,
            null,
            new Set(["wake-run"]),
          ),
        ).map((entry) => entry.label);
      expect(labels()).toEqual([]);
      const answer = reply("after", "wake-run", "All in [the plan](https://a.example/plan).");
      expect(labels(answer)).toEqual(["the plan"]);
    },
  );

  it("keeps a working note's links out when a restart cut off the answer after it", () => {
    const answer = reply("answer", "chat-run", "Here is [the plan](https://a.example/pl", "also");
    const shown = nukoBotLibrarySources(
      [
        user("ask", "chat-run", "user"),
        reply("note", "chat-run", "Checking [draft](https://a.example/draft)."),
        { item: { ...answer.item, status: "cancelled" as const } },
      ] as never,
      true,
      null,
    );
    expect(nukoBotLibraryItems(shown).map((e) => e.label)).not.toContain("draft");
  });
});
