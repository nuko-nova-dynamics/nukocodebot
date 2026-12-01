import { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadFeedEntry, ThreadFeedLatestRun } from "../../lib/threadActivity";
import {
  botFeedOpensTimeGroup,
  createBotFeedDeriver,
  nukoBotFeedAction,
  nukoBotRowIsMeasured,
  nukoRoutineRunOf,
} from "./botFeed.logic";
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
  it("shows a settled turn as your message and the Bot's final reply, never its setup prompt", () => {
    const failed = activity("failed", 6, {
      type: "error",
      status: "failed",
      failure: { class: "provider" },
    });
    const { rows, typing } = createBotFeedDeriver()(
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
    // The worker it started is a line of its own, ahead of what the group still shows.
    expect(rows.map((row) => row.id)).toEqual([
      "ask",
      "nuko-action:launched",
      "work:failed",
      "reply",
    ]);
    expect(rows[2]).toMatchObject({ activities: [failed, { id: "question" }] });
    expect(typing).toBeNull();

    // A greeting Bot opens the chat by asking, before the user's first message.
    const greeted = createBotFeedDeriver()([message("ask", "user", 0)], {
      ...settled,
      greeting: { threadId, text: "What should I look after?", createdAt: at(0) },
    });
    expect(greeted.rows.map((row) => row.id)).toEqual(["bot-greeting", "ask"]);
  });

  it("keeps a turn the user did not start private, except what the Bot sends them", () => {
    const wakeRun = RunId.make("turn-2");
    const { rows } = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        message("reply", "assistant", 1),
        message("wake-reply", "assistant", 3, "Worker done, nothing for you.", wakeRun),
        { type: "sent-message", id: "sent", createdAt: at(4), runId: wakeRun, text: "PR merged." },
      ],
      settled,
    );
    expect(rows.map((row) => row.id)).toEqual(["ask", "reply", "sent"]);
    expect(rows.at(-1)).toMatchObject({ message: { role: "assistant", text: "PR merged." } });
  });

  it("draws a send_to_user message under its tool item id, which a quote of it names", () => {
    const sent: ThreadFeedEntry = {
      type: "sent-message",
      id: `sent-message:local:${threadId}:turn-item:tool:7`,
      createdAt: at(2),
      runId,
      text: "PR merged.",
    };
    const feed = [message("ask", "user", 0), sent];
    const { rows } = createBotFeedDeriver()(feed, settled);
    const bubble = rows.at(-1);
    expect(bubble).toMatchObject({ type: "message", id: "turn-item:tool:7" });
    // The jump to a quote of it finds the row in the feed before the chat reshapes it.
    expect(nukoFeedHoldsSentMessage(feed, threadId, bubble!.id)).toBe(true);
  });

  it("marks only the chat's own send_to_user bubbles to report when they are seen", () => {
    const sent: ThreadFeedEntry = {
      type: "sent-message",
      id: `sent-message:local:${threadId}:turn-item:tool:8`,
      createdAt: at(2),
      runId,
      text: "Deployed.",
    };
    const { rows } = createBotFeedDeriver()(
      [message("setup", "user", 0), message("ask", "user", 0), sent],
      settled,
    );
    const [ask, bubble] = rows.map((row) => (row.type === "message" ? row.message : undefined));
    expect(nukoIsSentMessage(bubble)).toBe(true);
    expect(nukoIsSentMessage(ask)).toBe(false);
  });

  it("shows the reply and typing row of a turn whose chat message is above the loaded rows", () => {
    // The history window starts inside a long turn Julio's message joined; the snapshot still
    // names its run as a chat run.
    const feed = [
      group("tools", 1, [activity("read", 1, { type: "dynamic_tool" })]),
      message("reply", "assistant", 2),
    ];
    expect(createBotFeedDeriver()(feed, settled).rows.map((row) => row.id)).toEqual([]);
    const chatRunIds = new Set([runId]);
    expect(
      createBotFeedDeriver()(feed, { ...settled, chatRunIds }).rows.map((row) => row.id),
    ).toEqual(["reply"]);

    const runningTurn = createBotFeedDeriver()(feed.slice(0, 1), {
      ...settled,
      latestRun: running,
      chatRunIds,
    });
    expect(runningTurn.typing).toMatchObject({ type: "bot-typing" });
  });

  it("keeps a running turn's progress on the typing row, never in the chat", () => {
    const derive = createBotFeedDeriver();
    const toolsOnly = derive(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        group("tools", 1, [activity("read", 1, { type: "dynamic_tool" })]),
      ],
      { ...settled, latestRun: running },
    );
    expect(toolsOnly.rows.map((row) => row.id)).toEqual(["ask"]);
    expect(toolsOnly.typing).toEqual({ type: "bot-typing", id: "bot-typing", createdAt: at(0) });

    const progressFeed = [
      message("setup", "user", 0),
      message("ask", "user", 0),
      message(
        "progress",
        "assistant",
        1,
        "Starting.\n\nI'll read [the report](t3-thread://x) for `0.2.0`.",
      ),
    ];
    const progress = derive(progressFeed, { ...settled, latestRun: running });
    expect(progress.rows.map((row) => row.id)).toEqual(["ask"]);
    expect(progress.typing).toMatchObject({ detail: "I'll read the report for 0.2.0." });
    // The same line keeps the same row, so the list does not redraw it.
    expect(derive(progressFeed, { ...settled, latestRun: running }).typing).toBe(progress.typing);

    // A Bot waiting on your approval or answer is not typing.
    expect(
      derive(progressFeed, { ...settled, latestRun: running, awaitingUser: true }).typing,
    ).toBeNull();
  });

  it("draws each thing the Bot did as its own row, among tools the chat hides", () => {
    const event = { kind: "routine", action: "created", routineId: "task-1", title: "Brief" };
    const { rows } = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        group("tools", 1, [
          activity("read", 1, { type: "dynamic_tool", status: "completed", toolName: "read" }),
          activity("save", 2, {
            type: "dynamic_tool",
            status: "completed",
            toolName: "mcp__t3-code__t3_bot_routine_save",
            output: { nukoChat: event },
          }),
          activity("other", 3, {
            type: "dynamic_tool",
            status: "completed",
            toolName: "mcp__acme__t3_bot_routine_save",
            output: { nukoChat: event },
          }),
        ]),
        message("reply", "assistant", 4),
      ],
      settled,
    );
    expect(rows.map((row) => row.id)).toEqual(["ask", "nuko-action:save", "reply"]);
    expect(nukoBotFeedAction(rows[1]!)).toEqual(event);
    expect(nukoBotFeedAction(rows[0]!)).toBeNull();
  });

  it("measures a worker row only in a Bot's chat; other threads keep its fixed height", () => {
    const row = group("work", 1, [
      activity("launched", 1, { type: "thread_created", targetThreadId: "worker-1" }),
    ]);
    expect(nukoBotRowIsMeasured({ threadId }, row)).toBe(true);
    expect(nukoBotRowIsMeasured(null, row)).toBe(false);
  });
});

