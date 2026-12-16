import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  RunId,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { expect, it } from "@effect/vitest";
import { BotService, type BotWake } from "../bots/BotService.ts";
import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import { completeFixtureMilestone } from "../bots/BotService.testkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { deliverLaunchNotice } from "./autoSettle/launchClaims.ts";
import type { BoxLaunchRequest, BoxLaunched } from "./boxes/controller.ts";
import * as BoxRequests from "./boxes/requests.ts";
import { type BoxRuntime, setBoxRuntime } from "./boxes/runtime.ts";
import { nukoBoxLaunch } from "./boxes/service.ts";
import { boxStore } from "./boxes/store.ts";
import { switchStore } from "./boxes/switches.ts";
import { nextReadRetry } from "./linkedWorkerRetry.ts";
import {
  LINKED_WORKER_WATCH_INTERVAL,
  followLinkedWorker,
  linkedReadEnded,
  makeLinkedRepairState,
  makeLinkedWatchCursors,
  nukoLinkedWorkerOwner,
} from "./linkedWorkerWatches.ts";
import { managedBoxes } from "./boxes/registry.ts";
import { OPEN_WORK_THRESHOLDS } from "./openWork/thresholds.ts";
import {
  buildWorkerToolOutcome,
  makeWorkerStallTracker,
  WORKER_STALL_THRESHOLD_MS,
} from "./workerStallWatch.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "./owner.ts";
import {
  botThreadId,
  target,
  scope,
  snapshot,
  followed,
  run,
  worker,
  following,
  endedItem,
  repairing,
} from "./linkedWorkerWatches.testkit.ts";

// These tests assert the text Alex's installs get.
beforeEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

it.effect.each(["completed", "failed", "interrupted"])(
  "reports a %s run after an outage or a fresh follower start",
  (status: string) =>
    Effect.gen(function* () {
      const wakes: BotWake[] = [];
      const bots = {
        wakeLinkedWorker: (wake: BotWake) =>
          Effect.sync(() => {
            wakes.push(wake);
          }),
      };
      const follow = (
        reply: Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>,
      ) =>
        Effect.exit(
          followLinkedWorker({ readThread: () => reply }, bots, scope, botThreadId, target),
        );
      yield* follow(Effect.succeed(snapshot("running")));
      const unavailable = new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Link unavailable",
      });
      expect((yield* follow(Effect.fail(unavailable)))._tag).toBe("Failure");
      expect(wakes).toHaveLength(0);
      yield* follow(Effect.succeed(snapshot(status)));
      yield* follow(Effect.succeed(snapshot(status)));
      expect(wakes).toHaveLength(2);
      expect(wakes[0]?.key).toBe(wakes[1]?.key);
      expect(wakes[0]?.text).toContain(`turn ${status}`);
      expect(wakes[0]?.text).toContain('environmentId "remote"');
      expect(wakes[0]?.ends).toEqual(status === "interrupted" ? [] : [target]);
    }),
);

it.effect("wakes for open requests and skips requests already answered", () =>
  Effect.gen(function* () {
    const wakes: BotWake[] = [];
    const bots = {
      wakeLinkedWorker: (wake: BotWake) =>
        Effect.sync(() => {
          wakes.push(wake);
        }),
    };
    const items = [
      { itemId: "approval", type: "approval_request", visibility: "local", status: "pending" },
      { itemId: "question", type: "user_input_request", visibility: "local", status: "waiting" },
    ];
    const follow = (reply: OrchestratorMcpThreadReadResult) =>
      followLinkedWorker(
        { readThread: () => Effect.succeed(reply) },
        bots,
        scope,
        botThreadId,
        target,
      );
    yield* follow(snapshot("waiting", items, 2));
    expect(wakes.map((wake) => wake.notification.summary)).toEqual([
      "Linked worker requested an approval",
      "Linked worker requested an answer",
    ]);
    yield* follow(
      snapshot(
        "completed",
        items.map((item) => ({ ...item, status: "completed" })),
      ),
    );
    expect(wakes.slice(2).map((wake) => wake.notification.summary)).toEqual([
      "Linked worker's turn completed",
    ]);
    expect(new Set(wakes.map((wake) => wake.key)).size).toBe(3);
    // A request skips the batch window.
    expect(wakes.slice(0, 2).map((wake) => wake.urgent)).toEqual([true, true]);
  }),
);

// Dec 7 2026: Nico watched the Acme Bot's worker and asked Alex the same question again.
it.effect(
  "a worker's question goes to the Bot that launched it; a watcher only hears it has it",
  () =>
    Effect.gen(function* () {
      const acme = ThreadId.make("bot-acme");
      const addedAt = "2026-12-07T00:00:00.000Z";
      const watches = new Map([
        [acme, [{ ...target, reason: "launched" as const, addedAt }]],
        [botThreadId, [{ ...target, reason: "manual" as const, addedAt }]],
      ]);
      expect(nukoLinkedWorkerOwner(watches, botThreadId, watches.get(botThreadId)![0]!)).toBe(acme);
      expect(nukoLinkedWorkerOwner(watches, acme, watches.get(acme)![0]!)).toBeUndefined();
      // Two Bots that only watch it both hear the question: neither launched it.
      const manualOnly = new Map([
        [acme, [{ ...target, reason: "manual" as const, addedAt }]],
        [botThreadId, [{ ...target, reason: "manual" as const, addedAt }]],
      ]);
      expect(nukoLinkedWorkerOwner(manualOnly, botThreadId, manualOnly.get(botThreadId)![0]!)).toBe(
        undefined,
      );

      const wakes: BotWake[] = [];
      const bots = {
        wakeLinkedWorker: (wake: BotWake) =>
          Effect.sync(() => {
            wakes.push(wake);
          }),
      };
      const items = [
        { itemId: "approval", type: "approval_request", visibility: "local", status: "pending" },
        { itemId: "question", type: "user_input_request", visibility: "local", status: "waiting" },
      ];
      yield* followLinkedWorker(
        { readThread: () => Effect.succeed(snapshot("waiting", items, 2)) },
        bots,
        scope,
        botThreadId,
        target,
        0,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "Acme Bot",
      );
      expect(wakes.map((wake) => wake.notification.summary)).toEqual([
        "Linked worker requested an approval",
        "Linked worker requested an answer; Acme Bot has it",
      ]);
      expect(wakes[1]?.text).toContain("Do not ask Alex about it.");
      expect(wakes.map((wake) => wake.urgent === true)).toEqual([true, false]);
    }),
);

it.effect("tells the Bot a linked worker's Claude plugin prompt is user-only", () =>
  Effect.gen(function* () {
    const wakes: BotWake[] = [];
    const bots = {
      wakeLinkedWorker: (wake: BotWake) =>
        Effect.sync(() => {
          wakes.push(wake);
        }),
    };
    const pluginItemId = `turn-item:runtime-request:${encodeURIComponent(
      "runtime-request:provider:claudeAgent:provider-turn:turn-1:native-request:toolu_plugin_567e1055accd42dd9abfff133be6a4d6:3df7d6c6-ef2e-4e73-aab6-49fe09a1471a",
    )}`;
    yield* followLinkedWorker(
      {
        readThread: () =>
          Effect.succeed(
            snapshot(
              "waiting",
              [
                {
                  itemId: pluginItemId,
                  type: "user_input_request",
                  visibility: "local",
                  status: "waiting",
                },
              ],
              1,
            ),
          ),
      },
      bots,
      scope,
      botThreadId,
      target,
    );
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.notification.summary).toBe("Linked worker requested a user-only approval");
    expect(wakes[0]?.text).toContain("cannot answer it with t3_pending_request (action respond)");
    expect(wakes[0]?.text).toContain("directly on the worker thread");
  }),
);

