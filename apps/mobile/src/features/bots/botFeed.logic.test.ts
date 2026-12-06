import { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { nukoIsFoldedCardAnswerMessage } from "@t3tools/shared/nuko/chatCards";
import { describe, expect, it } from "vite-plus/test";

import type {
  ThreadFeedEntry,
  ThreadFeedLatestRun,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { createBotFeedDeriver, nukoRoutineRunOf } from "./botFeed.logic";
import { nukoFeedHoldsSentMessage, nukoIsSentMessage } from "../nuko/chat/sentMessageId";

const runId = RunId.make("turn-1");
const threadId = ThreadId.make("bot");
const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;

const message = (
  id: string,
  role: "user" | "assistant",
  second: number,
  text = id,
  run = runId,
): ThreadFeedEntry => ({
  type: "message",
  id,
  createdAt: at(second),
  message: {
    id: MessageId.make(id),
    role,
    text,
    attachments: [],
    runId: run,
    streaming: false,
    visibility: "local",
    sourceThreadId: threadId,
    createdAt: at(second),
    updatedAt: at(second),
  },
});

const activity = (id: string, second: number, item: object, workEntry: object = {}) =>
  ({
    id,
    createdAt: at(second),
    workEntry: { id, createdAt: at(second), label: id, tone: "tool", ...workEntry },
    projectedItem: { item: { runId, ...item } },
  }) as never;

const group = (id: string, second: number, activities: ReadonlyArray<never>): ThreadFeedEntry => ({
  type: "activity-group",
  id,
  createdAt: at(second),
  runId,
  activities,
});

const running: ThreadFeedLatestRun = {
  runId,
  status: "running",
  startedAt: at(0),
  completedAt: null,
};

const settled = { threadId, latestRun: null, awaitingUser: false, greeting: null };

describe("createBotFeedDeriver", () => {
  it.each([
    ["web", "turn_start"],
    [undefined, "steer"],
  ] as const)(
    "keeps a %s user's %s when history opens below setup",
    (creationSource, inputIntent) => {
      const setup = message("setup", "user", 0);
      const ask = message("ask", "user", 1, "A synthetic note", RunId.make("turn-2"));
      if (setup.type !== "message" || ask.type !== "message") throw new Error("expected messages");
      const opening = {
        ...setup,
        message: {
          ...setup.message,
          createdBy: "user" as const,
          creationSource: "server" as const,
        },
      };
      const own = {
        ...ask,
        message: {
          ...ask.message,
          createdBy: "user" as const,
          ...(creationSource ? { creationSource } : {}),
          inputIntent,
        },
      };
      const ids = (feed: ThreadFeedEntry[]) =>
        createBotFeedDeriver()(feed, settled).rows.map((row) => row.id);
      expect(ids([opening, own])).toEqual(["ask"]);
      expect(ids([own])).toEqual(["ask"]);
      expect(
        ids([own, message("unrelated", "assistant", 2, "Background", RunId.make("other"))]),
      ).toEqual(["ask"]);
    },
  );

  it("shows a settled turn as your message and the Bot's final reply, never its setup prompt", () => {
    const failed = activity("failed", 6, {
      type: "error",
      status: "failed",
      failure: { class: "provider" },
    });
    const { rows, presence } = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        group("tools", 1, [
          activity("wake", 1, { type: "notification" }),
          activity("thought", 2, { type: "reasoning" }),
        ]),
        message("progress", "assistant", 3),
        group("work", 4, [
          activity("launched", 5, { type: "thread_created", targetThreadId: "worker-1" }),
          failed,
          activity("question", 6, { type: "user_input_request" }, { questionAnswer: {} }),
        ]),
        message("reply", "assistant", 7),
      ],
      settled,
    );
    expect(rows.map((row) => row.id)).toEqual([
      "ask",
      "nuko-action:launched",
      "work:failed",
      "reply",
    ]);
    expect(rows[2]).toMatchObject({ activities: [failed, { id: "question" }] });
    expect(presence.presence).toEqual({ kind: "idle" });

    const greeted = createBotFeedDeriver()([message("ask", "user", 0)], {
      ...settled,
      greeting: { threadId, text: "What should I look after?", createdAt: at(0) },
    });
    expect(greeted.rows.map((row) => row.id)).toEqual(["bot-greeting", "ask"]);
  });

  it("draws send_to_user under its tool item id and marks only the chat's own sent bubbles as seen-eligible", () => {
    const sent: ThreadFeedEntry = {
      type: "sent-message",
      id: `sent-message:local:${threadId}:turn-item:tool:7`,
      createdAt: at(2),
      runId,
      text: "PR merged.",
    };
    const feed = [message("setup", "user", 0), message("ask", "user", 0), sent];
    const { rows } = createBotFeedDeriver()(feed, settled);
    const [ask, bubble] = rows.map((row) => (row.type === "message" ? row.message : undefined));
    expect(rows.at(-1)).toMatchObject({ type: "message", id: "turn-item:tool:7" });
    expect(nukoFeedHoldsSentMessage(feed, threadId, rows.at(-1)!.id)).toBe(true);
    expect(nukoIsSentMessage(bubble)).toBe(true);
    expect(nukoIsSentMessage(ask)).toBe(false);
  });

  it("folds a question card's answer message when its card is in the feed and keeps unanchored answers", () => {
    const replyRun = RunId.make("turn-reply");
    const freeTextRun = RunId.make("turn-free");
    const unanchoredRun = RunId.make("turn-unanchored");
    const cardGroup = group("cards", 1, [
      activity("card-opt", 1, {
        type: "dynamic_tool",
        status: "completed",
        toolName: "mcp__t3-code__t3_bot_ask",
        output: {
          nukoChat: {
            kind: "question",
            questionId: "q-opt",
            question: "How should we sign them in?",
            options: [{ label: "API token on each" }, { label: "Full sign-in on each" }],
          },
        },
      }),
      activity("card-free", 2, {
        type: "dynamic_tool",
        status: "completed",
        toolName: "mcp__t3-code__t3_bot_ask",
        output: {
          nukoChat: {
            kind: "question",
            questionId: "q-free",
            question: "Enable nightly checks?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        },
      }),
    ]);

    const { rows } = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        cardGroup,
        message(
          "nuko-question-answer:q-opt",
          "user",
          3,
          "> How should we sign them in?\n>\n> B. Full sign-in on each\n\nB",
          replyRun,
        ),
        message("reply-opt", "assistant", 4, "Signed in.", replyRun),
        message(
          "nuko-question-answer:q-free",
          "user",
          5,
          "> Enable nightly checks?\n\nOnly on weekdays.",
          freeTextRun,
        ),
        message("reply-free", "assistant", 6, "Weekdays only.", freeTextRun),
        message(
          "nuko-question-answer:q-above",
          "user",
          7,
          "> Older question?\n\nCustom typed answer.",
          unanchoredRun,
        ),
        message("reply-unanchored", "assistant", 8, "Noted.", unanchoredRun),
      ],
      settled,
    );
    expect(rows.map((row) => row.id)).toEqual([
      "ask",
      "nuko-action:card-opt",
      "nuko-action:card-free",
      "reply-opt",
      "reply-free",
      "nuko-question-answer:q-above",
      "reply-unanchored",
    ]);

    // A folded card answer carrying a modelSwitch divider stays divider-only so the divider survives.
    const switchedAnswer = message(
      "nuko-question-answer:q-opt",
      "user",
      3,
      "> How should we sign them in?\n>\n> B. Full sign-in on each\n\nB",
      replyRun,
    );
    if (switchedAnswer.type !== "message") throw new Error("expected message");
    const switched = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        cardGroup,
        {
          ...switchedAnswer,
          message: {
            ...switchedAnswer.message,
            projectedItem: {
              item: {
                type: "user_message",
                modelSwitch: {
                  from: { instanceId: "p", model: "a" },
                  to: { instanceId: "p", model: "b" },
                },
              },
            } as never,
          },
        },
        message("reply-opt", "assistant", 4, "Signed in.", replyRun),
      ],
      settled,
    );
    expect(switched.rows.map((row) => row.id)).toEqual([
      "ask",
      "nuko-action:card-opt",
      "nuko-action:card-free",
      "nuko-question-answer:q-opt",
      "reply-opt",
    ]);
    const dividerRow = switched.rows[3];
    expect(dividerRow?.type).toBe("message");
    if (dividerRow?.type === "message") {
      expect(nukoIsFoldedCardAnswerMessage(dividerRow.message)).toBe(true);
    }

    // When a card aged out of the loaded feed, foldedQuestionIds still folds its answer while
    // keeping truly unanchored answers visible.
    const agedOut = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("nuko-question-answer:q-aged-out", "user", 1, "> Deploy now?\n\nYes", replyRun),
        message(
          "nuko-question-answer:q-truly-unanchored",
          "user",
          2,
          "> Composer card?\n\nKeep me",
          unanchoredRun,
        ),
      ],
      { ...settled, foldedQuestionIds: new Set(["q-aged-out"]) },
    );
    expect(agedOut.rows.map((row) => row.id)).toEqual(["nuko-question-answer:q-truly-unanchored"]);
  });

  it("preserves presence row identity for unchanged running state and tracks waiting/typing", () => {
    const derive = createBotFeedDeriver();
    const progressFeed = [
      message("setup", "user", 0),
      message("ask", "user", 0),
      message("progress", "assistant", 1, "Starting.\n\nI'll read [the report](t3-thread://x)."),
      group("tools", 2, [
        {
          ...(activity(
            "search",
            2,
            { type: "dynamic_tool" },
            { toolLifecycleStatus: "inProgress" },
          ) as object),
          runId,
        } as never,
      ]),
    ];
    const progress = derive(progressFeed, { ...settled, latestRun: running });
    expect(progress.presence.presence).toEqual({
      kind: "working",
      action: "I'll read the report.",
    });
    expect(derive(progressFeed, { ...settled, latestRun: running }).presence).toBe(
      progress.presence,
    );
    expect(
      derive(progressFeed, { ...settled, latestRun: running, awaitingUser: true }).presence
        .presence,
    ).toEqual({ kind: "waiting" });
  });

  it("merges consecutive routine runs, keeps memo identity, strips freshContext, and handles paged routine start", () => {
    const morning = ScheduledTaskId.make("morning");
    const routine = (id: string, second: number): ThreadFeedEntry => {
      const entry = message(id, "user", second, "Routine prompt");
      if (entry.type !== "message") throw new Error("not a message");
      return { ...entry, message: { ...entry.message, scheduledTaskId: morning } };
    };
    const derive = createBotFeedDeriver();
    const feed = [
      message("setup", "user", 0),
      routine("run-1", 1),
      routine("run-2", 2),
      message("ask", "user", 3),
      routine("run-3", 4),
    ];
    const { rows } = derive(feed, settled);
    expect(
      rows.map((row) => (row.type === "message" ? nukoRoutineRunOf(row.message) : null)),
    ).toEqual([
      { id: "run-1", createdAt: at(1), taskId: morning, runs: 2, lastRunAt: at(2) },
      null,
      { id: "run-3", createdAt: at(4), taskId: morning, runs: 1, lastRunAt: at(4) },
    ]);
    expect(derive(feed, settled).rows[0]).toBe(rows[0]);

    const fresh = routine("run-4", 5);
    if (fresh.type !== "message") throw new Error("not a message");
    const freshRun = derive(
      [
        {
          ...fresh,
          message: {
            ...fresh.message,
            projectedItem: { item: { type: "user_message", ordinal: 9, freshContext: true } },
          },
        } as ThreadFeedEntry,
      ],
      settled,
    ).rows[0];
    expect(freshRun?.type === "message" && freshRun.message.projectedItem?.item).toEqual({
      type: "user_message",
      ordinal: 9,
    });
    expect(
      derive([routine("run-1", 1), message("ask", "user", 3)], settled).rows.map((r) => r.id),
    ).toEqual(["nuko-routine-run:run-1", "ask"]);
  });
});
