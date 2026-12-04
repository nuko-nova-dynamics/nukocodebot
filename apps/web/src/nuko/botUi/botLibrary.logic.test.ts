import { MessageId, RunId, ScheduledTaskId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { nukoBotLibraryItems, nukoBotLibrarySources, nukoLibraryGroups } from "./botLibrary.logic";

describe("nukoBotLibraryItems", () => {
  it("lists pages and media from the Bot's links, newest first, each URL once", () => {
    const items = nukoBotLibraryItems([
      {
        text: "The plan is on the [catch-up plan](https://handout.example/plan) page.",
        at: "2026-11-20T10:00:00.000Z",
      },
      {
        text: "See ![the failing check](https://cdn.example/check.png) and https://example.com/video.mp4, then the [updated plan](https://handout.example/plan).",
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
    ]);
  });

  it("ignores text with no web links", () => {
    expect(
      nukoBotLibraryItems([{ text: "Run `ssh oldmac`.", at: "2026-11-28T10:00:00Z" }]),
    ).toEqual([]);
  });
});

describe("nukoLibraryGroups", () => {
  const now = new Date(2026, 10, 28, 18, 0);
  const at = (daysAgo: number) => new Date(2026, 10, 28 - daysAgo, 9, 0).toISOString();
  const items = nukoBotLibraryItems([
    { text: "[today](https://a.example/)", at: at(0) },
    { text: "[this week](https://b.example/x.png)", at: at(3) },
    { text: "[older](https://c.example/)", at: at(30) },
  ]);

  it("groups by today, the last seven days and older", () => {
    expect(
      nukoLibraryGroups(items, "all", now).map((group) => [
        group.key,
        group.items.map((entry) => entry.label),
      ]),
    ).toEqual([
      ["today", ["today"]],
      ["week", ["this week"]],
      ["older", ["older"]],
    ]);
  });

  it("filters to pages or media and leaves out empty groups", () => {
    expect(nukoLibraryGroups(items, "media", now).map((group) => group.key)).toEqual(["week"]);
    expect(nukoLibraryGroups(items, "page", now).map((group) => group.key)).toEqual([
      "today",
      "older",
    ]);
  });
});

describe("links with parentheses", () => {
  it("keeps one level of balanced parentheses in a URL", () => {
    const url = "https://en.wikipedia.org/wiki/Mercury_(planet)";
    expect(
      nukoBotLibraryItems([
        { text: `See [Mercury](${url}) and ${url}.`, at: "2026-11-28T10:00:00Z" },
      ]).map((entry) => entry.url),
    ).toEqual([url]);
    expect(
      nukoBotLibraryItems([{ text: `(read ${url})`, at: "2026-11-28T10:00:00Z" }]).map(
        (entry) => entry.url,
      ),
    ).toEqual([url]);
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
  const reply = (id: string, runId: string, text: string) => ({
    item: {
      ...base,
      id: TurnItemId.make(`item-${id}`),
      runId: RunId.make(runId),
      type: "assistant_message" as const,
      messageId: MessageId.make(id),
      text,
      streaming: false,
    },
  });

  it("takes links only from replies the chat shows", () => {
    const sources = nukoBotLibrarySources(
      [
        user("ask", "chat-run", "user"),
        reply("thinking", "chat-run", "Checking [draft](https://a.example/draft)."),
        reply("answer", "chat-run", "Here is [the plan](https://a.example/plan)."),
        user("routine", "routine-run", "system", true),
        reply("private", "routine-run", "Private [notes](https://a.example/private)."),
      ] as never,
      true,
      null,
    );
    expect(nukoBotLibraryItems(sources).map((entry) => entry.label)).toEqual(["the plan"]);
  });

  it("takes links from an answer the user's next message joined the turn after", () => {
    const tool = (id: string) => ({
      item: {
        ...base,
        id: TurnItemId.make(`item-${id}`),
        runId: RunId.make("chat-run"),
        type: "command_execution" as const,
      },
    });
    const sources = nukoBotLibrarySources(
      [
        user("ask", "chat-run", "user"),
        reply("narration", "chat-run", "Checking [draft](https://a.example/draft)."),
        tool("read"),
        user("steer", "chat-run", "user"),
        reply("answer", "chat-run", "Here is [the plan](https://a.example/plan)."),
        user("quote", "chat-run", "user"),
        tool("search"),
        reply("reply", "chat-run", "And [the notes](https://a.example/notes)."),
      ] as never,
      true,
      null,
    );
    expect(nukoBotLibraryItems(sources).map((entry) => entry.label)).toEqual([
      "the plan",
      "the notes",
    ]);
  });

  it("folds a card's answer into the card, as both chats do", () => {
    const card = {
      item: {
        ...base,
        id: TurnItemId.make("item-card"),
        runId: RunId.make("chat-run"),
        type: "user_input_request" as const,
        questionAnswer: { requestId: "req-1" },
      },
    };
    const cardAnswer = user("async-answer:req-1", "chat-run", "user");
    const sources = nukoBotLibrarySources(
      [
        user("ask", "chat-run", "user"),
        card,
        reply("answer", "chat-run", "Here is [the plan](https://a.example/plan)."),
        cardAnswer,
        reply("reply", "chat-run", "And [the notes](https://a.example/notes)."),
      ] as never,
      true,
      null,
    );
    expect(nukoBotLibraryItems(sources).map((entry) => entry.label)).toEqual(["the notes"]);
  });

  it("takes links from the reply of a turn whose chat message is above the loaded rows", () => {
    const items = [reply("answer", "joined-run", "Here is [the plan](https://a.example/plan).")];
    expect(nukoBotLibrarySources(items as never, true, null)).toEqual([]);
    const sources = nukoBotLibrarySources(items as never, true, null, new Set(["joined-run"]));
    expect(nukoBotLibraryItems(sources).map((entry) => entry.label)).toEqual(["the plan"]);
  });
});