it("ends gone targets and backs off transient read failures", () => {
  expect(
    linkedReadEnded(
      new OrchestratorMcpFailure({ code: "thread_not_found", message: "Thread deleted" }),
    ),
  ).toBe(true);
  expect(
    linkedReadEnded(
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "The link to Mac expired. Link it again.",
      }),
    ),
  ).toBe(true);
  expect(
    linkedReadEnded(
      new OrchestratorMcpFailure({ code: "orchestration_error", message: "Mac did not answer." }),
    ),
  ).toBe(false);
  const first = nextReadRetry(1000);
  expect(first).toEqual({ since: 1000, delay: 5000 });
  expect(nextReadRetry(6000, first)).toEqual({ since: 1000, delay: 10000 });
  expect(nextReadRetry(1000000, { since: 1000, delay: 250000 }).delay).toBe(300000);
});

it.effect("retires an archived Bot's linked watch without sending a wake", () => {
  const orchestration = makeOrchestration();
  const bot = orchestration.addThread(botThreadId, {
    botConfig: { enabled: true, muteChildren: false },
  });
  return Effect.gen(function* () {
    const bots = yield* BotService;
    yield* bots.addWatch(bot.id, { ...target, reason: "launched" });
    bot.archivedAt = "2026-11-29T00:00:00.000Z";
    expect(yield* bots.pruneInactiveLinkedWatches(bot.id)).toBe(true);
    expect(yield* bots.watches(bot.id)).toEqual([]);
    expect(orchestration.sent).toEqual([]);
  }).pipe(provideBots(orchestration));
});

it.effect("keeps the interrupted watch and reports its restart continuation", () =>
  Effect.gen(function* () {
    const wakes: BotWake[] = [];
    const watched = { ...target, runId: RunId.make("original") };
    const first = {
      ...snapshot("interrupted"),
      thread: { ...snapshot("interrupted").thread, latestRunId: watched.runId },
      recentRuns: [{ ...snapshot("interrupted").recentRuns[0]!, runId: watched.runId, ordinal: 1 }],
    };
    const read = (reply: OrchestratorMcpThreadReadResult) =>
      followLinkedWorker(
        { readThread: () => Effect.succeed(reply) },
        {
          wakeLinkedWorker: (wake) =>
            Effect.sync(() => {
              wakes.push(wake);
            }),
        },
        scope,
        botThreadId,
        watched,
      );
    yield* read(first);
    expect(wakes[0]?.ends).toEqual([]);
    const resumed = snapshot("completed");
    yield* read({ ...resumed, recentRuns: [...resumed.recentRuns, ...first.recentRuns] });
    // The continued run is not reported again once a later run follows it.
    expect(wakes).toHaveLength(2);
    expect(wakes[1]?.notification.outcome).toBe("completed");
    expect(wakes[1]?.ends).toEqual([watched]);
  }),
);

it.effect("tells open work what a linked thread showed: a waiting approval, then its end", () =>
  Effect.gen(function* () {
    const reads: Array<{ waitingForInput: boolean; title: string }> = [];
    const ended: Array<string> = [];
    const openWork = {
      linkedRead: (input: { waitingForInput: boolean; title: string }) =>
        Effect.sync(() => {
          reads.push({ waitingForInput: input.waitingForInput, title: input.title });
        }),
      linkedEnded: (input: { outcome: string }) =>
        Effect.sync(() => {
          ended.push(input.outcome);
        }),
    };
    const bots = { wakeLinkedWorker: () => Effect.void };
    const watched = { ...target, runId: RunId.make("run") };
    const approval = {
      itemId: "approval-1",
      type: "approval_request",
      visibility: "local",
      status: "pending",
      updatedAt: "2026-11-29T14:00:00.000Z",
    };
    const waiting = snapshot("running", [approval], 1);
    yield* followLinkedWorker(
      {
        readThread: () =>
          Effect.succeed({ ...waiting, thread: { ...waiting.thread, title: "Build" } }),
      },
      bots,
      scope,
      botThreadId,
      watched,
      0,
      openWork,
    );
    yield* followLinkedWorker(
      { readThread: () => Effect.succeed(snapshot("running")) },
      bots,
      scope,
      botThreadId,
      watched,
      1,
      openWork,
    );
    yield* followLinkedWorker(
      { readThread: () => Effect.succeed(snapshot("completed")) },
      bots,
      scope,
      botThreadId,
      watched,
      1,
      openWork,
    );
    // Every read reports; input follows the thread's open requests, not the page.
    expect(reads.map((read) => read.waitingForInput)).toEqual([true, false, false]);
    expect(ended).toEqual(["completed"]);
  }),
);

it.effect("reports a worker's end once, for its last run, when nothing is left open", () =>
  Effect.gen(function* () {
    const { wakes, ended, follow } = following();
    yield* follow(
      worker(
        [run("run-3", 3, "completed"), run("run-2", 2, "completed"), run("run-1", 1, "completed")],
        { latestRunId: "run-3", activeRunId: null, pendingBackgroundTasks: [] },
      ),
    );
    expect(ended).toEqual(["completed"]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.key).toContain("run:run-3");
    expect(wakes[0]?.ends).toEqual([followed]);
  }),
);

it.effect(
  "holds cancelled runs during recovery grace, continues into recovery, or ends after grace",
  () =>
    Effect.gen(function* () {
      const { wakes, ended, follow } = following();
      const at = "1970-01-01T00:00:00.000Z";
      const cancelled = [
        run("run-3", 3, "cancelled", at),
        run("run-2", 2, "cancelled", at),
        run("run-1", 1, "completed", at),
      ];
      yield* follow(
        worker(cancelled, { latestRunId: "run-3", activeRunId: null, pendingBackgroundTasks: [] }),
      );
      yield* TestClock.adjust("25 seconds");
      yield* follow(
        worker([run("run-4", 4, "running"), ...cancelled], {
          latestRunId: "run-4",
          activeRunId: "run-4",
          pendingBackgroundTasks: [],
        }),
      );
      expect(wakes).toEqual([]);
      expect(ended).toEqual([]);
      yield* TestClock.adjust("5 minutes");
      yield* follow(
        worker([run("run-4", 4, "completed", at), ...cancelled], {
          latestRunId: "run-4",
          activeRunId: null,
          pendingBackgroundTasks: [],
        }),
      );
      expect(wakes.map((wake) => [wake.key.includes("run:run-4"), wake.ends])).toEqual([
        [true, [followed]],
      ]);

      // When nothing continues a cancelled run, it ends once recovery grace passes.
      const uncontinued = following();
      const reply = worker([run("run-2", 2, "cancelled", at), run("run-1", 1, "completed")], {
        latestRunId: "run-2",
        activeRunId: null,
        pendingBackgroundTasks: [],
      });
      yield* uncontinued.follow(reply);
      expect(uncontinued.ended).toEqual(["cancelled"]);
    }),
);

// nuko: a follow-up sent while the worker was busy is queued as run 2, then joins run 1 as a
// steer; run 2 is cancelled without ever starting while run 1 keeps working.
it.effect("keeps following a worker whose queued follow-up joined its running turn", () =>
  Effect.gen(function* () {
    const { wakes, ended, follow } = following({ ...target, runId: RunId.make("run-2") });
    const at = "1970-01-01T00:00:00.000Z";
    const folded = run("run-2", 2, "cancelled", at, null);
    // Past the recovery grace, so only the folded run's start decides.
    yield* TestClock.adjust("5 minutes");
    yield* follow(
      worker([folded, run("run-1", 1, "running", null, at)], {
        latestRunId: "run-2",
        activeRunId: "run-1",
        pendingBackgroundTasks: [],
      }),
    );
    expect(ended).toEqual([]);
    expect(wakes).toEqual([]);
    yield* follow(
      worker([folded, run("run-1", 1, "completed", at, at)], {
        latestRunId: "run-2",
        activeRunId: null,
        pendingBackgroundTasks: [],
      }),
    );
    expect(ended).toEqual(["completed"]);
    expect(wakes.map((wake) => wake.key.includes("run:run-1"))).toEqual([true]);
  }),
);

