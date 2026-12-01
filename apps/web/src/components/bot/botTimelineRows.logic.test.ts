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

describe("deriveBotTimelineRows", () => {
  it("shows a settled turn as your message and the Bot's final reply, never its setup prompt", () => {
    const rows = deriveBotTimelineRows({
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
    const greeted = deriveBotTimelineRows(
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
    expect(
      deriveBotTimelineRows({ timelineEntries, isWorking: false }).map((row) => row.id),
    ).toEqual(["ask", "reply"]);
    const sent = deriveBotTimelineRows({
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
    const rows = deriveBotTimelineRows({ timelineEntries, isWorking: false });
    expect(
      resolveCitationPhase({
        history: { _tag: "found" },
        messageId: "turn-item:tool:7",
        entries: timelineEntries,
        rows,
      }),
    ).toEqual({ _tag: "ready", rowId: "turn-item:tool:7" });
  });

  it("keeps a running turn's progress on the typing row, never in the chat", () => {
    const toolsOnly = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        work("read-thread", 1, {}),
      ],
      ...running,
    });
    expect(toolsOnly.map((row) => row.kind)).toEqual(["message", "bot-typing"]);
    expect(toolsOnly.at(-1)).not.toHaveProperty("detail");
    expect(toolsOnly.at(-1)).toMatchObject({
      steps: [{ id: "read-thread", label: "read-thread", state: "done" }],
    });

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
      ],
      ...running,
    });
    expect(progress.map((row) => row.id)).toEqual(["ask", "bot-typing"]);
    expect(progress.at(-1)).toMatchObject({ detail: "I'll read the report for 0.2.0." });
    // A new progress line replaces the memoized typing row.
    const stable = computeStableMessagesTimelineRows(toolsOnly, { result: [], byId: new Map() });
    expect(computeStableMessagesTimelineRows(progress, stable).result).toEqual(progress);

    // The Bot's own pending approval stands in for the typing row.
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
    expect(approval.map((row) => row.id)).toEqual(["ask", "approve"]);
  });

  it("shows a routine's runs as one line per routine, merging runs with nothing between", () => {
    const routine = (id: string, second: number, task: string): TimelineEntry => {
      const entry = message(id, "user", second, "Run the morning check", RunId.make(id));
      return entry.kind === "message"
        ? { ...entry, message: { ...entry.message, scheduledTaskId: ScheduledTaskId.make(task) } }
        : entry;
    };
    const rows = deriveBotTimelineRows({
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
    const paged = deriveBotTimelineRows({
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
    const typing = rows.at(-1);
    expect(typing?.kind).toBe("bot-typing");
    expect(typing?.kind === "bot-typing" ? typing.steps : undefined).toEqual([
      { id: "read", label: "Read file", detail: "AGENTS.md", state: "done" },
      { id: "tests", label: "Ran command", detail: "vp test", state: "running" },
      { id: "boom", label: "Provider failed", state: "failed" },
    ]);
  });

  it("shows the reply and typing row of a turn whose chat message is above the loaded rows", () => {
    // The history window starts inside a long turn Julio's message joined; the snapshot still
    // names its run as a chat run.
    const timelineEntries: TimelineEntry[] = [
      work("read-thread", 1, {}),
      message("reply", "assistant", 2),
    ];
    const settledTurn = { timelineEntries, isWorking: false };
    expect(deriveBotTimelineRows(settledTurn, null).map((row) => row.id)).toEqual([]);
    expect(deriveBotTimelineRows(settledTurn, null, new Set([runId])).map((row) => row.id)).toEqual(
      ["reply"],
    );

    const runningTurn = { timelineEntries: [work("read-thread", 1, {})], ...running };
    expect(deriveBotTimelineRows(runningTurn, null, new Set([runId])).map((row) => row.id)).toEqual(
      ["bot-typing"],
    );
  });

  it("shows one line for what a Bot tool marked for the chat, and hides other tools", () => {
    const tool = (id: string, second: number, toolName: string, output: unknown) =>
      work(id, second, {
        projectedItem: {
          item: { type: "dynamic_tool", status: "completed", toolName, output, runId },
        } as never,
      });
    const routine = { kind: "routine", action: "created", routineId: "task-1", title: "Brief" };
    const rows = deriveBotTimelineRows({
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
});
