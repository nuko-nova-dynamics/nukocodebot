import {
  EnvironmentId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { botChatRunIds } from "@t3tools/contracts/bots";
import { nukoBotGroupKey, nukoBotGroupMemberKey } from "@t3tools/contracts/nuko/botGroupChat";
import { nukoIsFoldedCardAnswerMessage } from "@t3tools/shared/nuko/chatCards";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadFeed,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  createBotFeedDeriver,
  deriveBotPeerConversations,
  nukoPeerChatOf,
  nukoRoutineRunOf,
  nukoSystemActivityOf,
} from "./botFeed.logic";
import { nukoFeedHoldsSentMessage, nukoIsSentMessage } from "../nuko/chat/sentMessageId";
import {
  appendPendingThreadMessages,
  createThreadFeedGrouping,
} from "../threads/pending-thread-feed";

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
      itemId: TurnItemId.make("turn-item:tool:7"),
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

    const botsFirst = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("nuko-question-answer:q-aged-out", "user", 1, "> Deploy now?\n\nYes", replyRun),
        message("nuko-question-answer:q-aged-out:1", "user", 2, "> Deploy now?\n\nYes", replyRun),
      ],
      { ...settled, asksInChat: true, foldedQuestionIds: new Set(["q-aged-out"]) },
    );
    expect(botsFirst.rows.map((row) => row.id)).toEqual(["nuko-question-answer:q-aged-out:1"]);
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

  it("#178 keeps a mixed-origin wake's progress text out of the status line", () => {
    const wake = message("wake", "user", 0, "Commands finished");
    if (wake.type !== "message") throw new Error("expected a message");
    const feed = [
      { ...wake, message: { ...wake.message, createdBy: "agent" as const } },
      message("checking", "assistant", 1, "Checking the mail routine's inbox first."),
      group("tools", 2, [
        {
          ...(activity(
            "mail-check",
            2,
            { type: "dynamic_tool" },
            { toolLifecycleStatus: "completed" },
          ) as object),
          runId,
        } as never,
      ]),
    ];
    const presence = (finalAnswerOnlyRunIds: ReadonlySet<string>) =>
      createBotFeedDeriver()(feed, {
        ...settled,
        latestRun: running,
        chatRunIds: new Set([runId]),
        finalAnswerOnlyRunIds,
      }).presence.presence;
    expect(presence(new Set())).toEqual({
      kind: "working",
      action: "Checking the mail routine's inbox first.",
    });
    expect(presence(new Set([runId]))).toEqual({ kind: "idle" });
  });

  it("#184 keeps a mixed-origin wake private while the answer to its question card waits in the queue", () => {
    const queuedRun = RunId.make("turn-queued");
    const record = (id: string, second: number, fields: object) => ({
      position: second,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: id,
      item: {
        id,
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: second,
        status: "completed",
        title: null,
        startedAt: DateTime.makeUnsafe(at(second)),
        completedAt: DateTime.makeUnsafe(at(second)),
        updatedAt: DateTime.makeUnsafe(at(second)),
        ...fields,
      },
    });
    const reply = (id: string, second: number) =>
      record(id, second, {
        type: "assistant_message",
        messageId: id,
        text: `Progress ${id}`,
        phase: "commentary",
        streaming: false,
      });
    const answer = (queued: boolean) =>
      record("answer", 3, {
        type: "user_message",
        messageId: "async-answer:req-2",
        text: "Vanguard",
        createdBy: "user",
        creationSource: "server",
        attachments: [],
        ...(queued
          ? { runId: queuedRun, inputIntent: "queued_turn", status: "pending" }
          : { inputIntent: "steer" }),
      });
    const derive = (queued: boolean) =>
      createBotFeedDeriver()(
        buildThreadFeed([
          record("wake", 0, {
            type: "user_message",
            messageId: "wake",
            text: "Commands finished",
            createdBy: "agent",
            creationSource: "server",
            inputIntent: "turn_start",
            attachments: [],
          }),
          reply("checking", 1),
          record("q-card", 2, {
            type: "user_input_request",
            requestId: "req-2",
            questions: [],
            responseMode: "message",
            questionAnswer: { requestId: "req-2", answers: { fund: "Vanguard" } },
            completedAt: DateTime.makeUnsafe(at(3)),
          }),
          answer(queued),
          reply("noting", 4),
        ] as never),
        {
          ...settled,
          latestRun: running,
          chatRunIds: new Set([runId]),
          finalAnswerOnlyRunIds: new Set([runId]),
        },
      );
    const queued = derive(true);
    expect(queued.presence.presence).toEqual({ kind: "idle" });
    expect(queued.rows.map((row) => row.id)).not.toContain("noting");
    expect(derive(false).presence.presence).toEqual({ kind: "thinking" });
  });

  it.each([true, false])(
    "#245 shows what the Bot said when delegated work ended (question card: %s)",
    (asks) => {
      const ended = RunId.make("turn-ended");
      const start = (id: string, run: RunId, createdBy: "user" | "agent") => {
        const entry = message(id, "user", 0, id, run);
        if (entry.type !== "message") throw new Error("expected a message");
        return {
          ...entry,
          message: {
            ...entry.message,
            createdBy,
            creationSource: createdBy === "user" ? "web" : "server",
          } as const,
        };
      };
      const shownWhen = (startedBy: "user" | "agent") => {
        const nukoVisibility = startedBy === "user" ? ("owner" as const) : ("private" as const);
        const feed: ThreadFeedEntry[] = [
          start("ask", runId, startedBy),
          message("handed-off", "assistant", 1),
          start("task-ended", ended, "agent"),
          ...(asks
            ? [
                group("cards", 3, [
                  activity("card", 3, {
                    type: "dynamic_tool",
                    status: "completed",
                    toolName: "mcp__t3-code__t3_bot_ask",
                    output: {
                      nukoChat: {
                        kind: "question",
                        questionId: "q-book",
                        question: "Book it?",
                        options: [{ label: "Yes" }, { label: "No" }],
                      },
                    },
                  }),
                ]),
              ]
            : []),
          message("result", "assistant", 4, "The Palm is cheaper.", ended),
        ];
        return createBotFeedDeriver()(feed, {
          ...settled,
          chatRunIds: botChatRunIds({
            messages: [
              { id: "ask", role: "user", runId, createdBy: startedBy },
              { id: "task-ended", role: "user", runId: ended, createdBy: "agent" },
            ],
            runs: [
              { id: runId, nukoVisibility },
              { id: ended, nukoVisibility },
            ],
          }),
        }).rows.map((row) => row.id);
      };
      const card = asks ? ["nuko-action:card"] : [];
      expect(shownWhen("user")).toEqual(["ask", "handed-off", ...card, "result"]);
      expect(shownWhen("agent")).toEqual(card);
    },
  );

  it("keeps the answer of a turn a result opened when a later turn adds a widget", () => {
    const later = RunId.make("turn-later");
    const labelled = message("checking", "assistant", 1);
    if (labelled.type !== "message") throw new Error("expected a message");
    const byServer = (id: string, second: number, run: RunId) => {
      const entry = message(id, "user", second, id, run);
      if (entry.type !== "message") throw new Error("expected a message");
      return { ...entry, message: { ...entry.message, createdBy: "agent" as const } };
    };
    const shownWith = (run: RunId) =>
      createBotFeedDeriver()(
        [
          byServer("wake", 0, runId),
          {
            ...labelled,
            message: {
              ...labelled.message,
              projectedItem: {
                item: {
                  type: "assistant_message",
                  runId,
                  status: "completed",
                  phase: "commentary",
                },
              } as never,
            },
          },
          group("work", 2, [activity("read", 2, { type: "command_execution" })]),
          message("answer", "assistant", 3),
          ...(run === later ? [byServer("next-wake", 4, later)] : []),
          { type: "home-widget", id: "widget", createdAt: at(5), runId: run, widgetId: "widget-1" },
        ],
        {
          ...settled,
          chatRunIds: new Set([runId, later]),
          finalAnswerOnlyRunIds: new Set([runId, later]),
        },
      ).rows.map((row) => row.id);
    expect(shownWith(later)).toContain("answer");
    expect(shownWith(later)).not.toContain("checking");
    expect(shownWith(runId)).not.toContain("answer");
  });

  describe("#178 a question card the Bot asked during a mixed-origin wake", () => {
    const answerRun = RunId.make("turn-answer");
    const reply = (
      id: string,
      second: number,
      phase: "commentary" | "final_answer",
      run = runId,
    ): ThreadFeedEntry => {
      const entry = message(id, "assistant", second, id, run);
      if (entry.type !== "message") throw new Error("expected a message");
      return {
        ...entry,
        message: {
          ...entry.message,
          projectedItem: {
            item: { type: "assistant_message", runId: run, status: "completed", phase },
          } as never,
        },
      };
    };
    const card = (answeredSecond: number) =>
      group("q-card", 2, [
        activity("q-card", 2, {
          type: "user_input_request",
          id: "q-card",
          status: "completed",
          requestId: "req-2",
          responseMode: "message",
          questionAnswer: { requestId: "req-2", answers: { fund: "Vanguard" } },
          completedAt: DateTime.makeUnsafe(at(answeredSecond)),
        }),
      ]);
    const wake = message("wake", "user", 0, "Commands finished");
    if (wake.type !== "message") throw new Error("expected a message");
    const wakeStart = { ...wake, message: { ...wake.message, createdBy: "agent" as const } };
    const shownIds = (feed: ThreadFeedEntry[], chatRunIds: ReadonlySet<string>) =>
      createBotFeedDeriver()(feed, {
        ...settled,
        chatRunIds,
        finalAnswerOnlyRunIds: new Set([runId]),
      }).rows.map((row) => row.id);

    it("#55 keeps text from before a card's answer out of the status line", () => {
      const tool = group("tools", 6, [
        {
          ...(activity(
            "mail-check",
            6,
            { type: "dynamic_tool" },
            { toolTitle: "Read mail", toolLifecycleStatus: "completed" },
          ) as object),
          runId,
        } as never,
      ]);
      const presence = (...after: ThreadFeedEntry[]) =>
        createBotFeedDeriver()(
          [
            card(5),
            message("private", "assistant", 3, "Not telling Alex about the fee yet."),
            tool,
            ...after,
          ],
          { ...settled, latestRun: running, chatRunIds: new Set([runId]) },
        ).presence.presence;
      expect(presence()).toEqual({ kind: "working", action: "Read mail" });
      expect(presence(message("public", "assistant", 7, "Comparing the fees."))).toEqual({
        kind: "working",
        action: "Comparing the fees.",
      });
    });

    it("keeps the wake's commentary hidden when the answer started a later turn", () => {
      const answer = message("async-answer:req-2", "user", 6, "Vanguard", answerRun);
      if (answer.type !== "message") throw new Error("expected a message");
      const ids = shownIds(
        [
          wakeStart,
          reply("checking", 1, "commentary"),
          card(6),
          reply("final", 3, "final_answer"),
          reply("noting", 4, "commentary"),
          { ...answer, message: { ...answer.message, createdBy: "user" } },
          reply("answer-reply", 7, "final_answer", answerRun),
        ],
        new Set([runId, answerRun]),
      );
      expect(ids).toContain("final");
      expect(ids).toContain("answer-reply");
      expect(ids).not.toContain("checking");
      expect(ids).not.toContain("noting");
    });

    it("joins the wake where the answer reached it, not at the card", () => {
      const ids = shownIds(
        [
          wakeStart,
          reply("checking", 1, "commentary"),
          card(5),
          reply("final", 3, "final_answer"),
          reply("noting", 4, "commentary"),
          reply("after-answer", 6, "commentary"),
        ],
        new Set([runId]),
      );
      expect(ids).toContain("after-answer");
      expect(ids).not.toContain("checking");
      expect(ids).not.toContain("noting");
      expect(
        shownIds(
          [
            wakeStart,
            reply("checking", 1, "commentary"),
            card(9),
            reply("noting", 4, "commentary"),
          ],
          new Set([runId]),
        ),
      ).not.toContain("noting");
    });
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

  it("moves Bot-to-Bot messages, handoffs, and peer replies to a compact marker while keeping send_to_user in main chat", () => {
    const peerRun = RunId.make("turn-peer");
    const replyRun = RunId.make("turn-studio-reply");
    const baseFromNico = message("from-nico", "user", 2, "Hey Acme, check Sam's email.", peerRun);
    if (baseFromNico.type !== "message") throw new Error("expected message");
    const fromNico: ThreadFeedEntry = {
      ...baseFromNico,
      message: {
        ...baseFromNico.message,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("bot-nico"),
      },
    };
    const peerActions = group("peer-actions", 3, [
      {
        ...(activity("ask-studio", 3, {
          type: "dynamic_tool",
          status: "completed",
          runId: peerRun,
          toolName: "mcp__t3-code__t3_bot_message",
          input: { bot: "Acme", message: "Check the live stream schedule for Sam." },
          output: {
            nukoChat: {
              kind: "handoff",
              threadId: "bot-studio",
              name: "Acme",
              text: "Check the live stream schedule for Sam.",
            },
          },
        }) as object),
        runId: peerRun,
      } as never,
      {
        ...(activity("peer-mem", 4, {
          type: "dynamic_tool",
          status: "completed",
          runId: peerRun,
          toolName: "mcp__t3-code__t3_bot_remember",
          output: {
            nukoChat: {
              kind: "memory",
              memory: "own",
              text: "bot-to-bot memory note",
            },
          },
        }) as object),
        runId: peerRun,
      } as never,
    ]);
    const baseStudioAnswer = message(
      "from-studio",
      "user",
      6,
      "Acme's answer to your message:\n\nLive stream is up.",
      replyRun,
    );
    if (baseStudioAnswer.type !== "message") throw new Error("expected message");
    const fromStudio: ThreadFeedEntry = {
      ...baseStudioAnswer,
      message: {
        ...baseStudioAnswer.message,
        createdBy: "agent",
        creationSource: "server",
        senderThreadId: ThreadId.make("bot-studio"),
      },
    };
    const sentToOwner: ThreadFeedEntry = {
      type: "sent-message",
      id: "turn-item:tool:9",
      createdAt: at(7),
      runId: replyRun,
      itemId: TurnItemId.make("turn-item:tool:9"),
      text: "Draft for Sam is ready for your approval.",
    };
    const feed: ThreadFeedEntry[] = [
      message("setup", "user", 0),
      message("alex-ask", "user", 1, "Yes, send it"),
      message("acme-reply-owner", "assistant", 1, "Sent to Sam."),
      fromNico,
      peerActions,
      message("acme-reply-nico", "assistant", 5, "Sent you the findings.", peerRun),
      fromStudio,
      sentToOwner,
      message("acme-internal-after-studio", "assistant", 8, "Told Alex.", replyRun),
    ];

    const derive = createBotFeedDeriver();
    const { rows } = derive(feed, settled);
    expect(
      rows.map((row) => {
        if (row.type === "message") {
          const marker = nukoPeerChatOf(row.message);
          if (marker !== null) return `peer:${marker.peer.key}:${marker.messageCount}`;
        }
        return row.id;
      }),
    ).toEqual([
      "alex-ask",
      "acme-reply-owner",
      "peer:bot-nico:2",
      "peer:bot-studio:2",
      "turn-item:tool:9",
      "peer:bot-studio:1",
    ]);
    // Re-deriving keeps memo identity for unchanged peer marker rows.
    expect(derive(feed, settled).rows[2]).toBe(rows[2]);

    const conversations = deriveBotPeerConversations(feed, { latestRun: null });
    expect(conversations.map((c) => c.peer.key)).toEqual(["bot-studio", "bot-nico"]);
    expect(conversations[0]?.messages.map((m) => [m.direction, m.text])).toEqual([
      ["to-peer", "Check the live stream schedule for Sam."],
      ["from-peer", "Live stream is up."],
      ["to-peer", "Told Alex."],
    ]);
    expect(conversations[1]?.messages.map((m) => [m.direction, m.text])).toEqual([
      ["from-peer", "Hey Acme, check Sam's email."],
      ["to-peer", "Sent you the findings."],
    ]);
  });

  it("keeps worker rows and Alex's double-steered replies in mobile main feed", () => {
    const mixedRun = RunId.make("run-peer-mixed");
    const fromNicoBase = message("from-nico", "user", 1, "Check the deploy.", mixedRun);
    if (fromNicoBase.type !== "message") throw new Error("expected message");
    const fromNico: ThreadFeedEntry = {
      ...fromNicoBase,
      message: {
        ...fromNicoBase.message,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("bot-nico"),
      },
    };
    const peerWorker = group("peer-worker-group", 2, [
      {
        ...(activity("peer-worker", 2, {
          type: "thread_created",
          status: "completed",
          runId: mixedRun,
          targetThreadId: ThreadId.make("worker-1"),
          title: "Fix deploy check",
        }) as object),
        runId: mixedRun,
      } as never,
    ]);
    const steer1Base = message("alex-steer-1", "user", 4, "Check metrics too", mixedRun);
    const steer2Base = message("alex-steer-2", "user", 6, "And alerts?", mixedRun);
    if (steer1Base.type !== "message" || steer2Base.type !== "message") {
      throw new Error("expected messages");
    }
    const steer1: ThreadFeedEntry = {
      ...steer1Base,
      message: { ...steer1Base.message, inputIntent: "steer" },
    };
    const steer2: ThreadFeedEntry = {
      ...steer2Base,
      message: { ...steer2Base.message, inputIntent: "steer" },
    };

    const derive = createBotFeedDeriver();
    const { rows } = derive(
      [
        message("setup", "user", 0),
        fromNico,
        peerWorker,
        message("a-nico", "assistant", 3, "Deploy checked.", mixedRun),
        steer1,
        message("a-owner-1", "assistant", 5, "Metrics look good.", mixedRun),
        steer2,
        message("a-owner-2", "assistant", 7, "Zero alerts.", mixedRun),
      ],
      settled,
    );
    expect(
      rows.map((row) => {
        if (row.type === "message") {
          const marker = nukoPeerChatOf(row.message);
          if (marker !== null) return `peer:${marker.peer.key}:${marker.messageCount}`;
        }
        return row.id;
      }),
    ).toEqual([
      "peer:bot-nico:1",
      "nuko-action:peer-worker",
      "peer:bot-nico:1",
      "alex-steer-1",
      "a-owner-1",
      "alex-steer-2",
      "a-owner-2",
    ]);
  });

  it("keeps the reply to a folded user_input_request questionAnswer in mobile main feed during a peer-started run", () => {
    const peerRun = RunId.make("run-peer-q");
    const fromNicoBase = message("from-nico", "user", 1, "Check Sam's email.", peerRun);
    if (fromNicoBase.type !== "message") throw new Error("expected message");
    const fromNico: ThreadFeedEntry = {
      ...fromNicoBase,
      message: {
        ...fromNicoBase.message,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("bot-nico"),
      },
    };
    const answeredCard = group("q-group", 2, [
      {
        ...(activity("q-card", 2, {
          type: "user_input_request",
          status: "completed",
          runId: peerRun,
          requestId: "req-1",
          questionAnswer: { requestId: "req-1", answers: { send: "Yes" } },
        }) as object),
        runId: peerRun,
      } as never,
    ]);

    const feed: ThreadFeedEntry[] = [
      message("setup", "user", 0),
      fromNico,
      answeredCard,
      message("a-after-answer", "assistant", 3, "Sent to Sam as confirmed.", peerRun),
    ];
    const derive = createBotFeedDeriver();
    const { rows } = derive(feed, settled);
    expect(
      rows.map((row) => {
        if (row.type === "message") {
          const marker = nukoPeerChatOf(row.message);
          if (marker !== null) return `peer:${marker.peer.key}:${marker.messageCount}`;
        }
        return row.id;
      }),
    ).toEqual(["peer:bot-nico:1", "a-after-answer"]);
    expect(
      deriveBotPeerConversations(feed, { latestRun: null })[0]?.messages.map((m) => m.id),
    ).toEqual(["from-nico"]);
  });

  it("collapses multi-Bot group messages (outbound, woken, and passive) into one mobile group pill and exposes the full transcript", () => {
    const homeEnv = EnvironmentId.make("env-home");
    const remoteEnv = EnvironmentId.make("env-laptop");
    const nicoId = ThreadId.make("bot-nico");
    const acmeId = ThreadId.make("bot-acme");
    const studioId = ThreadId.make("bot-studio");
    const groupRun = RunId.make("run-life-chat");
    const members = [
      { threadId: nicoId, environmentId: homeEnv, name: "Nico" },
      { threadId: acmeId, environmentId: homeEnv, name: "Acme" },
      { threadId: studioId, environmentId: remoteEnv, name: "Acme Web" },
    ];

    const fromAcmeBase = message(
      "g-in",
      "user",
      2,
      "Should we move Sunday lunch to 1pm?",
      groupRun,
    );
    if (fromAcmeBase.type !== "message") throw new Error("expected message");
    const fromAcme: ThreadFeedEntry = {
      ...fromAcmeBase,
      message: {
        ...fromAcmeBase.message,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: acmeId,
        projectedItem: {
          item: {
            type: "user_message",
            nukoBotGroup: {
              groupId: "life-chat",
              groupName: "Life chat",
              sender: members[1]!,
              members,
              hop: 0,
              recentSpeakers: [nukoBotGroupMemberKey(acmeId, homeEnv)],
            },
          },
        } as never,
      },
    };
    const replyOut = group("g-out-group", 3, [
      {
        ...(activity("g-out", 3, {
          type: "dynamic_tool",
          status: "completed",
          runId: groupRun,
          toolName: "mcp__t3-code__t3_bot_group_message",
          input: { group: "Life chat", message: "1pm works great for me." },
          output: {
            nukoChat: {
              kind: "group_message",
              groupId: "life-chat",
              groupName: "Life chat",
              members,
              text: "1pm works great for me.",
            },
          },
        }) as object),
        runId: groupRun,
      } as never,
    ]);
    const passiveStudio = group("g-passive-group", 5, [
      activity("g-passive", 5, {
        type: "notification",
        status: "completed",
        runId: null,
        source: {
          kind: "nuko_bot_group",
          groupId: "life-chat",
          groupName: "Life chat",
          members,
          sender: {
            threadId: studioId,
            environmentId: remoteEnv,
            name: "Acme Web",
            avatar: { shape: "rocket", color: "#1f7cf2" },
          },
        },
        summary: "1pm works for me too!",
        detail: "1pm works for me too!",
      }),
    ]);

    const feed: ThreadFeedEntry[] = [
      message("setup", "user", 0),
      message("owner-1", "user", 1, "Any plans for Sunday?", RunId.make("run-human")),
      fromAcme,
      replyOut,
      message("a-wrap", "assistant", 4, "Posted in Life chat.", groupRun),
      passiveStudio,
    ];
    const derive = createBotFeedDeriver();
    const { rows } = derive(feed, { ...settled, homeEnvironmentId: homeEnv });
    expect(
      rows.map((row) => {
        if (row.type === "message") {
          const marker = nukoPeerChatOf(row.message);
          if (marker !== null) {
            return `group:${marker.peer.key}:${marker.peer.name}:${marker.messageCount}`;
          }
        }
        return row.id;
      }),
    ).toEqual(["owner-1", `group:${nukoBotGroupKey("life-chat")}:Life chat:3`]);

    const conversations = deriveBotPeerConversations(feed, {
      latestRun: null,
      homeEnvironmentId: homeEnv,
    });
    expect(conversations).toHaveLength(1);
    expect(
      conversations[0]?.messages.map((m) => [m.direction, m.sender?.name ?? "self", m.text]),
    ).toEqual([
      ["from-peer", "Acme", "Should we move Sunday lunch to 1pm?"],
      ["to-peer", "self", "1pm works great for me."],
      ["from-peer", "Acme Web", "1pm works for me too!"],
    ]);
  });

  it("hides Nuko housekeeping messages and their replies by default, and surfaces them marked in developer view", () => {
    const rHuman = RunId.make("run-human");
    const rFlush = RunId.make("run-flush");
    const rCompact = RunId.make("run-compact");
    const rResume = RunId.make("run-resume");

    const sysMessage = (
      id: string,
      second: number,
      text: string,
      runId: RunId,
      extra: Record<string, unknown>,
    ): ThreadFeedEntry => {
      const entry = message(id, "user", second, text, runId);
      if (entry.type !== "message") throw new Error("expected message");
      return { ...entry, message: { ...entry.message, ...extra } };
    };

    const flushMemory = group("g-flush-mem", 2, [
      activity("a-flush-mem", 2, {
        type: "dynamic_tool",
        id: "a-flush-mem",
        status: "completed",
        runId: rFlush,
        toolName: "mcp__t3-code__t3_bot_remember",
        output: { nukoChat: { kind: "memory", memory: "own", text: "Saved fact" } },
      }),
    ]);
    const rWake = RunId.make("run-wake");
    const wakeGroup = group("g-wake", 6, [
      activity("a-wake", 6, {
        type: "notification",
        id: "a-wake",
        status: "completed",
        runId: rWake,
        source: { kind: "delegated_task", taskIds: ["node-1"] },
        summary: "Delegated task finished",
      }),
      activity("a-wake-mem", 6, {
        type: "dynamic_tool",
        id: "a-wake-mem",
        status: "completed",
        runId: rWake,
        toolName: "mcp__t3-code__t3_bot_remember",
        output: { nukoChat: { kind: "memory", memory: "own", text: "Saved wake fact" } },
      }),
    ]);
    const sentEntry: ThreadFeedEntry = {
      type: "sent-message",
      id: "sent-1",
      createdAt: at(7),
      runId: rWake,
      itemId: TurnItemId.make("sent-1"),
      text: "Release is ready.",
    };

    const feed: ThreadFeedEntry[] = [
      sysMessage("pre-compact-flush:bot-1:run-0", 1, "[Pre-compaction memory flush]", rFlush, {
        createdBy: "agent",
        creationSource: "server",
      }),
      flushMemory,
      message("a-flushed", "assistant", 3, "FLUSHED", rFlush),
      sysMessage("idle-compact:bot-1:run-flush", 4, "/compact", rCompact, {
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "beforeCacheExpires",
      }),
      sysMessage("limit-resume:bot-1:1", 5, "Continue where you left off.", rResume, {
        createdBy: "agent",
        creationSource: "server",
      }),
      wakeGroup,
      sentEntry,
      message("u-human", "user", 8, "Status?", rHuman),
      message("a-human", "assistant", 9, "All green.", rHuman),
    ];

    const derive = createBotFeedDeriver();
    const defaultResult = derive(feed, settled);
    expect(defaultResult.rows.map((row) => row.id)).toEqual(["sent-1", "u-human", "a-human"]);

    const devResult = derive(feed, { ...settled, developerView: true });
    // Labels must survive both pending-message merging and feed-grouping cloning (what ThreadFeed renders).
    const groupFeed = createThreadFeedGrouping();
    const groupedDevRows = groupFeed(appendPendingThreadMessages(devResult.rows, feed, []), {});
    expect(groupedDevRows.map((row) => [row.id, nukoSystemActivityOf(row)])).toEqual([
      ["pre-compact-flush:bot-1:run-0", "pre-compact-flush"],
      ["nuko-action:a-flush-mem", "background-activity"],
      ["a-flushed", "system-reply"],
      ["idle-compact:bot-1:run-flush", "idle-compact"],
      ["limit-resume:bot-1:1", "limit-resume"],
      ["nuko-sys:a-wake", "system-notification"],
      ["nuko-action:a-wake-mem", "background-activity"],
      ["sent-1", null],
      ["u-human", null],
      ["a-human", null],
    ]);

    // A split background run whose starter was paged out still hides quiet memory saves in default view
    // and marks them in developer view; a live streaming reply to a human turn is never labeled as
    // background activity in developer view.
    const rOrphan = RunId.make("run-orphan-flush");
    const rLiveHuman = RunId.make("run-live-human");
    const orphanMem = group("g-orphan-mem", 1, [
      activity("a-orphan-mem", 1, {
        type: "dynamic_tool",
        id: "a-orphan-mem",
        status: "completed",
        runId: rOrphan,
        toolName: "mcp__t3-code__t3_bot_remember",
        output: { nukoChat: { kind: "memory", memory: "own", text: "Orphan flush fact" } },
      }),
    ]);
    const liveFeed: ThreadFeedEntry[] = [
      orphanMem,
      sysMessage("u-live", 2, "How is it going?", rLiveHuman, {
        createdBy: "user",
        creationSource: "mobile",
      }),
      message("a-live-streaming", "assistant", 3, "Working on it...", rLiveHuman),
      message("a-live-flushed", "assistant", 4, "FLUSHED", rLiveHuman),
    ];
    const liveRunning: ThreadFeedLatestRun = {
      runId: rLiveHuman,
      status: "running",
      startedAt: at(2),
      completedAt: null,
      turnEnded: false,
    };
    const liveDefault = derive(liveFeed, { ...settled, latestRun: liveRunning });
    expect(liveDefault.rows.map((row) => row.id)).toEqual(["u-live"]);
    const liveDev = derive(liveFeed, { ...settled, latestRun: liveRunning, developerView: true });
    expect(liveDev.rows.map((row) => [row.id, nukoSystemActivityOf(row)])).toEqual([
      ["nuko-action:a-orphan-mem", "background-activity"],
      ["u-live", null],
      ["a-live-flushed", "system-reply"],
    ]);
  });

  it("keeps background task wakes and settled-turn cancelled-work restart notices private, showing only explicit send_to_user bubbles", () => {
    const rHuman = RunId.make("run-human-review");
    const rBgWake = RunId.make("run-human-bg-wake");
    const rSettledRestart = RunId.make("run-settled-restart-wake");

    const bgNotice = group("g-bg-done", 2, [
      activity("a-bg-done", 2, {
        type: "notification",
        id: "turn-item:message:message:thread:bot:ordinal:1:abc",
        runId: rBgWake,
        source: { kind: "command" },
        outcome: "completed",
        summary: 'Command "ACE test" finished',
      }),
    ]);
    const settledRestartNotice = group("g-settled-restart", 5, [
      activity("a-settled-restart", 5, {
        type: "notification",
        id: `turn-item:message:restart-continuation:${rHuman}`,
        runId: rSettledRestart,
        source: { kind: "system" },
        outcome: "updated",
        summary: "Nuko restarted and stopped background work",
        detail:
          "Note: the T3 server restarted, and this background work was cancelled before it finished.",
      }),
    ]);

    const uReview = message(
      "u-review",
      "user",
      0,
      "Test ACE Music on my laptop.",
      rHuman,
    ) as Extract<ThreadFeedEntry, { type: "message" }>;
    const feed: ThreadFeedEntry[] = [
      { ...uReview, message: { ...uReview.message, creationSource: "mobile" } },
      message("a-started", "assistant", 1, "Started the test in the background.", rHuman),
      bgNotice,
      {
        type: "sent-message",
        id: "sent-ace-laptop",
        createdAt: at(3),
        runId: rBgWake,
        itemId: TurnItemId.make("sent-ace-laptop"),
        text: "ACE Music works on your laptop.",
      },
      message(
        "a-bg-private-note",
        "assistant",
        4,
        "ACE Music works on Alex's laptop, and I've told him.",
        rBgWake,
      ),
      settledRestartNotice,
      message(
        "a-restart-private-note",
        "assistant",
        6,
        "I'd already told Alex it was installing, so I'm not sending a separate message.",
        rSettledRestart,
      ),
    ];

    const derive = createBotFeedDeriver();
    const chatRunIds = new Set<string>([rHuman]);
    const defaultResult = derive(feed, { ...settled, chatRunIds });
    expect(defaultResult.rows.map((row) => row.id)).toEqual([
      "u-review",
      "a-started",
      "sent-ace-laptop",
    ]);

    const devResult = derive(feed, { ...settled, chatRunIds, developerView: true });
    expect(devResult.rows.map((row) => [row.id, nukoSystemActivityOf(row)])).toEqual([
      ["u-review", null],
      ["a-started", null],
      ["nuko-sys:a-bg-done", "system-notification"],
      ["sent-ace-laptop", null],
      ["a-bg-private-note", "system-reply"],
      ["nuko-sys:a-settled-restart", "system-notification"],
      ["a-restart-private-note", "system-reply"],
    ]);
  });

  it("shows the Bot's final reply in mobile chat when a worker message steers into an unanswered human run", () => {
    const derive = createBotFeedDeriver();
    const runId = RunId.make("run-1441");
    const workerReply: ThreadFeedEntry = {
      type: "message",
      id: "w-reply",
      createdAt: at(2),
      message: {
        id: MessageId.make("w-reply"),
        role: "user",
        text: "No. No reader signed in.",
        attachments: [],
        runId,
        streaming: false,
        visibility: "local",
        sourceThreadId: threadId,
        createdAt: at(2),
        updatedAt: at(2),
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          environmentId: EnvironmentId.make("env:laptop"),
          threadId: ThreadId.make("mcp:launch:audit-lead"),
          title: "Acme facts audit",
        },
      },
    };
    const feed: ThreadFeedEntry[] = [
      {
        type: "message",
        id: "u-owner",
        createdAt: at(1),
        message: {
          id: MessageId.make("u-owner"),
          role: "user",
          text: "Figure it out - who is it",
          attachments: [],
          runId,
          streaming: false,
          visibility: "local",
          sourceThreadId: threadId,
          createdAt: at(1),
          updatedAt: at(1),
          createdBy: "user",
          creationSource: "mobile",
        },
      },
      workerReply,
      message(
        "a-owner",
        "assistant",
        3,
        "It's Google Play reviewing the new Android build.",
        runId,
      ),
    ];

    const { rows } = derive(feed, { ...settled, greeting: null });
    expect(rows.map((row) => row.id)).toEqual(["u-owner", "nuko-peer-chat:w-reply", "a-owner"]);
  });
});