it.effect("puts an ended item back to running only when its worker works after its end", () =>
  Effect.gen(function* () {
    const oldPeer = EnvironmentId.make("old-peer");
    const done = EnvironmentId.make("done");
    const { reads, resumed, watched, pass } = repairing(
      [endedItem(target.environmentId), endedItem(oldPeer), endedItem(done)],
      (environmentId) =>
        Effect.succeed(
          worker(
            [run("run-2", 2, environmentId === done ? "completed" : "running")],
            environmentId === oldPeer
              ? { latestRunId: "run-2", activeRunId: "run-2" }
              : environmentId === done
                ? // A newer run that ended while nobody watched is not new work.
                  { latestRunId: "run-2", activeRunId: null, pendingBackgroundTasks: [] }
                : { latestRunId: "run-2", activeRunId: "run-2", pendingBackgroundTasks: [] },
          ),
        ),
    );
    const state = makeLinkedRepairState();
    yield* pass(state);
    // A peer that does not report background work is not read again for an hour.
    yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.sweepEveryMs);
    yield* pass(state);
    expect(resumed).toEqual(["item-remote"]);
    expect(watched).toEqual([{ ...followed, reason: "launched" }]);
    expect(reads.filter((read) => read === oldPeer)).toHaveLength(1);
  }),
);

it.effect("never reads an ended item on a Nuko box, so a paused box stays asleep", () =>
  Effect.gen(function* () {
    const box = EnvironmentId.make("box-env");
    managedBoxes.set(box, "https://box.example");
    const { reads, pass } = repairing(
      [endedItem(box, "on-box"), endedItem(target.environmentId)],
      () =>
        Effect.fail(new OrchestratorMcpFailure({ code: "orchestration_error", message: "unread" })),
    );
    yield* pass().pipe(Effect.ensuring(Effect.sync(() => managedBoxes.delete(box))));
    expect(reads).toEqual([target.environmentId]);
  }),
);

it.effect("bounds each pass, backs off a failing peer and stops checking old items", () =>
  Effect.gen(function* () {
    const offline = EnvironmentId.make("offline");
    yield* TestClock.setTime(OPEN_WORK_THRESHOLDS.resumeCheckForMs);
    const items = [
      { ...endedItem(target.environmentId, "too-old"), endedAtMs: 0 },
      ...Array.from({ length: 12 }, (_, i) => ({
        ...endedItem(offline, `item-${i}`),
        endedAtMs: OPEN_WORK_THRESHOLDS.resumeCheckForMs,
      })),
    ];
    const { reads, pass } = repairing(items, () =>
      Effect.fail(new OrchestratorMcpFailure({ code: "orchestration_error", message: "offline" })),
    );
    const state = makeLinkedRepairState();
    yield* pass(state);
    expect(reads).toHaveLength(OPEN_WORK_THRESHOLDS.resumeReadsPerPass);
    expect(reads).not.toContain(target.environmentId);
    // The failed peer waits two minutes before the next read.
    yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.sweepEveryMs);
    yield* pass(state);
    expect(reads).toHaveLength(OPEN_WORK_THRESHOLDS.resumeReadsPerPass);
    yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.sweepEveryMs);
    yield* pass(state);
    expect(reads).toHaveLength(2 * OPEN_WORK_THRESHOLDS.resumeReadsPerPass);
  }),
);

it.effect("catch-up keeps only the newest reply and folds it into a single end wake", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread(botThreadId, {
    botConfig: { enabled: true, muteChildren: false },
  });
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const watched = { ...target, runId: RunId.make("run-1") };
    yield* bots.addWatch(leader.id, { ...watched, reason: "launched" });
    const snapshot = {
      ...worker([], {
        latestRunId: "run-5",
        activeRunId: null,
        pendingBackgroundTasks: [],
      }),
      recentRuns: [5, 4, 3, 2, 1].map((ordinal) => ({
        ...run(`run-${ordinal}`, ordinal, "completed"),
        runId: RunId.make(`run-${ordinal}`),
        status: "completed" as const,
        providerInstanceId: leader.modelSelection.instanceId,
        model: leader.modelSelection.model,
        requestedAt: "2026-11-30T05:42:34Z",
        startedAt: "2026-11-30T05:42:34Z",
        completedAt: "2026-11-30T05:43:34Z",
        ...(ordinal === 3 || ordinal === 4 ? { nukoReplyOrigin: "watcher" as const } : {}),
      })),
    } satisfies OrchestratorMcpThreadReadResult;
    yield* followLinkedWorker(
      { readThread: () => Effect.succeed(snapshot) },
      bots,
      scope,
      leader.id,
      watched,
    );
    expect(orchestration.sent).toHaveLength(1);
    expect(orchestration.sent[0]?.text).toContain("Linked worker's turn completed.");
    expect(orchestration.sent[0]?.text).toContain(
      "Earlier reply in run 4. It replied to your message.",
    );
    expect(yield* bots.watches(leader.id)).toEqual([]);
  }).pipe(provideBots(orchestration));
});

