import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Routine, RoutineListResult, RoutineRun } from "@t3tools/contracts/nuko/routines";
import { describe, expect, it } from "vite-plus/test";

import {
  routineApprovalCardState,
  routineAwayPauseWelcomeBack,
  routinePanelRuns,
  routinePauseWhenAwayDefault,
  routineRunStatus,
} from "./routines.ts";

const run = (fields: Partial<RoutineRun>): RoutineRun => ({
  startedAt: "2026-11-29T06:00:00.000Z",
  settledAt: null,
  state: "settled",
  resultKind: null,
  text: "",
  threadId: null,
  ...fields,
});

describe("routineRunStatus", () => {
  it.each([
    [
      "skipped",
      { state: "skipped" as const, text: "Previous catch-up still running." },
      undefined,
      { status: "skipped", attention: false, summary: "Previous catch-up still running." },
    ],
    [
      "quiet run on a mailbox that could not be seen",
      { resultKind: "blind" as const, text: "Couldn't see alex@work.example since Dec 5." },
      undefined,
      {
        status: "blind",
        attention: false,
        summary: "Couldn't see alex@work.example since Dec 5.",
      },
    ],
    [
      "unhandled non-marker attention",
      { resultKind: "attention" as const, text: "Nothing changed.", handled: false },
      undefined,
      { status: "reported", attention: false },
    ],
    [
      "heartbeat markdown",
      { resultKind: "attention" as const, text: "## Heartbeat\n- PR #131 checks running." },
      undefined,
      { status: "reported", attention: false, summary: "PR #131 checks running." },
    ],
    [
      "NEEDS ALEX NOW, from a server that knows the owner",
      {
        resultKind: "attention" as const,
        text: "NEEDS ALEX NOW\nWaiting on signing key.",
        handled: false,
        needsOwnerNow: true,
      },
      undefined,
      {
        status: "needsYou",
        needsYou: "result",
        handled: false,
        superseded: false,
        attention: true,
        summary: "Waiting on signing key.",
      },
    ],
    [
      "a heartbeat the server found news for, with no marker",
      {
        resultKind: "attention" as const,
        text: "The backup ran.",
        handled: false,
        needsOwnerNow: true,
      },
      undefined,
      { status: "needsYou", needsYou: "result", summary: "The backup ran." },
    ],
    [
      "another owner's NEEDS ALEX NOW, as the server decided",
      {
        resultKind: "attention" as const,
        text: "NEEDS ALEX NOW\nWaiting on signing key.",
        handled: false,
        needsOwnerNow: true,
      },
      undefined,
      { status: "needsYou", needsYou: "result", summary: "Waiting on signing key." },
    ],
    [
      "NEEDS REVIEW NOW, not a marker",
      { resultKind: "attention" as const, text: "NEEDS REVIEW NOW\nPR #5 waits.", handled: false },
      undefined,
      { status: "reported", attention: false, summary: "NEEDS REVIEW NOW" },
    ],
    [
      "NEEDS REVIEW NOW the server read as not urgent",
      {
        resultKind: "attention" as const,
        text: "NEEDS REVIEW NOW\nPR #5 waits.",
        handled: false,
        needsOwnerNow: false,
      },
      undefined,
      { status: "reported", attention: false },
    ],
    [
      "NEEDS OWNER NOW, for an owner with no plain name",
      { resultKind: "attention" as const, text: "NEEDS OWNER NOW\nKey needed.", handled: false },
      undefined,
      { status: "needsYou", needsYou: "result", summary: "Key needed." },
    ],
    [
      "handled NEEDS ALEX NOW",
      {
        resultKind: "attention" as const,
        text: "NEEDS ALEX NOW\nWaiting on signing key.",
        handled: true,
        needsOwnerNow: true,
      },
      undefined,
      { status: "reported", attention: false },
    ],
    [
      "failed",
      { resultKind: "failed" as const, text: "The run's turn failed." },
      undefined,
      { status: "failed", attention: true, summary: "The run's turn failed." },
    ],
    [
      "handled failed",
      { resultKind: "failed" as const, text: "The run's turn failed.", handled: true },
      undefined,
      { status: "failed", attention: false, handled: true },
    ],
    ["running", { state: "running" as const }, undefined, { status: "running" }],
    [
      "running waiting on answer",
      { state: "running" as const },
      { waitingOnAnswer: true },
      { status: "needsYou", needsYou: "question", attention: true },
    ],
  ] as const)("%s", (_name, fields, options, expected) => {
    expect(routineRunStatus(run(fields), options)).toMatchObject(expected);
  });
});

