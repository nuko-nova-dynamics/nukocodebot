import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { deriveBotTimelineRows } from "~/components/bot/botTimelineRows.logic";
import type { TimelineEntry } from "~/session-logic";
import { nukoBotTurnFoldLabel } from "./botTurnFold.logic";

// The fold belongs to the Conversations layout, so these
// call deriveBotTimelineRows with foldTurns on; Classic leaves it off.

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

const deriveRows = (
  foldTurns: boolean,
  ...args: Parameters<typeof deriveBotTimelineRows>
): ReturnType<typeof deriveBotTimelineRows> => {
  const [input, greeting, known, folded, threadId, suppress, home, developerView] = args;
  return deriveBotTimelineRows(
    input,
    greeting ?? null,
    known,
    folded,
    threadId,
    suppress,
    home,
    developerView,
    foldTurns,
  );
};

/** The chat's rows with the Conversations fold on, without the trailing presence row. */
const chatRows = (...args: Parameters<typeof deriveBotTimelineRows>) => {
  const rows = deriveRows(true, ...args);
  expect(rows.at(-1)?.kind).toBe("bot-presence");
  return rows.slice(0, -1);
};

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

  it("folds nothing in the Classic layout", () => {
    const rows = deriveRows(false, { timelineEntries: settledTurn([]), isWorking: false });
    expect(rows.some((row) => row.kind === "nuko-bot-turn-fold")).toBe(false);
    expect(rows.some((row) => row.id === "worker-a")).toBe(true);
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

  it("#27 leaves out the duration when only a steer of the turn is loaded", () => {
    const steer = message("steer", "user", 30);
    if (steer.kind !== "message") throw new Error("expected a message");
    const rows = chatRows(
      {
        timelineEntries: [
          worker("worker-a", 5, "Fix CI"),
          { ...steer, message: { ...steer.message, inputIntent: "steer" } },
          work("worker-done", 40, { itemType: "notification", tone: "info" }),
          message("reply", "assistant", 50),
        ],
        isWorking: false,
      },
      null,
      new Set([runId]),
    );
    expect(rows.find((row) => row.kind === "nuko-bot-turn-fold")).toMatchObject({
      durationMs: null,
      workers: [{ id: "worker-a" }],
    });
  });

  it("#27 keeps the fold of a turn whose only loaded result is a page", () => {
    const rows = chatRows(
      {
        timelineEntries: [
          work("tests", 3, { label: "Ran command", command: "vp test" }),
          {
            id: "page",
            kind: "html-render",
            createdAt: at(4),
            runId,
            htmlRender: { artifactId: "page-1", title: "Seating plan" } as never,
          },
        ],
        isWorking: false,
      },
      null,
      new Set([runId]),
    );
    expect(rows.map((row) => row.id)).toEqual(["turn-fold:turn-1", "page"]);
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