// Dec 8 2026: "Linked worker replied and is still working. It is waiting on a delegated task."
// woke the Acme Bot 10 times in two hours; 8 of those turns did nothing.
it.effect.each([
  { asks: false, now: 0 },
  { asks: true, now: 1 },
  { asks: undefined, now: 1 },
])(
  "a linked worker's still-working reply with asks $asks starts $now Bot turns",
  ({ asks, now }) => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread(botThreadId, {
      botConfig: { enabled: true, muteChildren: false },
    });
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const watched = { ...target, runId: RunId.make("run-1") };
      yield* bots.addWatch(leader.id, { ...watched, reason: "launched" });
      // Runs 2 and 3 reply to the Bot; run 3 closes the work.
      const runs = (latest: number) =>
        [3, 2, 1]
          .filter((ordinal) => ordinal <= latest)
          .map((ordinal) => ({
            ...run(`run-${ordinal}`, ordinal, "completed", "2026-11-30T05:43:34Z"),
            runId: RunId.make(`run-${ordinal}`),
            requestedAt: "2026-11-30T05:42:34Z",
            startedAt: "2026-11-30T05:42:34Z",
            ...(ordinal === 1
              ? {}
              : asks === undefined
                ? { nukoReplyOrigin: "watcher" as const }
                : { nukoReplyOrigin: "watcher" as const, nukoReplyAsks: ordinal === 2 && asks }),
          }));
      const checked: { ordinal: number; pending?: boolean } = { ordinal: 0 };
      const poll = (latest: number, pendingBackgroundTasks: ReadonlyArray<object>) =>
        followLinkedWorker(
          {
            readThread: () =>
              Effect.succeed(
                worker(runs(latest), {
                  latestRunId: `run-${latest}`,
                  activeRunId: null,
                  pendingBackgroundTasks,
                }),
              ),
          },
          bots,
          scope,
          leader.id,
          watched,
          0,
          undefined,
          undefined,
          checked,
        );
      const review = [{ taskId: "review", kind: "subagent" }];
      yield* poll(2, review);
      expect(orchestration.sent).toHaveLength(now);
      if (now === 1) expect(orchestration.sent[0]?.text).toContain("Read run 2");
      // Past the cooldown, the next poll of the still-working worker sends nothing more. The
      // watch loop passes the Bot's stored reply status, as in production.
      yield* TestClock.adjust("11 minutes");
      checked.pending = (yield* bots.workerReplyStatus(
        leader.id,
        target.environmentId,
        target.threadId,
      )).pending;
      yield* poll(2, review);
      expect(orchestration.sent).toHaveLength(now);

      // The worker's end still wakes the Bot and carries the reply it has not read, not the
      // closing run's own reply.
      yield* poll(3, []);
      expect(orchestration.sent).toHaveLength(now + 1);
      const end = orchestration.sent[now]?.text;
      expect(end).toContain("Linked worker's turn completed.");
      if (now === 1) expect(end).not.toContain("Earlier reply");
      else expect(end).toContain("Earlier reply in run 2. It replied to your message.");
      expect(yield* bots.watches(leader.id)).toEqual([]);
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "delivers every actionable reply that lands in one linked poll before advancing the cursor (S3)",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread(botThreadId, {
      botConfig: { enabled: true, muteChildren: false },
    });
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const watched = { ...target, runId: RunId.make("run-1") };
      yield* bots.addWatch(leader.id, { ...watched, reason: "launched" });
      const checked: { ordinal: number; pending?: boolean } = { ordinal: 1 };
      const recentRuns = [3, 2, 1].map((ordinal) => ({
        ...run(`run-${ordinal}`, ordinal, "completed", "2026-11-30T05:44:00Z"),
        runId: RunId.make(`run-${ordinal}`),
        startedAt: "2026-11-30T05:43:00Z",
        ...(ordinal === 1 ? {} : { nukoReplyOrigin: "watcher" as const, nukoReplyAsks: true }),
      }));
      const snapshot = worker(recentRuns, {
        latestRunId: "run-3",
        activeRunId: null,
        pendingBackgroundTasks: [{ taskId: "review", kind: "subagent" }],
      });
      yield* followLinkedWorker(
        { readThread: () => Effect.succeed(snapshot) },
        bots,
        scope,
        leader.id,
        watched,
        0,
        undefined,
        undefined,
        checked,
      );
      expect(orchestration.sent).toHaveLength(2);
      expect(orchestration.sent[0]?.text).toContain("Read run 2");
      expect(orchestration.sent[1]?.text).toContain("Read run 3");
      expect(checked.ordinal).toBe(3);

      // A later poll carrying both an actionable reply (run 4) and a quiet direct reply (run 5)
      // wakes immediately for run 4 and preserves run 5 for the end wake (S8).
      const mixedRuns = [5, 4, 3, 2, 1].map((ordinal) => ({
        ...run(`run-${ordinal}`, ordinal, "completed", "2026-11-30T05:45:00Z"),
        runId: RunId.make(`run-${ordinal}`),
        startedAt: "2026-11-30T05:44:30Z",
        ...(ordinal === 4
          ? { nukoReplyOrigin: "watcher" as const, nukoReplyAsks: true }
          : ordinal === 5
            ? { nukoReplyOrigin: "watcher" as const, nukoReplyAsks: false }
            : {}),
      }));
      yield* followLinkedWorker(
        {
          readThread: () =>
            Effect.succeed(
              worker(mixedRuns, {
                latestRunId: "run-5",
                activeRunId: null,
                pendingBackgroundTasks: [{ taskId: "review", kind: "subagent" }],
              }),
            ),
        },
        bots,
        scope,
        leader.id,
        watched,
        0,
        undefined,
        undefined,
        checked,
      );
      expect(orchestration.sent).toHaveLength(3);
      expect(orchestration.sent[2]?.text).toContain("Read run 4");
      expect(checked.ordinal).toBe(5);

      const endRuns = [6, 5, 4, 3, 2, 1].map((ordinal) => ({
        ...run(`run-${ordinal}`, ordinal, "completed", "2026-11-30T05:46:00Z"),
        runId: RunId.make(`run-${ordinal}`),
        startedAt: "2026-11-30T05:45:30Z",
      }));
      yield* followLinkedWorker(
        {
          readThread: () =>
            Effect.succeed(
              worker(endRuns, {
                latestRunId: "run-6",
                activeRunId: null,
                pendingBackgroundTasks: [],
              }),
            ),
        },
        bots,
        scope,
        leader.id,
        watched,
        0,
        undefined,
        undefined,
        checked,
      );
      expect(orchestration.sent).toHaveLength(4);
      expect(orchestration.sent[3]?.text).toContain("Earlier reply in run 5.");

      // If an actionable reply (run 7) and a quiet closing reply (run 8) both land before the
      // next poll, the end wake folds run 7 instead of letting the closing run drop it.
      const watched2 = {
        ...target,
        threadId: ThreadId.make("linked-worker-s10"),
        runId: RunId.make("run-1"),
      };
      yield* bots.addWatch(leader.id, { ...watched2, reason: "launched" });
      const checked2: { ordinal: number; pending?: boolean } = { ordinal: 1 };
      const closingRuns = [8, 7, 1].map((ordinal) => ({
        ...run(`run-${ordinal}`, ordinal, "completed", "2026-11-30T05:47:00Z"),
        runId: RunId.make(`run-${ordinal}`),
        startedAt: "2026-11-30T05:46:30Z",
        ...(ordinal === 7
          ? { nukoReplyOrigin: "watcher" as const, nukoReplyAsks: true }
          : ordinal === 8
            ? { nukoReplyOrigin: "watcher" as const, nukoReplyAsks: false }
            : {}),
      }));
      yield* followLinkedWorker(
        {
          readThread: () =>
            Effect.succeed(
              worker(closingRuns, {
                latestRunId: "run-8",
                activeRunId: null,
                pendingBackgroundTasks: [],
              }),
            ),
        },
        bots,
        scope,
        leader.id,
        watched2,
        0,
        undefined,
        undefined,
        checked2,
      );
      expect(orchestration.sent).toHaveLength(5);
      expect(orchestration.sent[4]?.text).toContain("Linked worker's turn completed.");
      expect(orchestration.sent[4]?.text).toContain("Earlier reply in run 7.");
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "linked stall watch skips streaming output and awaited background work, and alerts once per stall",
  () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-05T05:40:00.000Z");
      yield* TestClock.setTime(startMs);
      const wakes: BotWake[] = [];
      const bots = {
        wakeLinkedWorker: (wake: BotWake) =>
          Effect.sync(() => {
            wakes.push(wake);
          }),
      };
      const base = {
        thread: {
          title: "Neon worker",
          activeRunId: RunId.make("run-4"),
          latestRunId: RunId.make("run-4"),
          pendingRequestCount: 0,
          blockedOnThreadWait: false,
          pendingBackgroundTasks: [],
        },
        recentRuns: [
          {
            runId: RunId.make("run-4"),
            status: "running",
            ordinal: 4,
            requestedAt: "2026-12-05T05:40:00.000Z",
            startedAt: "2026-12-05T05:40:00.000Z",
            completedAt: null,
          },
        ],
        items: [],
        hasMore: false,
        nextPosition: null,
      } as unknown as OrchestratorMcpThreadReadResult;
      const watched = { ...target, runId: RunId.make("run-4") };
      const stallTracker = makeWorkerStallTracker();
      const openWorkTouches: Array<number | undefined> = [];
      const openWork = {
        linkedRead: (input: { readonly activityAtMs: number | undefined }) =>
          Effect.sync(() => {
            openWorkTouches.push(input.activityAtMs);
          }),
        linkedEnded: () => Effect.void,
      };
      const poll = (read: OrchestratorMcpThreadReadResult, tracker = stallTracker) =>
        followLinkedWorker(
          { readThread: () => Effect.succeed(read) },
          bots,
          scope,
          botThreadId,
          watched,
          0,
          openWork,
          undefined,
          undefined,
          undefined,
          tracker,
        );

      yield* poll({
        ...base,
        thread: { ...base.thread, nukoLastActivityAt: "2026-12-05T05:40:00.000Z" },
      });
      yield* TestClock.adjust("10 minutes");
      yield* poll({
        ...base,
        thread: { ...base.thread, nukoLastActivityAt: "2026-12-05T05:50:00.000Z" },
      });
      expect(wakes).toHaveLength(0);

      // Awaiting declared background work prevents false stall alerts.
      yield* TestClock.adjust("50 minutes");
      yield* poll({
        ...base,
        thread: {
          ...base.thread,
          nukoLastActivityAt: "2026-12-05T05:50:00.000Z",
          nukoAwaitingBackgroundWork: true,
        },
      });
      expect(wakes).toHaveLength(0);
      expect(openWorkTouches.at(-1)).toBe(Date.parse("2026-12-05T06:40:00.000Z"));

      yield* poll({
        ...base,
        thread: {
          ...base.thread,
          nukoLastActivityAt: "2026-12-05T05:50:00.000Z",
          nukoAwaitingBackgroundWork: false,
        },
      });
      expect(wakes).toHaveLength(0);

      yield* TestClock.adjust(WORKER_STALL_THRESHOLD_MS);
      const stalledAfterWait = {
        ...base,
        thread: {
          ...base.thread,
          nukoLastActivityAt: "2026-12-05T05:50:00.000Z",
          nukoAwaitingBackgroundWork: false,
        },
      };
      yield* poll(stalledAfterWait);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.text).toContain("2026-12-05T05:50:00.000Z");

      // A fresh tracker after restart produces the exact same wake key (durable dedupe).
      yield* poll(stalledAfterWait, makeWorkerStallTracker());
      expect(wakes).toHaveLength(2);
      expect(wakes[1]?.key).toBe(wakes[0]?.key);
      expect(LINKED_WORKER_WATCH_INTERVAL).toBe("5 seconds");
      expect(makeLinkedWatchCursors()).toBeDefined();
    }),
);

