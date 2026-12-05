import { MessageId, RunId, ScheduledTaskId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry } from "../../session-logic";
import { resolveCitationPhase } from "../chat/citationProcedure";
import { computeStableMessagesTimelineRows } from "../chat/MessagesTimeline.logic";
import { deriveBotTimelineRows } from "./botTimelineRows.logic";

const runId = RunId.make("turn-1");
const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;

const message = (
  id: string,
  role: "user" | "assistant",
  second: number,
  text = id,
  run = runId,
): TimelineEntry => ({
  id,
  kind: "message",
  createdAt: at(second),
  message: {
    id: MessageId.make(id),
    role,
    text,
    runId: run,
    createdAt: at(second),
    updatedAt: at(second),
    streaming: false,
  },
});

const work = (
  id: string,
  second: number,
  fields: Partial<Extract<TimelineEntry, { kind: "work" }>["entry"]>,
): TimelineEntry => ({
  id,
  kind: "work",
  createdAt: at(second),
  entry: { id, createdAt: at(second), runId, label: id, tone: "tool", ...fields },
});

const running = {
  latestRun: { runId, status: "running" as const, startedAt: at(0), completedAt: null },
  isWorking: true,
};

/** The chat's rows above the presence row, which always closes a Bot's chat. */
const chatRows = (...args: Parameters<typeof deriveBotTimelineRows>) => {
  const rows = deriveBotTimelineRows(...args);
  expect(rows.at(-1)?.kind).toBe("bot-presence");
  return rows.slice(0, -1);
};

const presenceOf = (rows: ReturnType<typeof deriveBotTimelineRows>) => {
  const row = rows.at(-1);
  return row?.kind === "bot-presence" ? row : undefined;
};

