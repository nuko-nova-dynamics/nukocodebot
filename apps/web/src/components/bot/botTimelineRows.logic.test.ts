import {
  EnvironmentId,
  MessageId,
  nukoBotGroupKey,
  nukoBotGroupMemberKey,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { nukoIsFoldedCardAnswerMessage } from "@t3tools/shared/nuko/chatCards";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry } from "../../session-logic";
import { computeStableMessagesTimelineRows } from "../chat/MessagesTimeline.logic";
import {
  BOT_TIMELINE_WINDOW_SIZE,
  deriveBotPeerConversations,
  deriveBotTimelineRows,
  nukoApprovalOutcomeText,
  nukoBotApprovalOutcomes,
  nukoBotTurnFoldLabel,
  windowBotTimelineRows,
} from "./botTimelineRows.logic";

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
      expect(
        ids([own, message("unrelated", "assistant", 2, "Background", RunId.make("other"))]),
      ).toEqual(["ask"]);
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
    expect(rows.map((row) => row.id)).toEqual(["ask", "turn-fold:turn-1", "failed", "reply"]);
    expect(rows[1]).toMatchObject({
      kind: "nuko-bot-turn-fold",
      workers: [{ id: "launched", title: "Fix CI" }],
    });
    expect(rows.at(-1)).toMatchObject({ botAvatar: true, showAssistantMeta: true });

    const greeted = chatRows(
      { timelineEntries: [message("ask", "user", 0)], isWorking: false },
      { text: "What should I look after?", createdAt: at(0) },
    );
    expect(greeted.map((row) => row.id)).toEqual(["bot-greeting", "ask"]);
  });

  it("keeps a private turn out of chat and idle on presence, except explicit send_to_user bubbles", () => {
    const wakeRun = RunId.make("turn-2");
    const timelineEntries: TimelineEntry[] = [
      message("setup", "user", 0),
      message("ask", "user", 0),
      message("reply", "assistant", 1),
      work("wake", 2, {
        itemType: "notification",
        tone: "info",
        runId: wakeRun,
        toolLifecycleStatus: "inProgress",
      }),
      message("wake-reply", "assistant", 3, "Worker done, nothing for you.", wakeRun),
    ];
    expect(chatRows({ timelineEntries, isWorking: false }).map((row) => row.id)).toEqual([
      "ask",
      "reply",
    ]);
    const runningPrivate = deriveBotTimelineRows({
      timelineEntries: timelineEntries.slice(0, 4),
      latestRun: { runId: wakeRun, status: "running", startedAt: at(2), completedAt: null },
      isWorking: true,
    });
    expect(presenceOf(runningPrivate)?.presence).toEqual({ kind: "idle" });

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

  it("derives working, typing, waiting, and idle presence and updates memoized presence rows", () => {
    const toolsOnly = deriveBotTimelineRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        work("read-thread", 1, {}),
      ],
      ...running,
    });
    expect(presenceOf(toolsOnly)?.presence).toEqual({ kind: "working", action: "read-thread" });

    const toolRunning = work("search", 2, {
      toolTitle: "Search mail",
      toolLifecycleStatus: "inProgress",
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
        toolRunning,
      ],
      ...running,
    });
    expect(presenceOf(progress)?.presence).toEqual({
      kind: "working",
      action: "I'll read the report for 0.2.0.",
    });
    const stable = computeStableMessagesTimelineRows(toolsOnly, { result: [], byId: new Map() });
    expect(computeStableMessagesTimelineRows(progress, stable).result).toEqual(progress);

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

  it("shows a routine's runs as one line per routine, merging adjacent runs and handling paged routine start", () => {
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
        work("launched", 5, {
          projectedItem: {
            item: { type: "thread_created", runId, targetThreadId: "worker-1", title: "Fix CI" },
          } as never,
        }),
      ],
      ...running,
    });
    expect(presenceOf(rows)?.steps).toEqual([
      { id: "read", label: "Read file", detail: "AGENTS.md", state: "done" },
      { id: "tests", label: "Ran command", detail: "vp test", state: "running" },
      { id: "boom", label: "Provider failed", state: "failed" },
    ]);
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

  it("tracks unloaded vs loaded turn starts across chatRunIds, steers, wake notifications, and ordinals", () => {
    const chatRuns = new Set([runId]);
    const pagedEntries = [work("read-thread", 1, {}), message("reply", "assistant", 2)];
    expect(
      chatRows({ timelineEntries: pagedEntries, isWorking: false }, null).map((r) => r.id),
    ).toEqual([]);
    expect(
      chatRows({ timelineEntries: pagedEntries, isWorking: false }, null, chatRuns).map(
        (r) => r.id,
      ),
    ).toEqual(["turn-fold:turn-1", "reply"]);

    expect(
      presenceOf(
        deriveBotTimelineRows(
          { timelineEntries: [work("read-thread", 1, {})], ...running },
          null,
          chatRuns,
        ),
      ),
    ).toMatchObject({
      presence: { kind: "working", action: "read-thread" },
      turnStartUnloaded: true,
    });

    // Only a later steer loaded -> still unloaded.
    expect(
      presenceOf(
        deriveBotTimelineRows(
          {
            timelineEntries: [message("steer", "user", 5), work("read", 6, {})],
            latestRun: { ...running.latestRun, userMessageId: MessageId.make("start") },
            isWorking: true,
          },
          null,
          chatRuns,
        ),
      )?.turnStartUnloaded,
    ).toBe(true);

    // Matching wake notification satisfies start; later delegated notification does not.
    const wakeStart = MessageId.make("message:wake:1");
    const deriveWake = (notificationId: string) =>
      presenceOf(
        deriveBotTimelineRows(
          {
            timelineEntries: [
              work(notificationId, 1, { itemType: "notification", tone: "info" }),
              message("steer", "user", 5),
              work("read", 6, {}),
            ],
            latestRun: { ...running.latestRun, userMessageId: wakeStart },
            isWorking: true,
          },
          null,
          chatRuns,
        ),
      );
    expect(deriveWake("turn-item:message:message%3Awake%3A1")).not.toHaveProperty(
      "turnStartUnloaded",
    );
    expect(deriveWake("turn-item:message:later")?.turnStartUnloaded).toBe(true);

    // Loaded start exposes its ordinal for gap filling.
    const start = message("start", "user", 0);
    const loadedStart = presenceOf(
      deriveBotTimelineRows(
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
        chatRuns,
      ),
    );
    expect(loadedStart).toMatchObject({ turnStartOrdinal: 7 });
    expect(loadedStart).not.toHaveProperty("turnStartUnloaded");
  });

  it("folds a card's answer message when its question card is drawn, keeping the reply turn and unanchored answers", () => {
    const askRun = RunId.make("turn-ask");
    const replyRun = RunId.make("turn-reply");
    const retryRun = RunId.make("turn-retry");
    const freeTextRun = RunId.make("turn-free-text");
    const unanchoredRun = RunId.make("turn-unanchored");
    const questionCard = (id: string, second: number, questionId: string, question: string) =>
      work(id, second, {
        runId: askRun,
        projectedItem: {
          item: {
            type: "dynamic_tool",
            status: "completed",
            runId: askRun,
            toolName: "mcp__t3-code__t3_bot_ask",
            output: {
              nukoChat: {
                kind: "question",
                questionId,
                question,
                options: [{ label: "API token on each" }, { label: "Full sign-in on each" }],
              },
            },
          },
        } as never,
      });

    const rows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0, "Check instabox", askRun),
        questionCard("card-opt", 1, "q-opt", "How should we sign them in?"),
        questionCard("card-free", 2, "q-free", "Enable nightly checks?"),
        message(
          "nuko-question-answer:q-opt",
          "user",
          3,
          "> How should we sign them in?\n>\n> B. Full sign-in on each\n\nB",
          replyRun,
        ),
        message("reply-opt", "assistant", 4, "Signed in on both.", replyRun),
        message(
          "nuko-question-answer:q-opt:1",
          "user",
          5,
          "> How should we sign them in?\n>\n> B. Full sign-in on each\n\nB",
          retryRun,
        ),
        message("reply-retry", "assistant", 6, "Confirmed.", retryRun),
        message(
          "nuko-question-answer:q-free",
          "user",
          7,
          "> Enable nightly checks?\n\nOnly on weekdays, skip weekends.",
          freeTextRun,
        ),
        message("reply-free", "assistant", 8, "Weekdays only it is.", freeTextRun),
        message(
          "nuko-question-answer:q-above-page",
          "user",
          9,
          "> Older question above loaded window?\n\nCustom typed answer.",
          unanchoredRun,
        ),
        message("reply-unanchored", "assistant", 10, "Noted.", unanchoredRun),
      ],
      isWorking: false,
    });

    expect(rows.map((row) => row.id)).toEqual([
      "ask",
      "card-opt",
      "card-free",
      "reply-opt",
      "reply-retry",
      "reply-free",
      "nuko-question-answer:q-above-page",
      "reply-unanchored",
    ]);

    // A folded card answer that carries a modelSwitch divider stays divider-only so the divider survives.
    const switchedAnswer = message(
      "nuko-question-answer:q-opt",
      "user",
      3,
      "> How should we sign them in?\n>\n> B. Full sign-in on each\n\nB",
      replyRun,
    );
    if (switchedAnswer.kind !== "message") throw new Error("expected message");
    const switchedRows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0, "Check instabox", askRun),
        questionCard("card-opt", 1, "q-opt", "How should we sign them in?"),
        {
          ...switchedAnswer,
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
        message("reply-opt", "assistant", 4, "Signed in on both.", replyRun),
      ],
      isWorking: false,
    });
    expect(switchedRows.map((row) => row.id)).toEqual([
      "ask",
      "card-opt",
      "nuko-question-answer:q-opt",
      "reply-opt",
    ]);
    const dividerRow = switchedRows[2];
    expect(dividerRow?.kind).toBe("message");
    if (dividerRow?.kind === "message") {
      expect(nukoIsFoldedCardAnswerMessage(dividerRow.message)).toBe(true);
    }

    // When a card aged out of the loaded window, knownFoldedQuestionIds still folds its answer
    // while keeping truly unanchored answers visible.
    const agedOutRows = chatRows(
      {
        timelineEntries: [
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
        isWorking: false,
      },
      null,
      undefined,
      new Set(["q-aged-out"]),
    );
    expect(agedOutRows.map((row) => row.id)).toEqual(["nuko-question-answer:q-truly-unanchored"]);
  });

  it("scopes synthetic Bot greeting and presence row ids per threadId", () => {
    const rowsA = deriveBotTimelineRows(
      { timelineEntries: [message("ask", "user", 1)], isWorking: false },
      { text: "Hi!", createdAt: at(0) },
      undefined,
      undefined,
      "bot-a",
    );
    const rowsB = deriveBotTimelineRows(
      { timelineEntries: [message("ask", "user", 1)], isWorking: false },
      { text: "Hi!", createdAt: at(0) },
      undefined,
      undefined,
      "bot-b",
    );
    expect(rowsA[0]?.id).toBe("bot-greeting:bot-a");
    expect(rowsA.at(-1)?.id).toBe("bot-presence:bot-a");
    expect(rowsB[0]?.id).toBe("bot-greeting:bot-b");
    expect(rowsB.at(-1)?.id).toBe("bot-presence:bot-b");

    // Suppressing the greeting row when older history is unloaded must not flip setup-prompt detection.
    const baseServerMsg = message("from-server", "user", 2, "Server note");
    const fromServer: TimelineEntry =
      baseServerMsg.kind === "message"
        ? {
            ...baseServerMsg,
            message: {
              ...baseServerMsg.message,
              createdBy: "user",
              creationSource: "server",
            },
          }
        : baseServerMsg;
    // Without greeting config, this first loaded message would be hidden as a setup prompt.
    const withoutGreeting = deriveBotTimelineRows(
      { timelineEntries: [fromServer], isWorking: false },
      null,
      undefined,
      undefined,
      "bot-a",
    );
    expect(withoutGreeting.some((row) => row.id === "from-server")).toBe(false);
    // With greeting config + suppressGreetingRow, the greeting row is omitted but from-server stays visible.
    const suppressed = deriveBotTimelineRows(
      { timelineEntries: [fromServer], isWorking: false },
      { text: "Hi!", createdAt: at(0) },
      undefined,
      undefined,
      "bot-a",
      true,
    );
    expect(suppressed.some((row) => row.id === "bot-greeting:bot-a")).toBe(false);
    expect(suppressed.some((row) => row.kind === "message" && row.id === "from-server")).toBe(true);
  });

  it("moves Bot-to-Bot messages, handoffs, and peer replies to a compact marker while keeping send_to_user in main chat", () => {
    const peerRun = RunId.make("turn-peer");
    const replyRun = RunId.make("turn-miami-reply");
    const baseFromNico = message("from-nico", "user", 2, "Hey JWC, check Joel's email.", peerRun);
    if (baseFromNico.kind !== "message") throw new Error("expected message");
    const fromNico: TimelineEntry = {
      ...baseFromNico,
      message: {
        ...baseFromNico.message,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: "bot-nico" as never,
      },
    };
    const askMiami = work("ask-miami", 3, {
      runId: peerRun,
      projectedItem: {
        item: {
          type: "dynamic_tool",
          status: "completed",
          runId: peerRun,
          toolName: "mcp__t3-code__t3_bot_message",
          input: { bot: "Miami Web AI", message: "Check the live stream schedule for Joel." },
          output: {
            nukoChat: {
              kind: "handoff",
              threadId: "bot-miami",
              name: "Miami Web AI",
              text: "Check the live stream schedule for Joel.",
            },
          },
        },
      } as never,
    });
    const peerMemory = work("peer-mem", 4, {
      runId: peerRun,
      projectedItem: {
        item: {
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
        },
      } as never,
    });
    const baseMiamiAnswer = message(
      "from-miami",
      "user",
      6,
      "Miami Web AI's answer to your message:\n\nLive stream is up.",
      replyRun,
    );
    if (baseMiamiAnswer.kind !== "message") throw new Error("expected message");
    const fromMiami: TimelineEntry = {
      ...baseMiamiAnswer,
      message: {
        ...baseMiamiAnswer.message,
        createdBy: "agent",
        creationSource: "server",
        senderThreadId: "bot-miami" as never,
      },
    };
    const timelineEntries: TimelineEntry[] = [
      message("setup", "user", 0),
      message("julio-ask", "user", 1, "Yes, send it"),
      message("jwc-reply-julio", "assistant", 1, "Sent to Joel."),
      fromNico,
      askMiami,
      peerMemory,
      message("jwc-reply-nico", "assistant", 5, "Sent you the findings.", peerRun),
      fromMiami,
      {
        id: "sent-to-julio",
        kind: "sent-message",
        createdAt: at(7),
        runId: replyRun,
        text: "Draft for Joel is ready for your approval.",
      },
      message("jwc-internal-after-miami", "assistant", 8, "Told Julio.", replyRun),
    ];

    const rows = chatRows({ timelineEntries, isWorking: false });
    // Main chat keeps Julio's exchange, two collapsed peer pills (Nico & Miami Web AI), and send_to_user.
    expect(
      rows.map((row) =>
        row.kind === "nuko-peer-chat"
          ? `peer:${row.marker.peer.key}:${row.marker.messageCount}`
          : row.id,
      ),
    ).toEqual([
      "julio-ask",
      "jwc-reply-julio",
      "peer:bot-nico:2",
      "peer:bot-miami:2",
      "sent-to-julio",
      "peer:bot-miami:1",
    ]);

    // Presence stays idle during a peer-started running turn.
    const runningPeer = deriveBotTimelineRows({
      timelineEntries: [message("setup", "user", 0), fromNico],
      latestRun: { runId: peerRun, status: "running", startedAt: at(2), completedAt: null },
      isWorking: true,
    });
    expect(presenceOf(runningPeer)?.presence).toEqual({ kind: "idle" });

    // Peer conversations contain the full Bot-to-Bot transcripts.
    const conversations = deriveBotPeerConversations(timelineEntries, { activeRunId: null });
    expect(conversations.map((c) => c.peer.key)).toEqual(["bot-miami", "bot-nico"]);
    expect(conversations[0]?.messages.map((m) => [m.direction, m.text])).toEqual([
      ["to-peer", "Check the live stream schedule for Joel."],
      ["from-peer", "Live stream is up."],
      ["to-peer", "Told Julio."],
    ]);
    expect(conversations[1]?.messages.map((m) => [m.direction, m.text])).toEqual([
      ["from-peer", "Hey JWC, check Joel's email."],
      ["to-peer", "Sent you the findings."],
    ]);
  });

  it("keeps worker rows and Julio's double-steered replies in main chat during a peer-started run", () => {
    const mixedRun = RunId.make("run-peer-mixed");
    const fromNicoBase = message("from-nico", "user", 1, "Check the deploy.", mixedRun);
    if (fromNicoBase.kind !== "message") throw new Error("expected message");
    const fromNico: TimelineEntry = {
      ...fromNicoBase,
      message: {
        ...fromNicoBase.message,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: "bot-nico" as never,
      },
    };
    const peerWorker = work("peer-worker", 2, {
      runId: mixedRun,
      projectedItem: {
        item: {
          type: "thread_created",
          id: "peer-worker",
          status: "completed",
          runId: mixedRun,
          targetThreadId: "worker-1",
          title: "Fix deploy check",
        },
      } as never,
    });
    const steer1Base = message("julio-steer-1", "user", 4, "Check metrics too", mixedRun);
    const steer2Base = message("julio-steer-2", "user", 6, "And alerts?", mixedRun);
    if (steer1Base.kind !== "message" || steer2Base.kind !== "message") {
      throw new Error("expected messages");
    }
    const steer1: TimelineEntry = {
      ...steer1Base,
      message: { ...steer1Base.message, inputIntent: "steer" },
    };
    const steer2: TimelineEntry = {
      ...steer2Base,
      message: { ...steer2Base.message, inputIntent: "steer" },
    };

    const rows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        fromNico,
        peerWorker,
        message("a-nico", "assistant", 3, "Deploy checked.", mixedRun),
        steer1,
        message("a-julio-1", "assistant", 5, "Metrics look good.", mixedRun),
        steer2,
        message("a-julio-2", "assistant", 7, "Zero alerts.", mixedRun),
      ],
      isWorking: false,
    });
    expect(
      rows.map((row) =>
        row.kind === "nuko-peer-chat"
          ? `peer:${row.marker.peer.key}:${row.marker.messageCount}`
          : row.id,
      ),
    ).toEqual([
      "peer:bot-nico:1",
      "turn-fold:run-peer-mixed",
      "peer:bot-nico:1",
      "julio-steer-1",
      "a-julio-1",
      "julio-steer-2",
      "a-julio-2",
    ]);
  });

  it("keeps the Bot's final reply in main chat when a worker message steers into an unanswered human run", () => {
    const humanRun = RunId.make("run-1441");
    const workerBase = message("worker-reply", "user", 2, "No. No reader signed in.", humanRun);
    if (workerBase.kind !== "message") throw new Error("expected message");
    const workerMsg: TimelineEntry = {
      ...workerBase,
      message: {
        ...workerBase.message,
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          environmentId: "env:buypower" as never,
          threadId: "mcp:launch:audit-lead" as never,
          title: "JWC facts audit",
        },
      },
    };
    const rows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("u-julio", "user", 1, "Figure it out - who is it", humanRun),
        workerMsg,
        message(
          "a-julio",
          "assistant",
          3,
          "It's Google Play reviewing the new Android build.",
          humanRun,
        ),
      ],
      isWorking: false,
    });
    expect(
      rows.map((row) =>
        row.kind === "nuko-peer-chat"
          ? `peer:${row.marker.peer.key}:${row.marker.messageCount}`
          : row.id,
      ),
    ).toEqual(["u-julio", "peer:env:buypower:mcp:launch:audit-lead:1", "a-julio"]);
  });

  it("keeps the reply to a folded user_input_request questionAnswer in main chat during a peer-started run", () => {
    const peerRun = RunId.make("run-peer-q");
    const fromNicoBase = message("from-nico", "user", 1, "Check Joel's email.", peerRun);
    if (fromNicoBase.kind !== "message") throw new Error("expected message");
    const fromNico: TimelineEntry = {
      ...fromNicoBase,
      message: {
        ...fromNicoBase.message,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: "bot-nico" as never,
      },
    };
    const answeredCard = work("q-card", 2, {
      runId: peerRun,
      projectedItem: {
        item: {
          type: "user_input_request",
          id: "q-card",
          status: "completed",
          runId: peerRun,
          requestId: "req-1",
          questionAnswer: { requestId: "req-1", answers: { send: "Yes" } },
        },
      } as never,
    });

    const timelineEntries: TimelineEntry[] = [
      message("setup", "user", 0),
      fromNico,
      answeredCard,
      message("a-after-answer", "assistant", 3, "Sent to Joel as confirmed.", peerRun),
    ];
    const rows = chatRows({ timelineEntries, isWorking: false });
    expect(
      rows.map((row) =>
        row.kind === "nuko-peer-chat"
          ? `peer:${row.marker.peer.key}:${row.marker.messageCount}`
          : row.id,
      ),
    ).toEqual(["peer:bot-nico:1", "a-after-answer"]);
    expect(
      deriveBotPeerConversations(timelineEntries, { activeRunId: null })[0]?.messages.map(
        (m) => m.id,
      ),
    ).toEqual(["from-nico"]);
  });

  it("windows long Bot timelines to the recent tail and expands for required restore/find rows", () => {
    const entries = Array.from({ length: 100 }, (_, i) =>
      message(`m-${i}`, i % 2 === 0 ? "user" : "assistant", i % 60, `Message ${i}`),
    );
    const allRows = deriveBotTimelineRows({ timelineEntries: entries, isWorking: false });
    const windowed = windowBotTimelineRows(allRows, { visibleCount: BOT_TIMELINE_WINDOW_SIZE });
    expect(windowed.rows).toHaveLength(BOT_TIMELINE_WINDOW_SIZE);
    expect(windowed.hiddenCount).toBe(allRows.length - BOT_TIMELINE_WINDOW_SIZE);
    expect(windowed.rows.at(-1)?.kind).toBe("bot-presence");

    // Restoring or jumping to an earlier row expands the window with lead context above it.
    const targetIndex = allRows.findIndex((row) => row.id === "m-10");
    expect(targetIndex).toBeGreaterThan(5);
    const expanded = windowBotTimelineRows(allRows, {
      visibleCount: BOT_TIMELINE_WINDOW_SIZE,
      requiredRowIds: new Set(["m-10"]),
    });
    expect(expanded.rows.some((row) => row.id === "m-10")).toBe(true);
    expect(expanded.rows[0]?.id).toBe(allRows[targetIndex - 5]?.id);
    expect(expanded.hiddenCount).toBe(targetIndex - 5);
  });

  it("collapses multi-Bot group messages (outbound, woken, and passive) into one group pill and exposes the full transcript", () => {
    const homeEnv = EnvironmentId.make("env-home");
    const remoteEnv = EnvironmentId.make("env-buypower");
    const nicoId = ThreadId.make("bot-nico");
    const jwcId = ThreadId.make("bot-jwc");
    const miamiId = ThreadId.make("bot-miami");
    const groupRun = RunId.make("run-life-chat");
    const members = [
      { threadId: nicoId, environmentId: homeEnv, name: "Nico" },
      { threadId: jwcId, environmentId: homeEnv, name: "JWC" },
      { threadId: miamiId, environmentId: remoteEnv, name: "Miami Web AI" },
    ];

    const fromJwcBase = message("g-in", "user", 2, "Should we move Sunday lunch to 1pm?", groupRun);
    if (fromJwcBase.kind !== "message") throw new Error("expected message");
    const fromJwc: TimelineEntry = {
      ...fromJwcBase,
      projectedItem: {
        item: {
          type: "user_message",
          nukoBotGroup: {
            groupId: "life-chat",
            groupName: "Life chat",
            sender: members[1]!,
            members,
            hop: 0,
            recentSpeakers: [nukoBotGroupMemberKey(jwcId, homeEnv)],
          },
        },
      } as never,
      message: {
        ...fromJwcBase.message,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: jwcId,
      },
    };
    const replyOut = work("g-out", 3, {
      runId: groupRun,
      projectedItem: {
        item: {
          type: "dynamic_tool",
          id: "g-out",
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
        },
      } as never,
    });
    const passiveMiami = work("g-passive", 5, {
      runId: null,
      projectedItem: {
        item: {
          type: "notification",
          id: "g-passive",
          status: "completed",
          runId: null,
          source: {
            kind: "nuko_bot_group",
            groupId: "life-chat",
            groupName: "Life chat",
            members,
            sender: {
              threadId: miamiId,
              environmentId: remoteEnv,
              name: "Miami Web AI",
              avatar: { shape: "rocket", color: "#1f7cf2" },
            },
          },
          summary: "1pm works for me too!",
          detail: "1pm works for me too!",
        },
      } as never,
    });

    const timelineEntries: TimelineEntry[] = [
      message("setup", "user", 0),
      message("julio-1", "user", 1, "Any plans for Sunday?", RunId.make("run-human")),
      fromJwc,
      replyOut,
      message("a-wrap", "assistant", 4, "Posted in Life chat.", groupRun),
      passiveMiami,
    ];
    const rows = chatRows({ timelineEntries, isWorking: false });
    expect(
      rows.map((row) =>
        row.kind === "nuko-peer-chat"
          ? `group:${row.marker.peer.key}:${row.marker.peer.name}:${row.marker.messageCount}`
          : row.id,
      ),
    ).toEqual(["julio-1", `group:${nukoBotGroupKey("life-chat")}:Life chat:3`]);

    const conversations = deriveBotPeerConversations(timelineEntries, {
      activeRunId: null,
      homeEnvironmentId: homeEnv,
    });
    expect(conversations).toHaveLength(1);
    expect(
      conversations[0]?.messages.map((m) => [m.direction, m.sender?.name ?? "self", m.text]),
    ).toEqual([
      ["from-peer", "JWC", "Should we move Sunday lunch to 1pm?"],
      ["to-peer", "self", "1pm works great for me."],
      ["from-peer", "Miami Web AI", "1pm works for me too!"],
    ]);
  });

  it("hides Nuko housekeeping messages and their replies by default, and surfaces them marked in developer view", () => {
    const rHuman = RunId.make("run-human");
    const rFlush = RunId.make("run-flush");
    const rCompact = RunId.make("run-compact");
    const rResume = RunId.make("run-resume");
    const rSys = RunId.make("run-sys");

    const sysMessage = (
      id: string,
      second: number,
      text: string,
      runId: RunId,
      extra: Record<string, unknown>,
    ): TimelineEntry => {
      const entry = message(id, "user", second, text, runId);
      if (entry.kind !== "message") throw new Error("expected message");
      return { ...entry, message: { ...entry.message, ...extra } };
    };

    const flushMemory = work("w-flush-mem", 3, {
      runId: rFlush,
      projectedItem: {
        item: {
          type: "dynamic_tool",
          id: "w-flush-mem",
          status: "completed",
          runId: rFlush,
          toolName: "mcp__t3-code__t3_bot_remember",
          output: { nukoChat: { kind: "memory", memory: "own", text: "Saved fact" } },
        },
      } as never,
    });
    const rWake = RunId.make("run-wake");
    const wakeNotice = work("w-wake", 8, {
      runId: rWake,
      projectedItem: {
        item: {
          type: "notification",
          id: "w-wake",
          status: "completed",
          runId: rWake,
          source: { kind: "delegated_task", taskIds: ["node-1"] },
          summary: "Delegated task finished",
        },
      } as never,
    });
    const wakeMemory = work("w-wake-mem", 8, {
      runId: rWake,
      projectedItem: {
        item: {
          type: "dynamic_tool",
          id: "w-wake-mem",
          status: "completed",
          runId: rWake,
          toolName: "mcp__t3-code__t3_bot_remember",
          output: { nukoChat: { kind: "memory", memory: "own", text: "Saved wake fact" } },
        },
      } as never,
    });
    const sent: TimelineEntry = {
      id: "sent-1",
      kind: "sent-message",
      createdAt: at(10),
      runId: rWake,
      text: "Release is ready.",
    };
    const err = work("w-err", 11, { runId: rSys, tone: "error", label: "Provider failed" });

    const timelineEntries: TimelineEntry[] = [
      sysMessage("pre-compact-flush:bot-1:run-0", 1, "[Pre-compaction memory flush]", rFlush, {
        createdBy: "agent",
        creationSource: "server",
      }),
      flushMemory,
      message("a-flushed", "assistant", 4, "FLUSHED", rFlush),
      sysMessage("idle-compact:bot-1:run-flush", 5, "/compact", rCompact, {
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "beforeCacheExpires",
      }),
      message("a-compact", "assistant", 6, "Compacted.", rCompact),
      sysMessage("limit-resume:bot-1:1", 7, "Continue where you left off.", rResume, {
        createdBy: "agent",
        creationSource: "server",
      }),
      wakeNotice,
      wakeMemory,
      sysMessage("sys-1", 9, "Internal system check", rSys, {
        createdBy: "system",
        creationSource: "server",
      }),
      sent,
      err,
      message("u-human", "user", 12, "What is the status?", rHuman),
      message("a-human", "assistant", 13, "Everything is green.", rHuman),
    ];

    // Default view hides all housekeeping, FLUSHED (even when flush opens the window), and flush/wake memory noise,
    // while preserving send_to_user, errors, and real human turns.
    const defaultRows = chatRows({ timelineEntries, isWorking: false });
    expect(defaultRows.map((row) => row.id)).toEqual(["sent-1", "w-err", "u-human", "a-human"]);

    // Developer view surfaces every hidden system prompt, background reply, memory line, and notification marked.
    const devRows = deriveBotTimelineRows(
      { timelineEntries, isWorking: false },
      null,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      true,
    ).filter((row) => row.kind !== "bot-presence");
    expect(devRows.map((row) => [row.id, row.nukoSystemActivity ?? null])).toEqual([
      ["pre-compact-flush:bot-1:run-0", "pre-compact-flush"],
      ["w-flush-mem", "background-activity"],
      ["a-flushed", "system-reply"],
      ["idle-compact:bot-1:run-flush", "idle-compact"],
      ["a-compact", "system-reply"],
      ["limit-resume:bot-1:1", "limit-resume"],
      ["w-wake", "system-notification"],
      ["w-wake-mem", "background-activity"],
      ["sys-1", "system-message"],
      ["sent-1", null],
      ["w-err", null],
      ["u-human", null],
      ["a-human", null],
    ]);

    // A split background run whose starter was paged out still hides quiet memory saves in default view
    // and marks them in developer view; meanwhile a live streaming reply to a human turn is never
    // labeled as background activity in developer view.
    const rOrphan = RunId.make("run-orphan-flush");
    const rLiveHuman = RunId.make("run-live-human");
    const orphanMem = work("w-orphan-mem", 1, {
      runId: rOrphan,
      projectedItem: {
        item: {
          type: "dynamic_tool",
          id: "w-orphan-mem",
          status: "completed",
          runId: rOrphan,
          toolName: "mcp__t3-code__t3_bot_remember",
          output: { nukoChat: { kind: "memory", memory: "own", text: "Orphan flush fact" } },
        },
      } as never,
    });
    const liveEntries: TimelineEntry[] = [
      orphanMem,
      sysMessage("u-live", 2, "How is it going?", rLiveHuman, {
        createdBy: "user",
        creationSource: "web",
      }),
      message("a-live-streaming", "assistant", 3, "Working on it...", rLiveHuman),
    ];
    expect(
      chatRows({ timelineEntries: liveEntries, isWorking: true, runningRunId: rLiveHuman }).map(
        (r) => r.id,
      ),
    ).toEqual(["u-live"]);
    const liveDevRows = deriveBotTimelineRows(
      { timelineEntries: liveEntries, isWorking: true, runningRunId: rLiveHuman },
      null,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      true,
    ).filter((row) => row.kind !== "bot-presence");
    expect(liveDevRows.map((row) => [row.id, row.nukoSystemActivity ?? null])).toEqual([
      ["w-orphan-mem", "background-activity"],
      ["u-live", null],
    ]);
  });

  it("shows the final reply of a subagent wake continuing a human turn while hiding private routine subagent wakes", () => {
    const rHuman = RunId.make("run-human-review");
    const rHumanWake = RunId.make("run-human-subagent-wake");
    const rRoutineWake = RunId.make("run-routine-subagent-wake");

    const humanSubagentNotice = work("w-subagent-done-human", 2, {
      runId: rHumanWake,
      itemType: "notification",
      projectedItem: {
        item: {
          type: "notification",
          id: "turn-item:message:message:thread:bot:ordinal:1:abc",
          runId: rHumanWake,
          source: { kind: "subagent" },
          outcome: "completed",
          summary: 'Subagent "Email sweep" finished',
        },
      } as never,
    });
    const routineSubagentNotice = work("w-subagent-done-routine", 5, {
      runId: rRoutineWake,
      itemType: "notification",
      projectedItem: {
        item: {
          type: "notification",
          id: "turn-item:message:message:thread:bot:ordinal:1:def",
          runId: rRoutineWake,
          source: { kind: "subagent" },
          outcome: "completed",
          summary: 'Subagent "Sentry reader" finished',
        },
      } as never,
    });

    const uReview = message(
      "u-review",
      "user",
      0,
      "Review emails and give me a handout.",
      rHuman,
    ) as Extract<TimelineEntry, { kind: "message" }>;
    const timelineEntries: TimelineEntry[] = [
      { ...uReview, message: { ...uReview.message, creationSource: "web" } },
      message("a-still-working", "assistant", 1, "Still working: three readers running.", rHuman),
      humanSubagentNotice,
      message("a-intermediate", "assistant", 3, "Published the handout, saving notes.", rHumanWake),
      work("w-save-note", 4, { runId: rHumanWake }),
      message("a-handout-final", "assistant", 5, "Here is the handout link.", rHumanWake),
      routineSubagentNotice,
      message("a-routine-private", "assistant", 6, "Private routine summary.", rRoutineWake),
    ];

    const knownChatRunIds = new Set<string>([rHuman, rHumanWake]);
    const defaultRows = deriveBotTimelineRows(
      { timelineEntries, isWorking: false },
      null,
      knownChatRunIds,
    ).filter((row) => row.kind !== "bot-presence");
    expect(defaultRows.map((row) => row.id)).toEqual([
      "u-review",
      "a-still-working",
      "a-handout-final",
    ]);

    const devRows = deriveBotTimelineRows(
      { timelineEntries, isWorking: false },
      null,
      knownChatRunIds,
      undefined,
      undefined,
      false,
      undefined,
      true,
    ).filter((row) => row.kind !== "bot-presence");
    expect(devRows.map((row) => [row.id, row.nukoSystemActivity ?? null])).toEqual([
      ["u-review", null],
      ["a-still-working", null],
      ["w-subagent-done-human", "system-notification"],
      ["a-handout-final", null],
      ["w-subagent-done-routine", "system-notification"],
      ["a-routine-private", "system-reply"],
    ]);
  });
});