it.effect(
  "followLinkedWorker triggers livelock alerts from bounded peer tool outcomes and rolls over streak keys after recovery",
  () =>
    Effect.gen(function* () {
      const startMs = Date.parse("2026-12-05T05:30:00.000Z");
      yield* TestClock.setTime(startMs + 60_000);
      const wakes: BotWake[] = [];
      const bots = {
        wakeLinkedWorker: (wake: BotWake) =>
          Effect.sync(() => {
            wakes.push(wake);
          }),
      };

      const watched = { ...target, runId: RunId.make("run:linked-livelock") };
      const base = {
        thread: {
          title: "Linked builder",
          activeRunId: watched.runId,
          latestRunId: watched.runId,
          pendingRequestCount: 0,
          blockedOnThreadWait: false,
          pendingBackgroundTasks: [],
          nukoLastActivityAt: "2026-12-05T05:31:00.000Z",
        },
        recentRuns: [
          {
            runId: watched.runId,
            ordinal: 1,
            status: "running",
            requestedAt: "2026-12-05T05:30:00.000Z",
            startedAt: "2026-12-05T05:30:00.000Z",
            completedAt: null,
          },
        ],
        items: [],
        nextPosition: null,
        hasMore: false,
      } as unknown as OrchestratorMcpThreadReadResult;

      const failOutcome = (id: string, offsetMs: number) =>
        buildWorkerToolOutcome({
          itemId: id,
          toolName: "command_execution",
          args: "pnpm build",
          failed: true,
          exitCode: 1,
          errorOutput: "TS2307: missing module",
          observedAtMs: startMs + offsetMs,
        });
      const editOutcome = (id: string, offsetMs: number) =>
        buildWorkerToolOutcome({
          itemId: id,
          toolName: "file_change",
          args: "src/index.ts",
          failed: false,
          isWriteOrEdit: true,
          observedAtMs: startMs + offsetMs,
        });

      const stallTracker = makeWorkerStallTracker();
      const poll = (read: OrchestratorMcpThreadReadResult, tracker = stallTracker) =>
        followLinkedWorker(
          { readThread: () => Effect.succeed(read) },
          bots,
          scope,
          botThreadId,
          watched,
          0,
          {
            linkedRead: () => Effect.void,
            linkedEnded: () => Effect.void,
            // Even if silence-stall says already alerted for this timestamp, livelock alerts must fire.
            hasStallAlerted: () => Effect.succeed(true),
          },
          undefined,
          undefined,
          undefined,
          tracker,
        );

      const streak1 = [
        failOutcome("lk-1", 10_000),
        failOutcome("lk-2", 20_000),
        failOutcome("lk-3", 30_000),
      ];
      yield* poll({
        ...base,
        thread: { ...base.thread, nukoRecentToolOutcomes: streak1 },
      });
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.notification.summary).toContain("retry livelock");
      expect(wakes[0]?.key).toContain("@run-window:");

      // Same streak continues -> no duplicate wake.
      yield* poll({
        ...base,
        thread: {
          ...base.thread,
          nukoRecentToolOutcomes: [...streak1, failOutcome("lk-4", 40_000)],
        },
      });
      expect(wakes).toHaveLength(1);

      // Recovery followed by a second livelock streak produces a NEW wake key and fires again.
      const recovered = [...streak1, editOutcome("lk-5", 50_000)];
      yield* poll({
        ...base,
        thread: { ...base.thread, nukoRecentToolOutcomes: recovered },
      });
      expect(wakes).toHaveLength(1);

      yield* poll({
        ...base,
        thread: {
          ...base.thread,
          nukoRecentToolOutcomes: [
            ...recovered,
            failOutcome("lk-6", 60_000),
            failOutcome("lk-7", 70_000),
            failOutcome("lk-8", 80_000),
          ],
        },
      });
      expect(wakes).toHaveLength(2);
      expect(wakes[1]?.key).toContain("@after:lk-5:");
      expect(wakes[1]?.key).not.toBe(wakes[0]?.key);
    }),
);

it.effect(
  "followLinkedWorker emits only one completed wake when multiple completed runs appear without pendingBackgroundTasks",
  () =>
    Effect.gen(function* () {
      const wakes: BotWake[] = [];
      const bots = {
        wakeLinkedWorker: (wake: BotWake) =>
          Effect.sync(() => {
            wakes.push(wake);
          }),
      };
      const firstRunId = RunId.make("run:older-completed");
      const latestRunId = RunId.make("run:closing-completed");
      const watched = { ...target, firstRunId };
      const read = {
        thread: {
          title: "Linked worker",
          activeRunId: null,
          latestRunId,
          pendingRequestCount: 0,
        },
        recentRuns: [
          {
            runId: firstRunId,
            ordinal: 1,
            status: "completed",
            requestedAt: "2026-12-11T04:00:00.000Z",
            startedAt: "2026-12-11T04:00:00.000Z",
            completedAt: "2026-12-11T04:01:00.000Z",
          },
          {
            runId: latestRunId,
            ordinal: 2,
            status: "completed",
            requestedAt: "2026-12-11T04:01:05.000Z",
            startedAt: "2026-12-11T04:01:05.000Z",
            completedAt: "2026-12-11T04:02:00.000Z",
          },
        ],
        items: [],
        nextPosition: null,
        hasMore: false,
      } as unknown as OrchestratorMcpThreadReadResult;

      yield* followLinkedWorker(
        { readThread: () => Effect.succeed(read) },
        bots,
        scope,
        botThreadId,
        watched,
      );

      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.key).toContain(`run:${latestRunId}`);
      expect(wakes[0]?.notification.summary).toBe("Linked worker's turn completed");

      // A run-scoped watch pinned to the older run on a legacy peer also emits the newer completion.
      const pinnedWakes: BotWake[] = [];
      const pinnedWatch = { ...target, runId: firstRunId, firstRunId };
      yield* followLinkedWorker(
        { readThread: () => Effect.succeed(read) },
        {
          wakeLinkedWorker: (wake: BotWake) =>
            Effect.sync(() => {
              pinnedWakes.push(wake);
            }),
        },
        scope,
        botThreadId,
        pinnedWatch,
      );
      expect(pinnedWakes).toHaveLength(1);
      expect(pinnedWakes[0]?.key).toContain(`run:${latestRunId}`);
      expect(pinnedWakes[0]?.ends).toEqual([pinnedWatch]);

      // Legacy peer omitting pendingBackgroundTasks: an actionable completed reply from run A
      // while newer run B is still running must be delivered as progress instead of dropped.
      const legacyWakes: BotWake[] = [];
      const legacyChecked = { ordinal: 0 };
      const legacyRunA = RunId.make("run:legacy-a");
      const legacyRunB = RunId.make("run:legacy-b");
      const legacyWatch = { ...target, runId: legacyRunA, firstRunId: legacyRunA };
      const poll1 = {
        thread: {
          title: "Legacy worker",
          activeRunId: legacyRunB,
          latestRunId: legacyRunB,
          pendingRequestCount: 0,
        },
        recentRuns: [
          {
            runId: legacyRunA,
            ordinal: 1,
            status: "completed",
            requestedAt: "2026-12-11T04:00:00.000Z",
            startedAt: "2026-12-11T04:00:00.000Z",
            completedAt: "2026-12-11T04:01:00.000Z",
            nukoReplyOrigin: "watcher" as const,
            nukoReplyAsks: true,
          },
          {
            runId: legacyRunB,
            ordinal: 2,
            status: "running",
            requestedAt: "2026-12-11T04:01:05.000Z",
            startedAt: "2026-12-11T04:01:05.000Z",
            completedAt: null,
          },
        ],
        items: [],
        nextPosition: null,
        hasMore: false,
      } as unknown as OrchestratorMcpThreadReadResult;
      yield* followLinkedWorker(
        { readThread: () => Effect.succeed(poll1) },
        {
          wakeLinkedWorker: (wake: BotWake) =>
            Effect.sync(() => {
              legacyWakes.push(wake);
            }),
        },
        scope,
        botThreadId,
        legacyWatch,
        0,
        undefined,
        undefined,
        legacyChecked,
      );
      expect(legacyWakes).toHaveLength(1);
      expect(legacyWakes[0]?.key).toContain(`reply:${legacyRunA}`);
      expect(legacyWakes[0]?.worker?.phase).toBe("progress");
      expect(legacyWakes[0]?.worker?.reply?.asks).toBe(true);
    }),
);

