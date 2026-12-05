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
  it.each([
    ["web", "turn_start"],
    ["mobile", "turn_start"],
    ["web", "steer"],
    ["mobile", "steer"],
    ["server", "steer"],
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
      const other = message(
        "unrelated",
        "assistant",
        2,
        "Synthetic background event",
        RunId.make("other"),
      );
      expect(ids([own, other])).toEqual(["ask"]);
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
    // The worker it started is a line of its own, ahead of what the group still shows.
    expect(rows.map((row) => row.id)).toEqual([
      "ask",
      "nuko-action:launched",
      "work:failed",
      "reply",
    ]);
    expect(rows[2]).toMatchObject({ activities: [failed, { id: "question" }] });
    expect(presence.presence).toEqual({ kind: "idle" });

    // A greeting Bot opens the chat by asking, before the user's first message.
    const greeted = createBotFeedDeriver()([message("ask", "user", 0)], {
      ...settled,
      greeting: { threadId, text: "What should I look after?", createdAt: at(0) },
    });
    expect(greeted.rows.map((row) => row.id)).toEqual(["bot-greeting", "ask"]);
  });

  it("keeps an answer that the user's next message joined the turn after (#308)", () => {
    const answered: ThreadFeedEntry[] = [
      message("setup", "user", 0),
      message("ask", "user", 1),
      group("search", 2, [activity("search", 2, { type: "dynamic_tool" })]),
      message("narration", "assistant", 3, "Checking the Bot's memory."),
      group("recall", 4, [activity("recall", 4, { type: "dynamic_tool" })]),
      message("steer", "user", 5),
      group("thought", 6, [activity("thought", 6, { type: "reasoning" })]),
      message("answer", "assistant", 7, "Not really. Miami Web AI only covers client work."),
      message("quote", "user", 8),
      group("history", 9, [
        { ...(activity("history", 9, { type: "dynamic_tool" }) as object), runId } as never,
      ]),
    ];
    const ended = createBotFeedDeriver()(
      [...answered, message("reply", "assistant", 10, "Sorry about that.")],
      settled,
    );
    expect(ended.rows.map((row) => row.id)).toEqual(["ask", "steer", "answer", "quote", "reply"]);

    // The answer shows while the turn goes on, and the presence row does not repeat it.
    const live = createBotFeedDeriver()(answered, { ...settled, latestRun: running });
    expect(live.rows.map((row) => row.id)).toEqual(["ask", "steer", "answer", "quote"]);
    expect(live.presence.presence).toEqual({ kind: "working", action: "history" });
  });

  it("shows a notice about the Bot's own tools once, and hides other notices", () => {
    const toolMissing = activity("tool-missing", 1, {
      type: "system_notice",
      level: "warning",
      message: "Started without linear.",
      nukoBotTool: true,
    });
    const { rows } = createBotFeedDeriver()(
      [
        message("setup", "user", 0),
        message("ask", "user", 0),
        group("notices", 1, [
          toolMissing,
          activity("steer-unconfirmed", 2, { type: "system_notice", message: "Not confirmed." }),
        ]),
        message("reply", "assistant", 3),
      ],
      settled,
    );
    expect(rows.map((row) => row.id)).toEqual(["ask", "notices", "reply"]);
    expect(rows[1]).toMatchObject({ activities: [toolMissing] });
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

  it("shows the reply and presence of a turn whose chat message is above the loaded rows", () => {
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
    expect(runningTurn.presence.presence).toEqual({ kind: "thinking" });
    // Its start is paged out, so the chat loads earlier rows until the turn is whole.
    expect(runningTurn.presence.turnStartUnloaded).toBe(true);
  });

  it("shows a running turn on the presence row: thinking, working, typing, waiting", () => {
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
    expect(toolsOnly.presence).toEqual({
      type: "bot-presence",
      id: "bot-presence",
      createdAt: at(0),
      presence: { kind: "thinking" },
    });

    // A tool under way is the action, named by the Bot's own progress line when it has one.
    const progressFeed = [
      message("setup", "user", 0),
      message("ask", "user", 0),
      message(
        "progress",
        "assistant",
        1,
        "Starting.\n\nI'll read [the report](t3-thread://x) for `0.2.0`.",
      ),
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
    expect(progress.rows.map((row) => row.id)).toEqual(["ask"]);
    expect(progress.presence.presence).toEqual({
      kind: "working",
      action: "I'll read the report for 0.2.0.",
    });
    // The same state keeps the same row, so the list does not redraw it.
    expect(derive(progressFeed, { ...settled, latestRun: running }).presence).toBe(
      progress.presence,
    );

    // A message being written is the Bot typing.
    const writing = message("reply", "assistant", 3, "Hey");
    const typing = derive(
      [
        ...progressFeed.slice(0, 2),
        writing.type === "message"
          ? { ...writing, message: { ...writing.message, streaming: true } }
          : writing,
      ],
      { ...settled, latestRun: running },
    );
    expect(typing.presence.presence).toEqual({ kind: "typing" });

    // A Bot waiting on your approval or answer waits on you.
    expect(
      derive(progressFeed, { ...settled, latestRun: running, awaitingUser: true }).presence
        .presence,
    ).toEqual({ kind: "waiting" });
  });

  it("treats the notification that woke a turn as its start, and no later one", () => {
    const startMessage = MessageId.make("message:wake:1");
    const derive = (notificationId: string) =>
      createBotFeedDeriver()(
        [
          group("wake", 1, [
            activity("wake", 1, { type: "notification", id: notificationId }) as never,
          ]),
          message("steer", "user", 5),
        ],
        {
          ...settled,
          latestRun: { ...running, userMessageId: startMessage },
          chatRunIds: new Set([runId]),
        },
      ).presence;
    expect(derive("turn-item:message:message%3Awake%3A1")).not.toHaveProperty("turnStartUnloaded");
    // A delegated task's notification steered in later is not the start.
    expect(derive("turn-item:message:later").turnStartUnloaded).toBe(true);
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
    const { presence } = createBotFeedDeriver()(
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
    expect(presence.steps?.map((entry) => [entry.id, entry.state])).toEqual([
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
    expect(long.presence.steps).toHaveLength(45);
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
