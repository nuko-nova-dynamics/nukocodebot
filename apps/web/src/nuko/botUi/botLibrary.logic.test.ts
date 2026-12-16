import { MessageId, RunId, ScheduledTaskId, ThreadId, TurnItemId } from "@t3tools/contracts";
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
  const user = (
    id: string,
    runId: string,
    createdBy: "user" | "system",
    scheduled = false,
    ordinal?: number,
  ) => ({
    item: {
      ...base,
      id: TurnItemId.make(`item-${id}`),
      runId: RunId.make(runId),
      ordinal: ordinal ?? base.ordinal,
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
  const reply = (id: string, runId: string, text: string, ordinal?: number) => ({
    item: {
      ...base,
      id: TurnItemId.make(`item-${id}`),
      runId: RunId.make(runId),
      ordinal: ordinal ?? base.ordinal,
      type: "assistant_message" as const,
      messageId: MessageId.make(id),
      text,
      streaming: false,
    },
  });

  it("takes links only from replies shown in chat and folds card answers into the card", () => {
    const shown = nukoBotLibrarySources(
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
    expect(nukoBotLibraryItems(shown).map((e) => e.label)).toEqual(["the plan"]);

    const card = {
      item: {
        ...base,
        id: TurnItemId.make("item-card"),
        runId: RunId.make("chat-run"),
        type: "user_input_request" as const,
        questionAnswer: { requestId: "req-1" },
      },
    };
    const folded = nukoBotLibrarySources(
      [
        user("ask", "chat-run", "user"),
        card,
        reply("answer", "chat-run", "Here is [the plan](https://a.example/plan)."),
        user("async-answer:req-1", "chat-run", "user"),
        reply("reply", "chat-run", "And [the notes](https://a.example/notes)."),
      ] as never,
      true,
      null,
    );
    expect(nukoBotLibraryItems(folded).map((e) => e.label)).toEqual(["the plan", "the notes"]);
  });

  it("hides a wake turn's private text before the owner's steer and keeps the reply after", () => {
    const steer = (id: string, ordinal: number) => {
      const entry = user(id, "wake", "user", false, ordinal);
      return {
        item: { ...entry.item, inputIntent: "steer" as const },
      };
    };
    const hidden = nukoBotLibrarySources(
      [
        reply("private", "wake", "Private https://private.example/note", 1),
        steer("steer", 2),
      ] as never,
      true,
      null,
    );
    expect(nukoBotLibraryItems(hidden)).toEqual([]);
    const shown = nukoBotLibrarySources(
      [
        reply("private", "wake", "Private https://private.example/note", 1),
        steer("steer", 2),
        reply("after", "wake", "Reply https://public.example/plan", 3),
      ] as never,
      true,
      null,
    );
    expect(nukoBotLibraryItems(shown).map((e) => e.label)).toEqual(["public.example/plan"]);
  });

  it("hides a wake turn's private text before a folded card answer and keeps the reply after", () => {
    const card = {
      item: {
        ...base,
        id: TurnItemId.make("item-card"),
        runId: RunId.make("wake"),
        ordinal: 1,
        type: "user_input_request" as const,
        requestId: "req-w",
        questions: [],
        questionAnswer: { requestId: "req-w", answers: {}, attachmentsByQuestionId: {} },
      },
    };
    const hidden = nukoBotLibrarySources(
      [
        card as never,
        reply("private", "wake", "Private https://private.example/note", 2),
        user("async-answer:req-w", "wake", "user", false, 3),
      ] as never,
      true,
      null,
    );
    expect(nukoBotLibraryItems(hidden)).toEqual([]);
    const shown = nukoBotLibrarySources(
      [
        card as never,
        reply("private", "wake", "Private https://private.example/note", 2),
        user("async-answer:req-w", "wake", "user", false, 3),
        reply("after", "wake", "Reply https://public.example/plan", 4),
      ] as never,
      true,
      null,
    );
    expect(nukoBotLibraryItems(shown).map((e) => e.label)).toEqual(["public.example/plan"]);
  });
});