const registerBotBoxNotice = (
  leaderId: ThreadId,
  deliver: (launched: BoxLaunched, environmentId: EnvironmentId) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* boxStore;
    yield* switchStore;
    yield* BoxRequests.requestStore;
    let registered: BoxLaunchRequest["notifyWhenEnds"];
    setBoxRuntime({
      sql,
      environmentId: EnvironmentId.make("home"),
      linksEnabled: Effect.succeed(true),
      callerThread: () => Effect.succeed(null),
      parentOf: () => Effect.succeed(null),
      controller: {
        launch: (request: BoxLaunchRequest) =>
          Effect.sync(() => {
            registered = request.notifyWhenEnds;
            return {
              status: "provisioning" as const,
              box: "box-a",
              requestId: request.requestId,
              message: "making the box",
            };
          }),
      },
    } as unknown as BoxRuntime);
    yield* nukoBoxLaunch(
      {
        box: { size: 4 },
        scratch: true,
        title: "Fix",
        message: "Test",
        clientRequestId: "req-1",
        notifyOnCompletion: true,
      } as never,
      undefined,
      (launched, environmentId) => deliver(launched, environmentId),
    ).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scope,
        thread: {
          threadId: leaderId,
          providerSessionId: "bot-session",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          bot: true,
        },
      }),
    );
    return registered;
  });

const resetBoxRuntime = Effect.sync(() => setBoxRuntime(undefined));

it.effect("a Bot box launch notice and linked-worker watch wake the same completion once", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread(botThreadId, {
    botConfig: { enabled: true, muteChildren: false },
  });
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const threads = yield* ThreadManagementService;
    const watched = { ...target, runId: RunId.make("run-1") };
    const completed = worker([run("run-1", 1, "completed", "2026-12-14T08:00:00.000Z")], {
      latestRunId: "run-1",
      activeRunId: null,
      pendingBackgroundTasks: [],
    });
    const follow = () =>
      followLinkedWorker(
        { readThread: () => Effect.succeed(completed) },
        bots,
        scope,
        leader.id,
        watched,
      );
    const registered = yield* registerBotBoxNotice(leader.id, (launched, environmentId) =>
      deliverLaunchNotice(
        threads,
        leader.id,
        launched.threadId,
        launched.runId,
        "completed",
        environmentId,
        launched.link,
        undefined,
        bots,
      ).pipe(Effect.orDie),
    );
    expect(registered).toBeDefined();
    const notice = (runId: RunId, threadId = target.threadId, link = "t3-thread://worker") =>
      registered!(
        { threadId, projectId: ProjectId.make("project:a"), runId, link },
        target.environmentId,
      );

    yield* bots.addWatch(leader.id, { ...watched, reason: "launched" });
    yield* notice(watched.runId);
    expect(orchestration.sent).toHaveLength(1);
    yield* follow();
    expect(orchestration.sent).toHaveLength(1);
    expect(yield* bots.watches(leader.id)).toEqual([]);

    orchestration.sent.length = 0;
    orchestration.dispatched.length = 0;
    const watched2 = {
      environmentId: target.environmentId,
      threadId: ThreadId.make("worker-2"),
      runId: RunId.make("run-2"),
    };
    const completed2 = worker([run("run-2", 1, "completed", "2026-12-14T08:00:01.000Z")], {
      latestRunId: "run-2",
      activeRunId: null,
      pendingBackgroundTasks: [],
    });
    yield* bots.addWatch(leader.id, { ...watched2, reason: "launched" });
    yield* followLinkedWorker(
      { readThread: () => Effect.succeed(completed2) },
      bots,
      scope,
      leader.id,
      watched2,
    );
    expect(orchestration.sent).toHaveLength(1);
    yield* notice(watched2.runId, watched2.threadId, "t3-thread://worker-2");
    expect(orchestration.sent).toHaveLength(1);
    expect(orchestration.dispatched).toEqual([]);
  }).pipe(provideBots(orchestration), Effect.ensuring(resetBoxRuntime));
});

it.effect(
  "a Bot gets one completion wake for the first run when a follow-up starts before the next poll",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread(botThreadId, {
      botConfig: { enabled: true, muteChildren: false },
    });
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const threads = yield* ThreadManagementService;
      const watched = { ...target, runId: RunId.make("run-1") };
      const registered = yield* registerBotBoxNotice(leader.id, (launched, environmentId) =>
        deliverLaunchNotice(
          threads,
          leader.id,
          launched.threadId,
          launched.runId,
          "completed",
          environmentId,
          launched.link,
          undefined,
          bots,
        ).pipe(Effect.orDie),
      );
      expect(registered).toBeDefined();
      yield* bots.addWatch(leader.id, { ...watched, reason: "launched" });
      yield* registered!(
        {
          threadId: target.threadId,
          projectId: ProjectId.make("project:a"),
          runId: watched.runId,
          link: "t3-thread://worker",
        },
        target.environmentId,
      );
      expect(orchestration.sent).toHaveLength(1);
      const followUpRunning = worker(
        [
          run("run-2", 2, "running", null, "2026-12-14T08:00:01.000Z"),
          run("run-1", 1, "completed", "2026-12-14T08:00:00.000Z"),
        ],
        { latestRunId: "run-2", activeRunId: "run-2", pendingBackgroundTasks: [] },
      );
      yield* followLinkedWorker(
        { readThread: () => Effect.succeed(followUpRunning) },
        bots,
        scope,
        leader.id,
        watched,
      );
      expect(orchestration.sent).toHaveLength(1);
      expect(orchestration.sent[0]?.text).toContain("ended: completed");
      expect(yield* bots.watches(leader.id)).toHaveLength(1);
      const followUpCompleted = worker(
        [
          run("run-2", 2, "completed", "2026-12-14T08:00:02.000Z", "2026-12-14T08:00:01.000Z"),
          run("run-1", 1, "completed", "2026-12-14T08:00:00.000Z"),
        ],
        { latestRunId: "run-2", activeRunId: null, pendingBackgroundTasks: [] },
      );
      yield* followLinkedWorker(
        { readThread: () => Effect.succeed(followUpCompleted) },
        bots,
        scope,
        leader.id,
        watched,
      );
      expect(orchestration.sent).toHaveLength(2);
      expect(orchestration.sent[1]?.text).toContain("Linked worker's turn completed.");
      expect(yield* bots.watches(leader.id)).toEqual([]);
    }).pipe(provideBots(orchestration), Effect.ensuring(resetBoxRuntime));
  },
);