describe("routinePanelRuns", () => {
  it("leads with a run waiting on an answer and clears failures after a later successful run, keeping a needs-now result", () => {
    const worker = ThreadId.make("thread-worker");
    const skipped = run({ state: "skipped", text: "The last run was still working." });
    const waiting = run({ state: "running", threadId: worker });
    expect(routinePanelRuns([skipped, waiting], worker)).toMatchObject({
      lead: { run: waiting, view: { needsYou: "question" } },
      older: [{ run: skipped }],
    });
    expect(routinePanelRuns([skipped, waiting], null)).toMatchObject({
      lead: { run: skipped, view: { status: "skipped" } },
      older: [{ run: waiting, view: { status: "running" } }],
    });

    const at = (h: number) => `2026-12-01T0${h}:00:00.000Z`;
    const views = (runs: ReadonlyArray<RoutineRun>) => {
      const { lead, older } = routinePanelRuns(runs, null);
      return [lead, ...older].map((e) => e?.view);
    };
    const failed = run({ startedAt: at(4), resultKind: "failed", text: "Verify failed." });
    const alarm = run({
      startedAt: at(5),
      resultKind: "attention",
      text: "NEEDS ALEX NOW\nKey needed.",
      needsOwnerNow: true,
    });
    const quiet = run({ startedAt: at(6), resultKind: "nothing" });
    expect(views([quiet, alarm, failed])).toMatchObject([
      { status: "nothing" },
      { status: "needsYou", attention: true },
      { status: "failed", attention: false, superseded: true },
    ]);
    expect(
      views([run({ startedAt: at(6), resultKind: "attention", text: "Brief sent." }), failed])[1],
    ).toMatchObject({
      attention: false,
      superseded: true,
    });
    expect(
      views([run({ startedAt: at(6), state: "skipped", text: "Paused." }), failed])[1],
    ).toMatchObject({
      attention: true,
      superseded: false,
    });
  });
});

describe("routineApprovalCardState", () => {
  const asked = "2026-12-01T10:00:00.000Z";
  const routine = (fields: Partial<Routine>): Routine =>
    ({ pendingChange: null, approval: null, ...fields }) as Routine;
  const pending = (requestId: string) =>
    ({ title: "Mail", requestedAt: asked, requestId }) as NonNullable<Routine["pendingChange"]>;
  const card = { requestId: "request-1", requestedAt: asked };

  it("offers Allow/Not now only while its own requestId waits", () => {
    expect(
      routineApprovalCardState(routine({ pendingChange: pending("request-1") }), card).kind,
    ).toBe("open");
    expect(
      routineApprovalCardState(routine({ pendingChange: pending("request-2") }), card).kind,
    ).toBe("replaced");
    expect(
      routineApprovalCardState(
        routine({ approval: { by: "card", at: "2026-12-01T10:05:00.000Z", messageId: null } }),
        card,
      ).kind,
    ).toBe("allowed");
    expect(routineApprovalCardState(routine({}), card).kind).toBe("notNow");
    expect(routineApprovalCardState(undefined, card).kind).toBe("gone");
  });
});

describe("routinePauseWhenAwayDefault", () => {
  const routine = (fields: Partial<Routine>, scheduleType: "interval" | "webhook"): Routine =>
    ({
      task: { schedule: { type: scheduleType } },
      pendingChange: null,
      approval: null,
      ...fields,
    }) as unknown as Routine;

  it("starts on for recurring clock routines and off for heartbeats, webhooks and one-time runs", () => {
    expect(routinePauseWhenAwayDefault(null, "hours")).toBe(true);
    expect(routinePauseWhenAwayDefault(null, "daily")).toBe(true);
    expect(routinePauseWhenAwayDefault(null, "once")).toBe(false);
    expect(routinePauseWhenAwayDefault(null, "webhook")).toBe(false);
    expect(routinePauseWhenAwayDefault(routine({ kind: "heartbeat" }, "interval"), "hours")).toBe(
      false,
    );
  });

  it("keeps the saved choice only while the kind keeps the saved schedule type", () => {
    const saved = routine({ pauseWhenAway: false }, "interval");
    expect(routinePauseWhenAwayDefault(saved, "minutes")).toBe(false);
    expect(routinePauseWhenAwayDefault(saved, "daily")).toBe(true);
    expect(
      routinePauseWhenAwayDefault(routine({ pauseWhenAway: true }, "webhook"), "webhook"),
    ).toBe(true);
  });
});

describe("routineAwayPauseWelcomeBack", () => {
  const list = (awayPause: RoutineListResult["awayPause"]) =>
    ({ routines: [], runThreadIds: [], awayPause }) as unknown as RoutineListResult;

  it("asks only while the user returned and routines are still paused", () => {
    const pending = {
      pausedCount: 2,
      pausedAt: "2026-12-09T10:00:00.000Z",
      welcomeBackPending: true,
    };
    expect(routineAwayPauseWelcomeBack(list(pending))).toEqual(pending);
    expect(routineAwayPauseWelcomeBack(list({ ...pending, welcomeBackPending: false }))).toBeNull();
    expect(routineAwayPauseWelcomeBack(list({ ...pending, pausedCount: 0 }))).toBeNull();
    expect(routineAwayPauseWelcomeBack(list(undefined))).toBeNull();
    expect(routineAwayPauseWelcomeBack(null)).toBeNull();
  });
});