describe("deriveBotTimelineRows", () => {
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
      if (setup.kind !== "message" || ask.kind !== "message") throw new Error("expected messages");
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
      const ids = (timelineEntries: TimelineEntry[]) =>
        chatRows({ timelineEntries, isWorking: false }).map((row) => row.id);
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
    const rows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        work("wake", 1, { itemType: "notification", tone: "info" }),
        work("thought", 2, { itemType: "reasoning", tone: "thinking" }),
        message("progress", "assistant", 3),
        work("read-thread", 4, {}),
        {
          id: "launched",
          kind: "event",
          createdAt: at(5),
          projectedItem: {
            item: { type: "thread_created", runId, targetThreadId: "worker-1", title: "Fix CI" },
          } as never,
        },
        work("failed", 6, { itemType: "error", toolLifecycleStatus: "failed", tone: "error" }),
        message("reply", "assistant", 7),
      ],
      isWorking: false,
    });
    expect(rows.map((row) => row.id)).toEqual(["ask", "launched", "failed", "reply"]);
    expect(rows[1]).toMatchObject({ kind: "event" });
    expect(rows.at(-1)).toMatchObject({ botAvatar: true, showAssistantMeta: true });

    // A greeting Bot opens the chat by asking, before the user's first message.
    const greeted = chatRows(
      { timelineEntries: [message("ask", "user", 0)], isWorking: false },
      { text: "What should I look after?", createdAt: at(0) },
    );
    expect(greeted.map((row) => row.id)).toEqual(["bot-greeting", "ask"]);
  });

  it("keeps a turn the user did not start private, except what the Bot sends them", () => {
    const wakeRun = RunId.make("turn-2");
    const timelineEntries: TimelineEntry[] = [
      message("setup", "user", 0),
      message("ask", "user", 0),
      message("reply", "assistant", 1),
      work("wake", 2, { itemType: "notification", tone: "info", runId: wakeRun }),
      message("wake-reply", "assistant", 3, "Worker done, nothing for you.", wakeRun),
    ];
    expect(chatRows({ timelineEntries, isWorking: false }).map((row) => row.id)).toEqual([
      "ask",
      "reply",
    ]);
    const sent = chatRows({
      timelineEntries: [
        ...timelineEntries,
        { id: "sent", kind: "sent-message", createdAt: at(4), runId: wakeRun, text: "PR merged." },
      ],
      isWorking: false,
    });
    expect(sent.map((row) => row.id)).toEqual(["ask", "reply", "sent"]);
    expect(sent.at(-1)).toMatchObject({ botAvatar: true, message: { text: "PR merged." } });
  });

  it("lands a phone's quote of a send_to_user message on its bubble, by the tool item id", () => {
    const timelineEntries: TimelineEntry[] = [
      message("ask", "user", 0),
      { id: "turn-item:tool:7", kind: "sent-message", createdAt: at(1), runId, text: "PR merged." },
    ];
    const rows = chatRows({ timelineEntries, isWorking: false });
    expect(
      resolveCitationPhase({
        history: { _tag: "found" },
        messageId: "turn-item:tool:7",
        entries: timelineEntries,
        rows,
      }),
    ).toEqual({ _tag: "ready", rowId: "turn-item:tool:7" });
  });

  it("shows a running turn on the presence row: thinking, working, typing, waiting", () => {
    const toolsOnly = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        work("read-thread", 1, {}),
      ],
      ...running,
    });
    expect(toolsOnly.map((row) => row.kind)).toEqual(["message", "bot-presence"]);
    // Between tool calls the row keeps the latest action.
    expect(presenceOf(toolsOnly)).toMatchObject({
      presence: { kind: "working", action: "read-thread" },
      steps: [{ id: "read-thread", label: "read-thread", state: "done" }],
    });

    // A tool under way is the action, named by the Bot's own progress line when it has one.
    const toolRunning = work("search", 2, {
      toolTitle: "Search mail",
      toolLifecycleStatus: "inProgress",
    });
    const working = deriveBotTimelineRows({
      timelineEntries: [message("setup", "user", 0), message("ask", "user", 0), toolRunning],
      ...running,
    });
    expect(presenceOf(working)?.presence).toEqual({ kind: "working", action: "Search mail" });
    const progress = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        message(
          "progress",
          "assistant",
          1,
          "Starting.\n\nI'll read [the report](t3-thread://x) for `0.2.0`.",
        ),
        toolRunning,
      ],
      ...running,
    });
    expect(progress.map((row) => row.id)).toEqual(["ask", "bot-presence"]);
    expect(presenceOf(progress)?.presence).toEqual({
      kind: "working",
      action: "I'll read the report for 0.2.0.",
    });
    // A new action replaces the memoized presence row.
    const stable = computeStableMessagesTimelineRows(toolsOnly, { result: [], byId: new Map() });
    expect(computeStableMessagesTimelineRows(progress, stable).result).toEqual(progress);

    // A message being written is the Bot typing; once the turn ends it is idle again.
    const reply = message("reply", "assistant", 3, "Hey");
    const typing = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        reply.kind === "message"
          ? { ...reply, message: { ...reply.message, streaming: true } }
          : reply,
      ],
      ...running,
    });
    expect(presenceOf(typing)?.presence).toEqual({ kind: "typing" });
    const settled = deriveBotTimelineRows({
      timelineEntries: [message("setup", "user", 0), message("ask", "user", 0), reply],
      isWorking: false,
    });
    expect(presenceOf(settled)).toEqual({
      kind: "bot-presence",
      id: "bot-presence",
      createdAt: null,
      presence: { kind: "idle" },
    });

    // The Bot's own pending approval leaves it waiting on you.
    const approval = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        work("approve", 1, {
          projectedItem: { item: { type: "approval_request", requestId: "req-1" } } as never,
        }),
      ],
      pendingApprovalRequestIds: new Set(["req-1" as never]),
      ...running,
    });
    expect(approval.map((row) => row.id)).toEqual(["ask", "approve", "bot-presence"]);
    expect(presenceOf(approval)?.presence).toEqual({ kind: "waiting" });
  });

  it("keeps an answer that the user's next message joined the turn after (#308)", () => {
    const answered: TimelineEntry[] = [
      message("setup", "user", 0),
      message("ask", "user", 1),
      work("search", 2, {}),
      message("steer", "user", 3),
      message("narration", "assistant", 4, "Checking the Bot's memory."),
      work("recall", 5, {}),
      message("steer-2", "user", 6),
      work("thought", 7, { itemType: "reasoning", tone: "thinking" }),
      message("answer", "assistant", 8, "Not really. Miami Web AI only covers client work."),
      message("quote", "user", 9),
      work("history", 10, {}),
    ];
    // Once the turn ends with its last reply, both answers show; narration a tool call followed
    // stays out.
    const settled = chatRows({
      timelineEntries: [...answered, message("reply", "assistant", 11, "Sorry about that.")],
      isWorking: false,
    });
    expect(settled.map((row) => row.id)).toEqual([
      "ask",
      "steer",
      "steer-2",
      "answer",
      "quote",
      "reply",
    ]);

    // The answer shows while the turn goes on, and the presence row does not repeat it.
    const live = deriveBotTimelineRows({ timelineEntries: answered, ...running });
    expect(live.map((row) => row.id)).toEqual([
      "ask",
      "steer",
      "steer-2",
      "answer",
      "quote",
      "bot-presence",
    ]);
    expect(presenceOf(live)?.presence).toEqual({ kind: "working", action: "history" });
  });

  it("finds no answers in a turn an internal prompt started, though the window takes it for setup", () => {
    const flush = message("flush", "user", 0, "Save what matters before compaction.");
    if (flush.kind !== "message") throw new Error("flush is a message");
    const rows = chatRows({
      timelineEntries: [
        { ...flush, message: { ...flush.message, createdBy: "agent" } },
        message("flushed", "assistant", 1, "FLUSHED"),
        message("steer", "user", 2),
        message("answer", "assistant", 3, "Here you go."),
      ],
      isWorking: false,
    });
    expect(rows.map((row) => row.id)).toEqual(["steer", "answer"]);
  });

  it("reads streaming, cut-off and commentary text from the timeline as narration", () => {
    const narration = message("narration", "assistant", 2, "Checking the inbox.");
    if (narration.kind !== "message") throw new Error("narration is a message");
    const streaming = { ...narration, message: { ...narration.message, streaming: true } };
    const commentary = {
      ...narration,
      projectedItem: { item: { type: "assistant_message", phase: "commentary" } } as never,
    };
    const cutOff = {
      ...narration,
      projectedItem: { item: { type: "assistant_message", status: "interrupted" } } as never,
    };
    for (const text of [streaming, cutOff, commentary]) {
      const rows = deriveBotTimelineRows({
        timelineEntries: [
          message("setup", "user", 0),
          message("ask", "user", 1),
          text,
          message("steer", "user", 3),
        ],
        ...running,
      });
      expect(rows.map((row) => row.id)).toEqual(["ask", "steer", "bot-presence"]);
    }
  });

  it("keeps a private turn's presence row idle", () => {
    const wakeRun = RunId.make("turn-2");
    const rows = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        message("reply", "assistant", 1),
        work("wake", 2, { runId: wakeRun, toolLifecycleStatus: "inProgress" }),
      ],
      latestRun: { runId: wakeRun, status: "running", startedAt: at(2), completedAt: null },
      isWorking: true,
    });
    expect(presenceOf(rows)).toEqual({
      kind: "bot-presence",
      id: "bot-presence",
      createdAt: null,
      presence: { kind: "idle" },
    });
  });

  it("shows a routine's runs as one line per routine, merging runs with nothing between", () => {
    const routine = (id: string, second: number, task: string): TimelineEntry => {
      const entry = message(id, "user", second, "Run the morning check", RunId.make(id));
      return entry.kind === "message"
        ? { ...entry, message: { ...entry.message, scheduledTaskId: ScheduledTaskId.make(task) } }
        : entry;
    };
    const rows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        routine("beat-1", 1, "heartbeat"),
        routine("beat-2", 2, "heartbeat"),
        routine("brief", 3, "briefing"),
        message("ask", "user", 4),
        routine("beat-3", 5, "heartbeat"),
      ],
      isWorking: false,
    });
    expect(
      rows.map((row) =>
        row.kind === "nuko-routine-run" ? [row.id, row.taskId, row.runs, row.lastRunAt] : row.id,
      ),
    ).toEqual([
      ["beat-1", "heartbeat", 2, at(2)],
      ["brief", "briefing", 1, at(3)],
      "ask",
      ["beat-3", "heartbeat", 1, at(5)],
    ]);

    // A history page that starts after the setup prompt opens on a routine run; it stays a run,
    // and the routine's private reply stays out of the chat.
    const paged = chatRows({
      timelineEntries: [
        routine("beat-4", 6, "heartbeat"),
        message("routine-reply", "assistant", 7, "Nothing new", RunId.make("beat-4")),
        message("later-ask", "user", 8, "Anything new?", RunId.make("ask-2")),
      ],
      isWorking: false,
    });
    expect(paged.map((row) => [row.kind, row.id])).toEqual([
      ["nuko-routine-run", "beat-4"],
      ["message", "later-ask"],
    ]);
  });

  it("lists the running turn's tool calls and failures as steps, and nothing else", () => {
    const rows = deriveBotTimelineRows({
      timelineEntries: [
        message("ask", "user", 0),
        work("thought", 1, { itemType: "reasoning", tone: "thinking" }),
        work("old-turn", 1, { runId: RunId.make("turn-0") }),
        work("read", 2, { toolTitle: "Read file", detail: "  AGENTS.md  " }),
        work("tests", 3, {
          label: "Ran command",
          command: "vp test",
          toolLifecycleStatus: "inProgress",
        }),
        work("boom", 4, {
          tone: "info",
          sourceActivityKind: "runtime.error",
          label: "Provider failed",
        }),
        {
          id: "launched",
          kind: "work",
          createdAt: at(5),
          entry: {
            id: "launched",
            createdAt: at(5),
            runId,
            label: "routine",
            tone: "tool",
            projectedItem: {
              item: { type: "thread_created", runId, targetThreadId: "worker-1", title: "Fix CI" },
            } as never,
          },
        },
      ],
      ...running,
    });
    expect(presenceOf(rows)?.steps).toEqual([
      { id: "read", label: "Read file", detail: "AGENTS.md", state: "done" },
      { id: "tests", label: "Ran command", detail: "vp test", state: "running" },
      { id: "boom", label: "Provider failed", state: "failed" },
    ]);
  });

  it("shows the reply and presence of a turn whose chat message is above the loaded rows", () => {
    // The history window starts inside a long turn Julio's message joined; the snapshot still
    // names its run as a chat run.
    const timelineEntries: TimelineEntry[] = [
      work("read-thread", 1, {}),
      message("reply", "assistant", 2),
    ];
    const settledTurn = { timelineEntries, isWorking: false };
    expect(chatRows(settledTurn, null).map((row) => row.id)).toEqual([]);
    expect(chatRows(settledTurn, null, new Set([runId])).map((row) => row.id)).toEqual(["reply"]);

    const runningTurn = { timelineEntries: [work("read-thread", 1, {})], ...running };
    const presence = presenceOf(deriveBotTimelineRows(runningTurn, null, new Set([runId])));
    expect(presence?.presence).toEqual({ kind: "working", action: "read-thread" });
    // Its start is paged out, so the chat loads earlier rows until the turn is whole.
    expect(presence?.turnStartUnloaded).toBe(true);
  });

  it("shows a notice about the Bot's own tools once, and hides other notices", () => {
    const notice = (id: string, second: number, nukoBotTool?: true) =>
      work(id, second, {
        itemType: "system_notice",
        tone: "info",
        sourceActivityKind: "runtime.warning",
        projectedItem: {
          item: {
            type: "system_notice",
            runId,
            message: id,
            level: "warning",
            ...(nukoBotTool ? { nukoBotTool } : {}),
          },
        } as never,
      });
    const rows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        notice("tool-missing", 1, true),
        notice("steer-unconfirmed", 2),
        message("reply", "assistant", 3),
      ],
      isWorking: false,
    });
    expect(rows.map((row) => row.id)).toEqual(["ask", "tool-missing", "reply"]);
    expect(rows[1]).toMatchObject({ kind: "work", groupedEntries: [{ id: "tool-missing" }] });
  });

  it("shows one line for what a Bot tool marked for the chat, and hides other tools", () => {
    const tool = (id: string, second: number, toolName: string, output: unknown) =>
      work(id, second, {
        projectedItem: {
          item: { type: "dynamic_tool", status: "completed", toolName, output, runId },
        } as never,
      });
    const routine = { kind: "routine", action: "created", routineId: "task-1", title: "Brief" };
    const rows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        tool("routine", 1, "mcp__t3-code__t3_bot_routine_save", { nukoChat: routine }),
        tool("plain", 2, "mcp__t3-code__t3_bot_routine_list", { routines: [] }),
        tool("other", 3, "mcp__acme__t3_bot_routine_save", { nukoChat: routine }),
        message("reply", "assistant", 4),
      ],
      isWorking: false,
    });
    expect(rows.map((row) => row.id)).toEqual(["ask", "routine", "reply"]);
    expect(rows[1]).toMatchObject({ kind: "event" });
  });

  it("loads the turn's start when only a later steer is loaded", () => {
    const rows = deriveBotTimelineRows(
      {
        timelineEntries: [message("steer", "user", 5), work("read", 6, {})],
        latestRun: { ...running.latestRun, userMessageId: MessageId.make("start") },
        isWorking: true,
      },
      null,
      new Set([runId]),
    );
    expect(presenceOf(rows)?.turnStartUnloaded).toBe(true);
  });

  it("keeps working after a tool the chat shows as its own line, while the Bot narrates", () => {
    const routine = { kind: "routine", action: "created", routineId: "task-1", title: "Brief" };
    const narrating = message("narration", "assistant", 3, "Now I'll check the inbox.");
    const rows = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        work("save", 1, {
          toolTitle: "Save routine",
          projectedItem: {
            item: {
              type: "dynamic_tool",
              status: "completed",
              toolName: "mcp__t3-code__t3_bot_routine_save",
              output: { nukoChat: routine },
              runId,
            },
          } as never,
        }),
        narrating.kind === "message"
          ? { ...narrating, message: { ...narrating.message, streaming: true } }
          : narrating,
      ],
      ...running,
    });
    expect(presenceOf(rows)?.presence).toEqual({
      kind: "working",
      action: "Now I'll check the inbox.",
    });
  });

  it("treats the notification that woke a turn as its start, and no later one", () => {
    const startMessage = MessageId.make("message:wake:1");
    const derive = (notificationId: string) =>
      presenceOf(
        deriveBotTimelineRows(
          {
            timelineEntries: [
              work(notificationId, 1, { itemType: "notification", tone: "info" }),
              message("steer", "user", 5),
              work("read", 6, {}),
            ],
            latestRun: { ...running.latestRun, userMessageId: startMessage },
            isWorking: true,
          },
          null,
          new Set([runId]),
        ),
      );
    expect(derive("turn-item:message:message%3Awake%3A1")).not.toHaveProperty("turnStartUnloaded");
    // A delegated task's notification steered in later is not the start.
    expect(derive("turn-item:message:later")?.turnStartUnloaded).toBe(true);
  });

  it("keeps working after the Bot sent the user a message, while it narrates", () => {
    const narrating = message("narration", "assistant", 3, "Now I'll check the inbox.");
    const rows = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        { id: "sent", kind: "sent-message", createdAt: at(2), runId, text: "On it." },
        narrating.kind === "message"
          ? { ...narrating, message: { ...narrating.message, streaming: true } }
          : narrating,
      ],
      ...running,
    });
    expect(presenceOf(rows)?.presence).toEqual({
      kind: "working",
      action: "Now I'll check the inbox.",
    });
  });

  it("gives a loaded start's history position, so a gap after it can be filled", () => {
    const start = message("start", "user", 0);
    const rows = deriveBotTimelineRows(
      {
        timelineEntries: [
          start.kind === "message"
            ? { ...start, projectedItem: { item: { ordinal: 7 } } as never }
            : start,
          work("read", 6, {}),
        ],
        latestRun: { ...running.latestRun, userMessageId: MessageId.make("start") },
        isWorking: true,
      },
      null,
      new Set([runId]),
    );
    expect(presenceOf(rows)).toMatchObject({ turnStartOrdinal: 7 });
    expect(presenceOf(rows)).not.toHaveProperty("turnStartUnloaded");
  });
});