it.effect(
  "a Bot box launch notice marks its batch member done before the other worker's poll",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread(botThreadId, {
      botConfig: { enabled: true, muteChildren: false },
    });
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const threads = yield* ThreadManagementService;
      const first = {
        ...target,
        threadId: ThreadId.make("batch-notice-worker-1"),
        runId: RunId.make("batch-notice-run-1"),
      };
      const second = {
        ...target,
        threadId: ThreadId.make("batch-notice-worker-2"),
        runId: RunId.make("batch-notice-run-2"),
      };
      yield* bots.watchBatch(leader.id, [
        { environmentId: first.environmentId, threadId: first.threadId },
        { environmentId: second.environmentId, threadId: second.threadId },
      ]);
      yield* bots.addWatch(leader.id, { ...first, reason: "launched" });
      yield* bots.addWatch(leader.id, { ...second, reason: "launched" });
      const registered = yield* registerBotBoxNotice(leader.id, (launched, environmentId) =>
        deliverLaunchNotice(
          threads,
          leader.id,
          launched.threadId,
          launched.runId,
          "completed",
          environmentId,
          launched.link,
          undefined,
          bots,
        ).pipe(Effect.orDie),
      );
      expect(registered).toBeDefined();
      yield* registered!(
        {
          threadId: first.threadId,
          projectId: ProjectId.make("project:a"),
          runId: first.runId,
          link: "t3-thread://batch-notice-worker-1",
        },
        first.environmentId,
      );
      expect(orchestration.sent).toHaveLength(0);
      const completed = worker([run(second.runId, 1, "completed", "2026-12-14T08:00:00.000Z")], {
        latestRunId: second.runId,
        activeRunId: null,
        pendingBackgroundTasks: [],
      });
      yield* followLinkedWorker(
        { readThread: () => Effect.succeed(completed) },
        bots,
        scope,
        leader.id,
        second,
      );
      expect(orchestration.sent).toHaveLength(1);
      expect(orchestration.sent[0]?.text).toContain("ended: completed");
      expect(orchestration.sent[0]?.text).toContain("Linked worker's turn completed");
    }).pipe(provideBots(orchestration), Effect.ensuring(resetBoxRuntime));
  },
);

it.effect("a Bot box launch notice deduplicates on the resolved result run", () => {
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread(botThreadId, {
    botConfig: { enabled: true, muteChildren: false },
  });
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const threads = yield* ThreadManagementService;
    const firstRun = RunId.make("run-1");
    const resultRun = RunId.make("run-2");
    const watched = { ...target, runId: firstRun, firstRunId: firstRun };
    yield* bots.addWatch(leader.id, { ...watched, reason: "launched" });
    const registered = yield* registerBotBoxNotice(leader.id, (launched, environmentId) =>
      deliverLaunchNotice(
        threads,
        leader.id,
        launched.threadId,
        launched.runId,
        "completed",
        environmentId,
        launched.link,
        undefined,
        bots,
        resultRun,
      ).pipe(Effect.orDie),
    );
    expect(registered).toBeDefined();
    yield* registered!(
      {
        threadId: target.threadId,
        projectId: ProjectId.make("project:a"),
        runId: firstRun,
        link: "t3-thread://worker",
      },
      target.environmentId,
    );
    expect(orchestration.sent).toHaveLength(1);
    const completed = worker(
      [
        run("run-2", 2, "completed", "2026-12-14T08:00:02.000Z"),
        run("run-1", 1, "completed", "2026-12-14T08:00:00.000Z"),
      ],
      { latestRunId: "run-2", activeRunId: null, pendingBackgroundTasks: [] },
    );
    yield* followLinkedWorker(
      { readThread: () => Effect.succeed(completed) },
      bots,
      scope,
      leader.id,
      watched,
    );
    expect(orchestration.sent).toHaveLength(1);
    expect(orchestration.dispatched).toEqual([]);
  }).pipe(provideBots(orchestration), Effect.ensuring(resetBoxRuntime));
});

it.effect.each(["notice", "watch"])(
  "a worker's earlier question reaches its Bot once its result run completes, %s first",
  (first: string) => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread(botThreadId, {
      botConfig: { enabled: true, muteChildren: false },
    });
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const threads = yield* ThreadManagementService;
      const firstRun = RunId.make("run-1");
      const resultRun = RunId.make("run-2");
      const watched = { ...target, runId: firstRun, firstRunId: firstRun };
      yield* bots.addWatch(leader.id, { ...watched, reason: "launched" });
      const registered = yield* registerBotBoxNotice(leader.id, (launched, environmentId) =>
        deliverLaunchNotice(
          threads,
          leader.id,
          launched.threadId,
          launched.runId,
          "completed",
          environmentId,
          launched.link,
          undefined,
          bots,
          resultRun,
        ).pipe(Effect.orDie),
      );
      expect(registered).toBeDefined();
      const notice = registered!(
        {
          threadId: target.threadId,
          projectId: ProjectId.make("project:a"),
          runId: firstRun,
          link: "t3-thread://worker",
        },
        target.environmentId,
      );
      const asking = {
        ...run("run-1", 1, "completed", "2026-12-14T08:00:00.000Z"),
        nukoReplyOrigin: "watcher" as const,
        nukoReplyAsks: true,
      };
      const read = worker([run("run-2", 2, "completed", "2026-12-14T08:00:02.000Z"), asking], {
        latestRunId: "run-2",
        activeRunId: null,
        pendingBackgroundTasks: [],
      });
      const watch = followLinkedWorker(
        { readThread: () => Effect.succeed(read) },
        bots,
        scope,
        leader.id,
        watched,
      );
      if (first === "notice") {
        yield* notice;
        yield* watch;
      } else {
        yield* watch;
        yield* notice;
      }
      const texts = orchestration.sent.map((message) => message.text);
      expect(texts.filter((text) => /ended: completed|turn completed/u.test(text))).toHaveLength(1);
      expect(texts.filter((text) => text.includes("Earlier reply in run 1."))).toHaveLength(1);
      expect(orchestration.dispatched).toEqual([]);
    }).pipe(provideBots(orchestration), Effect.ensuring(resetBoxRuntime));
  },
);

it.effect(
  "a Bot box launch notice retries through its wake key instead of a second dispatch",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread(botThreadId, {
      botConfig: { enabled: true, muteChildren: false },
    });
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService;
      const keys: Array<string> = [];
      let attempts = 0;
      const flaky = {
        wakeLinkedLaunch: (wake: BotWake) =>
          Effect.suspend(() => {
            attempts += 1;
            keys.push(wake.key);
            return attempts === 1
              ? Effect.fail({ _tag: "BotError" } as never)
              : Effect.succeed(true);
          }),
      };
      const registered = yield* registerBotBoxNotice(leader.id, (launched, environmentId) =>
        deliverLaunchNotice(
          threads,
          leader.id,
          launched.threadId,
          launched.runId,
          "completed",
          environmentId,
          launched.link,
          undefined,
          flaky,
        ).pipe(Effect.orDie),
      );
      expect(registered).toBeDefined();
      yield* registered!(
        {
          threadId: target.threadId,
          projectId: ProjectId.make("project:a"),
          runId: RunId.make("run-1"),
          link: "t3-thread://worker",
        },
        target.environmentId,
      );
      expect(attempts).toBe(2);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBe(keys[1]);
      expect(orchestration.dispatched).toEqual([]);

      let failures = 0;
      const failing = {
        wakeLinkedLaunch: () =>
          Effect.suspend(() => {
            failures += 1;
            return Effect.fail({ _tag: "BotError" } as never);
          }),
      };
      const exit = yield* Effect.exit(
        deliverLaunchNotice(
          threads,
          leader.id,
          target.threadId,
          RunId.make("run-3"),
          "completed",
          target.environmentId,
          "t3-thread://worker-3",
          undefined,
          failing,
        ),
      );
      expect(exit._tag).toBe("Failure");
      expect(failures).toBe(3);
      expect(orchestration.dispatched).toEqual([]);
    }).pipe(provideBots(orchestration), Effect.ensuring(resetBoxRuntime));
  },
);