describe("botFeedOpensTimeGroup", () => {
  it("marks the first message and each one after a half-hour pause", () => {
    const later = (id: string, minutes: number): ThreadFeedEntry => {
      const entry = message(id, "user", 0) as Extract<ThreadFeedEntry, { type: "message" }>;
      const createdAt = new Date(Date.parse(at(0)) + minutes * 60_000).toISOString();
      return {
        ...entry,
        createdAt,
        message: { ...entry.message, createdAt, updatedAt: createdAt },
      };
    };
    const greeting = { threadId, text: "Hi!", createdAt: at(0) };
    createBotFeedDeriver()([later("soon", 10), later("after-pause", 50)], { ...settled, greeting });
    expect(botFeedOpensTimeGroup("bot-greeting")).toBe(true);
    expect(botFeedOpensTimeGroup("soon")).toBe(false);
    expect(botFeedOpensTimeGroup("after-pause")).toBe(true);
  });
  it("lists the running turn's tool calls and failures as steps, not its actions", () => {
    const step = (id: string, second: number, item: object, workEntry: object = {}) =>
      ({ ...(activity(id, second, item, workEntry) as object), runId }) as never;
    const { typing } = createBotFeedDeriver()(
      [
        message("ask", "user", 0),
        group("tools", 1, [
          step("read", 1, { type: "dynamic_tool" }, { toolLifecycleStatus: "completed" }),
          step("thought", 2, { type: "reasoning" }, { tone: "thinking" }),
          step("launched", 3, { type: "thread_created", targetThreadId: "worker-1" }),
          step("test", 4, { type: "command_execution" }, { toolLifecycleStatus: "failed" }),
          step("edit", 5, { type: "file_change" }, { toolLifecycleStatus: "inProgress" }),
        ]),
      ],
      { ...settled, latestRun: running, chatRunIds: new Set([runId]) },
    );
    expect(typing?.steps?.map((entry) => [entry.id, entry.state])).toEqual([
      ["read", "done"],
      ["test", "failed"],
      ["edit", "running"],
    ]);

    // A long turn keeps every step, so the toggle's count is the true one.
    const long = createBotFeedDeriver()(
      [
        message("ask", "user", 0),
        group(
          "tools",
          1,
          Array.from({ length: 45 }, (_, index) =>
            step(
              `call-${index}`,
              1,
              { type: "dynamic_tool" },
              { toolLifecycleStatus: "completed" },
            ),
          ),
        ),
      ],
      { ...settled, latestRun: running, chatRunIds: new Set([runId]) },
    );
    expect(long.typing?.steps).toHaveLength(45);
  });

  it("shows a routine's runs as one line, merging runs with nothing between them", () => {
    const morning = ScheduledTaskId.make("morning");
    const routine = (id: string, second: number, taskId = morning): ThreadFeedEntry => {
      const entry = message(id, "user", second, "Routine prompt");
      if (entry.type !== "message") throw new Error("not a message");
      return { ...entry, message: { ...entry.message, scheduledTaskId: taskId } };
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
    // The rows keep their identity while nothing changes, which the list's memoization needs.
    expect(derive(feed, settled).rows[0]).toBe(rows[0]);

    // The line keeps the prompt's place in history, not its "New session" divider.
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

    // A window of history that opens on a routine's prompt holds no setup prompt to hide.
    const paged = derive([routine("run-1", 1), message("ask", "user", 3)], settled);
    expect(paged.rows.map((row) => row.id)).toEqual(["nuko-routine-run:run-1", "ask"]);
  });
});