describe("Bot turn folds", () => {
  const toolEvent = (id: string, second: number, output: object, run = runId): TimelineEntry => ({
    id,
    kind: "event",
    createdAt: at(second),
    projectedItem: {
      item: {
        type: "dynamic_tool",
        status: "completed",
        runId: run,
        toolName: "t3_bot_ask",
        output: { nukoChat: output },
      },
    } as never,
  });
  const worker = (
    id: string,
    second: number,
    title: string | null,
    run = runId,
  ): TimelineEntry => ({
    id,
    kind: "event",
    createdAt: at(second),
    projectedItem: {
      item: { type: "thread_created", runId: run, targetThreadId: `thread-${id}`, title },
    } as never,
  });
  const question = (id: string, second: number) =>
    toolEvent(id, second, {
      kind: "question",
      questionId: `question-${id}`,
      question: "Strict schemas or UI flexibility?",
      options: [{ label: "Strict schemas" }, { label: "UI flexibility" }],
    });
  const remembered = (id: string, second: number) =>
    toolEvent(id, second, { kind: "memory", memory: "own", text: "Prefers strict schemas" });
  const settledTurn = (extra: TimelineEntry[]): TimelineEntry[] => [
    message("setup", "user", 0),
    message("ask", "user", 0),
    worker("worker-a", 5, "Fix CI"),
    ...extra,
    message("reply", "assistant", 50),
  ];

  it.each([
    [[] as number[], "Worked"],
    [[0], "Worked, 1 worker"],
    [[0, 1, 2], "Worked, 3 workers"],
  ])("labels %j workers and no duration as %s", (workers, label) => {
    expect(
      nukoBotTurnFoldLabel({
        durationMs: null,
        workers: workers.map((index) => ({
          id: `w-${index}`,
          threadId: ThreadId.make(`t-${index}`),
          title: null,
        })),
      }),
    ).toBe(label);
  });

  it.each([
    [12_000, 0, "Worked 12 sec"],
    [6 * 60_000, 1, "Worked 6 min, 1 worker"],
    [6 * 60_000 + 20_000, 3, "Worked 6 min, 3 workers"],
    [65 * 60_000, 2, "Worked 1 h 5 min, 2 workers"],
    [120 * 60_000, 0, "Worked 2 h"],
  ])("labels %d ms with %d workers as %s", (durationMs, count, label) => {
    const workers = Array.from({ length: count }, (_, index) => ({
      id: `w-${index}`,
      threadId: ThreadId.make(`t-${index}`),
      title: null,
    }));
    expect(nukoBotTurnFoldLabel({ durationMs, workers })).toBe(label);
  });

  it("folds a settled turn's worker and tool lines into one line with the turn's time and workers", () => {
    const rows = chatRows({
      timelineEntries: settledTurn([worker("worker-b", 10, "Run tests"), remembered("saved", 12)]),
      isWorking: false,
    });
    expect(rows.map((row) => row.id)).toEqual(["ask", "turn-fold:turn-1", "reply"]);
    const fold = rows[1];
    expect(fold).toMatchObject({
      kind: "nuko-bot-turn-fold",
      runId: "turn-1",
      durationMs: 50_000,
      expanded: false,
      workers: [
        { id: "worker-a", threadId: "thread-worker-a", title: "Fix CI" },
        { id: "worker-b", threadId: "thread-worker-b", title: "Run tests" },
      ],
    });
    if (fold?.kind !== "nuko-bot-turn-fold") throw new Error("expected a fold");
    expect(nukoBotTurnFoldLabel(fold)).toBe("Worked 50 sec, 2 workers");
  });

  it("uses the run's own start and end when it is the latest run", () => {
    const rows = chatRows({
      timelineEntries: settledTurn([]),
      latestRun: {
        runId,
        status: "completed",
        startedAt: at(0),
        completedAt: "2026-01-01T00:06:00Z",
      },
      isWorking: false,
    });
    expect(rows[1]).toMatchObject({ kind: "nuko-bot-turn-fold", durationMs: 6 * 60_000 });
  });

  it("opens to its tool lines and lists its workers itself", () => {
    const rows = chatRows({
      timelineEntries: settledTurn([remembered("saved", 12)]),
      isWorking: false,
      expandedRunIds: new Set([runId]),
    });
    expect(rows.map((row) => row.id)).toEqual(["ask", "turn-fold:turn-1", "saved", "reply"]);
    expect(rows[1]).toMatchObject({ expanded: true, workers: [{ id: "worker-a" }] });
  });

  it("never folds cards, errors, answers, or replies", () => {
    const rows = chatRows({
      timelineEntries: settledTurn([
        question("asked-you", 10),
        work("failed", 11, { itemType: "error", toolLifecycleStatus: "failed", tone: "error" }),
        work("answer", 12, { questionAnswer: { requestId: "r-1" } as never }),
        message("progress", "assistant", 13),
      ]),
      isWorking: false,
    });
    expect(rows.map((row) => row.id)).toEqual([
      "ask",
      "turn-fold:turn-1",
      "asked-you",
      "failed",
      "answer",
      "reply",
    ]);
  });

  it("draws no fold for a turn with only cards", () => {
    const rows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        question("asked-you", 2),
        message("reply", "assistant", 3),
      ],
      isWorking: false,
    });
    expect(rows.some((row) => row.kind === "nuko-bot-turn-fold")).toBe(false);
  });

  it("leaves the running turn's lines to the presence line and unfolded", () => {
    const rows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        worker("worker-a", 5, "Fix CI"),
      ],
      ...running,
    });
    expect(rows.map((row) => row.id)).toEqual(["ask", "worker-a"]);
  });

  it("groups the Bot's replies in a row, as one sender's bubbles", () => {
    const rows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        { id: "sent-1", kind: "sent-message", createdAt: at(2), runId, text: "First." },
        { id: "sent-2", kind: "sent-message", createdAt: at(3), runId, text: "Second." },
        message("reply", "assistant", 4),
      ],
      isWorking: false,
    });
    expect(
      rows.map((row) => [row.id, row.kind === "message" ? (row.groupedWithNext ?? false) : null]),
    ).toEqual([
      ["ask", false],
      ["sent-1", true],
      ["sent-2", true],
      ["reply", false],
    ]);
  });

  it("folds the tools a settled turn ran itself, and lists them when the fold opens", () => {
    const background = RunId.make("background");
    const entries = (expanded: boolean) =>
      chatRows({
        timelineEntries: [
          message("setup", "user", 0),
          message("ask", "user", 0),
          work("tests", 3, { label: "Ran command", command: "vp test" }),
          work("quiet", 4, { label: "Ran command", command: "ls", runId: background }),
          message("reply", "assistant", 9),
        ],
        isWorking: false,
        ...(expanded ? { expandedRunIds: new Set([runId]) } : {}),
      });
    const closed = entries(false);
    expect(closed.map((row) => row.id)).toEqual(["ask", "turn-fold:turn-1", "reply"]);
    expect(closed[1]).toMatchObject({
      kind: "nuko-bot-turn-fold",
      workers: [],
      steps: [{ id: "tests", label: "Ran command", detail: "vp test", state: "done" }],
    });
    // A background turn's tools never reach the chat, folded or not.
    expect(closed.some((row) => row.id === "turn-fold:background")).toBe(false);
    expect(entries(true)[1]).toMatchObject({ expanded: true, steps: [{ id: "tests" }] });
  });

  it("leaves out the duration of a turn whose start is above the loaded history", () => {
    const rows = chatRows(
      {
        timelineEntries: [worker("worker-a", 5, "Fix CI"), message("reply", "assistant", 50)],
        isWorking: false,
      },
      null,
      new Set([runId]),
    );
    const fold = rows.find((row) => row.kind === "nuko-bot-turn-fold");
    expect(fold).toMatchObject({ durationMs: null, workers: [{ id: "worker-a" }] });
    if (fold?.kind !== "nuko-bot-turn-fold") throw new Error("expected a fold");
    expect(nukoBotTurnFoldLabel(fold)).toBe("Worked, 1 worker");
  });

  it("leaves a line for an answered approval, and the card while it waits", () => {
    const approval = (id: string, requestId: string) =>
      work(id, 6, {
        itemType: "approval_request",
        projectedItem: {
          item: {
            type: "approval_request",
            runId,
            requestId,
            requestKind: "command",
            prompt: "\nrm -rf build\nnext",
          },
        } as never,
      });
    const rows = chatRows({
      timelineEntries: settledTurn([approval("asked", "req-1"), approval("waits", "req-2")]),
      isWorking: false,
      pendingApprovalRequestIds: new Set(["req-2"]) as never,
    });
    expect(rows.find((row) => row.id === "asked")).toEqual({
      kind: "nuko-bot-approval-receipt",
      id: "asked",
      createdAt: at(6),
      requestId: "req-1",
      detail: "rm -rf build",
    });
    expect(rows.find((row) => row.id === "waits")).toMatchObject({ kind: "work" });

    const outcomes = nukoBotApprovalOutcomes({
      runtimeRequests: [
        { id: "req-1", status: "resolved", decision: "accept" },
        { id: "req-2", status: "pending" },
        { id: "req-3", status: "expired" },
      ] as never,
    });
    expect([...outcomes]).toEqual([
      ["req-1", { status: "resolved", decision: "accept" }],
      ["req-3", { status: "expired" }],
    ]);
  });

  it.each([
    ["accept", "You approved", true],
    ["acceptForSession", "You allowed it for this session", true],
    ["acceptAlways", "You allowed it from now on", true],
    ["decline", "You declined", true],
    ["cancel", "You cancelled it", true],
    [undefined, "Closed without an answer", false],
  ] as const)("says an approval answered with %s ended as %s", (decision, text, decided) => {
    expect(
      nukoApprovalOutcomeText(
        decision === undefined ? { status: "expired" } : { status: "resolved", decision },
      ),
    ).toEqual({ text, decided });
  });

  it("says an approval taken with Always allow next time is allowed from now on", () => {
    const accepted = { status: "resolved", decision: "accept" } as const;
    expect(nukoApprovalOutcomeText(accepted, undefined, true)).toEqual({
      text: "You allowed it from now on",
      decided: true,
    });
    expect(nukoApprovalOutcomeText(accepted).text).toBe("You approved");
    // A rule never turns a decline into an allow.
    expect(
      nukoApprovalOutcomeText({ status: "resolved", decision: "decline" }, undefined, true).text,
    ).toBe("You declined");
  });

  it("folds no tool steps for a turn a wake started, which shows only its reply", () => {
    const wake = RunId.make("run-wake");
    const rows = chatRows(
      {
        timelineEntries: [
          message("setup", "user", 0),
          message("ask", "user", 0),
          work("tests", 1, { label: "Ran command", command: "vp test" }),
          message("reply", "assistant", 2),
          work("woke", 3, { runId: wake, itemType: "notification", tone: "info" }),
          work("save-note", 4, { runId: wake, label: "Ran command", command: "ls" }),
          message("wake-reply", "assistant", 5, "Here is the handout link.", wake),
        ],
        isWorking: false,
      },
      null,
      new Set([runId, wake]),
    );
    expect(rows.map((row) => row.id)).toEqual(["ask", "turn-fold:turn-1", "reply", "wake-reply"]);
  });

  it("still folds a user-started turn's tool steps when a notification arrives during it", () => {
    const rows = chatRows({
      timelineEntries: [
        message("setup", "user", 0),
        message("ask", "user", 0),
        work("tests", 1, { label: "Ran command", command: "vp test" }),
        // A stop-hook continuation or a delegated completion steered into the running turn.
        work("steered-in", 2, { itemType: "notification", tone: "info" }),
        work("lint", 3, { label: "Ran command", command: "vp lint" }),
        message("reply", "assistant", 4),
      ],
      isWorking: false,
    });
    expect(rows.map((row) => row.id)).toEqual(["ask", "turn-fold:turn-1", "reply"]);
    expect(rows[1]).toMatchObject({ steps: [{ id: "tests" }, { id: "lint" }] });
  });
});