it.effect.each(["notice", "watch"])(
  "a batch-watched box worker that ends on a question wakes its Bot once when the %s arrives first",
  (first: string) => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread(botThreadId, {
      botConfig: { enabled: true, muteChildren: false },
    });
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const threads = yield* ThreadManagementService;
      const asking = {
        ...target,
        threadId: ThreadId.make("batch-question-worker-1"),
        runId: RunId.make("batch-question-run-1"),
      };
      const other = {
        ...target,
        threadId: ThreadId.make("batch-question-worker-2"),
        runId: RunId.make("batch-question-run-2"),
      };
      yield* bots.watchBatch(leader.id, [
        { environmentId: asking.environmentId, threadId: asking.threadId },
        { environmentId: other.environmentId, threadId: other.threadId },
      ]);
      yield* bots.addWatch(leader.id, { ...asking, reason: "launched" });
      yield* bots.addWatch(leader.id, { ...other, reason: "launched" });
      const registered = yield* registerBotBoxNotice(leader.id, (launched, environmentId) =>
        deliverLaunchNotice(
          threads,
          leader.id,
          launched.threadId,
          launched.runId,
          "completed",
          environmentId,
          launched.link,
          undefined,
          bots,
        ).pipe(Effect.orDie),
      );
      expect(registered).toBeDefined();
      const notice = registered!(
        {
          threadId: asking.threadId,
          projectId: ProjectId.make("project:a"),
          runId: asking.runId,
          link: "t3-thread://batch-question-worker-1",
        },
        asking.environmentId,
      );
      const askingRun = {
        ...run(asking.runId, 1, "completed", "2026-12-14T08:00:00.000Z"),
        nukoReplyOrigin: "watcher" as const,
        nukoReplyAsks: true,
      };
      const question = worker([askingRun], {
        latestRunId: asking.runId,
        activeRunId: null,
        pendingBackgroundTasks: [],
      });
      const watch = followLinkedWorker(
        { readThread: () => Effect.succeed(question) },
        bots,
        scope,
        leader.id,
        asking,
      );
      if (first === "notice") {
        yield* notice;
        yield* watch;
      } else {
        yield* watch;
        yield* notice;
      }
      expect(orchestration.sent).toHaveLength(1);
      expect(orchestration.dispatched).toEqual([]);
      expect(yield* bots.watches(leader.id)).toHaveLength(1);

      const done = worker([run(other.runId, 1, "completed", "2026-12-14T08:00:01.000Z")], {
        latestRunId: other.runId,
        activeRunId: null,
        pendingBackgroundTasks: [],
      });
      yield* followLinkedWorker(
        { readThread: () => Effect.succeed(done) },
        bots,
        scope,
        leader.id,
        other,
      );
      expect(orchestration.sent).toHaveLength(2);
      expect(orchestration.sent[1]?.text).toContain("Linked worker's turn completed");
      expect(yield* bots.watches(leader.id)).toEqual([]);
    }).pipe(provideBots(orchestration), Effect.ensuring(resetBoxRuntime));
  },
);

it.effect(
  "a question found after a Bot box completion notice went out releases no other batch",
  () => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread(botThreadId, {
      botConfig: { enabled: true, muteChildren: false },
    });
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const threads = yield* ThreadManagementService;
      const asking = {
        ...target,
        threadId: ThreadId.make("sent-question-worker"),
        runId: RunId.make("sent-question-run"),
      };
      const held = {
        ...target,
        threadId: ThreadId.make("sent-question-held"),
        runId: RunId.make("sent-question-held-run"),
      };
      const last = {
        ...target,
        threadId: ThreadId.make("sent-question-last"),
        runId: RunId.make("sent-question-last-run"),
      };
      const completed = (runId: RunId, at: string) =>
        worker([run(runId, 1, "completed", at)], {
          latestRunId: runId,
          activeRunId: null,
          pendingBackgroundTasks: [],
        });
      const follow = (watched: typeof asking, read: ReturnType<typeof worker>) =>
        followLinkedWorker(
          { readThread: () => Effect.succeed(read) },
          bots,
          scope,
          leader.id,
          watched,
        );
      yield* bots.addWatch(leader.id, { ...asking, reason: "launched" });
      const registered = yield* registerBotBoxNotice(leader.id, (launched, environmentId) =>
        deliverLaunchNotice(
          threads,
          leader.id,
          launched.threadId,
          launched.runId,
          "completed",
          environmentId,
          launched.link,
          undefined,
          bots,
        ).pipe(Effect.orDie),
      );
      expect(registered).toBeDefined();
      yield* registered!(
        {
          threadId: asking.threadId,
          projectId: ProjectId.make("project:a"),
          runId: asking.runId,
          link: "t3-thread://sent-question-worker",
        },
        asking.environmentId,
      );
      expect(orchestration.sent).toHaveLength(1);
      expect(orchestration.sent[0]?.text).toContain(`t3_thread_read threadId ${asking.threadId}`);

      yield* bots.watchBatch(leader.id, [
        { environmentId: held.environmentId, threadId: held.threadId },
        { environmentId: last.environmentId, threadId: last.threadId },
      ]);
      yield* bots.addWatch(leader.id, { ...held, reason: "launched" });
      yield* bots.addWatch(leader.id, { ...last, reason: "launched" });
      yield* follow(held, completed(held.runId, "2026-12-14T08:00:01.000Z"));
      expect(orchestration.sent).toHaveLength(1);

      const askingRun = {
        ...run(asking.runId, 1, "completed", "2026-12-14T08:00:00.000Z"),
        nukoReplyOrigin: "watcher" as const,
        nukoReplyAsks: true,
      };
      const question = worker([askingRun], {
        latestRunId: asking.runId,
        activeRunId: null,
        pendingBackgroundTasks: [],
      });
      yield* follow(asking, question);
      expect(orchestration.sent).toHaveLength(1);
      expect(orchestration.dispatched).toEqual([]);
      expect(
        (yield* bots.watches(leader.id)).map((watch) => "threadId" in watch && watch.threadId),
      ).toEqual([last.threadId]);

      yield* follow(last, completed(last.runId, "2026-12-14T08:00:02.000Z"));
      expect(orchestration.sent).toHaveLength(2);
      expect(orchestration.sent[1]?.text).toContain(held.threadId);
      expect(orchestration.sent[1]?.text).toContain(last.threadId);
      expect(yield* bots.watches(leader.id)).toEqual([]);
    }).pipe(provideBots(orchestration), Effect.ensuring(resetBoxRuntime));
  },
);

it.effect.each(["notice", "settlement"])(
  "a Bot's local grouped worker launched with notifyOnCompletion wakes it once when the %s arrives first",
  (first: string) => {
    const orchestration = makeOrchestration();
    const leader = orchestration.addThread(botThreadId, {
      botConfig: { enabled: true, muteChildren: false },
    });
    const local = orchestration.addThread("local-notice-worker", {
      groupedUnderThreadId: leader.id,
    });
    return Effect.gen(function* () {
      const bots = yield* BotService;
      const threads = yield* ThreadManagementService;
      const settled = yield* completeFixtureMilestone("local-notice", local.id);
      if (settled.type !== "thread.run_settled") return yield* Effect.die("expected a settlement");
      const notice = deliverLaunchNotice(
        threads,
        leader.id,
        local.id,
        settled.runId,
        "completed",
        undefined,
        "t3-thread://local-notice-worker",
        undefined,
        bots,
        settled.runId,
      );
      const settlement = bots.handleMilestone(settled);
      if (first === "notice") {
        yield* notice;
        yield* settlement;
      } else {
        yield* settlement;
        yield* notice;
      }
      expect(orchestration.sent.map((message) => message.threadId)).toEqual([leader.id]);
      expect(orchestration.dispatched).toEqual([]);
    }).pipe(provideBots(orchestration));
  },
);
