import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect, it } from "@effect/vitest";
import { BotService, type BotWake } from "../bots/BotService.ts";
import { botLayer, makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { nextReadRetry } from "./linkedWorkerRetry.ts";
import {
  LINKED_WORKER_WATCH_INTERVAL,
  followLinkedWorker,
  layer as linkedWorkersLayer,
  makeLinkedWatchCursors,
  nukoLinkedWorkerOwner,
} from "./linkedWorkerWatches.ts";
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
      expect(wakes[0]?.ends).toEqual([target]);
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

it("backs off failed reads up to five minutes", () => {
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

it.effect("gives an interrupted run 90 seconds to continue before it is the worker's end", () =>
  Effect.gen(function* () {
    const at = "1970-01-01T00:00:00.000Z";
    const stopped = worker([run("run-1", 1, "interrupted", at, at)], {
      latestRunId: "run-1",
      activeRunId: null,
    });
    const continued = following();
    yield* continued.follow(stopped);
    expect(continued.wakes).toEqual([]);
    yield* continued.follow(
      worker([run("run-2", 2, "completed", at, at), run("run-1", 1, "interrupted", at, at)], {
        latestRunId: "run-2",
        activeRunId: null,
      }),
    );
    expect(continued.ended).toEqual(["completed"]);

    const left = following();
    yield* TestClock.adjust("90 seconds");
    yield* left.follow(stopped);
    expect(left.ended).toEqual(["interrupted"]);
    expect(left.wakes.map((wake) => wake.notification.summary)).toEqual([
      "Linked worker's turn interrupted",
    ]);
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
    expect(yield* bots.watches(leader.id)).toMatchObject([{ endedRunId: "run-5" }]);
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
      expect(yield* bots.watches(leader.id)).toMatchObject([{ endedRunId: "run-3" }]);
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
      const cursors = makeLinkedWatchCursors();
      expect(cursors).toBeDefined();
      cursors.setPosition(botThreadId, target, 10);
      cursors.setPosition(botThreadId, target, 5);
      expect(cursors.position(botThreadId, target)).toBe(10);
      cursors.setCompleted(botThreadId, target, { ordinal: 4 });
      cursors.setCompleted(botThreadId, target, { ordinal: 2 });
      expect(cursors.completed(botThreadId, target)).toEqual({ ordinal: 4 });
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

it.effect(
  "followLinkedWatches caches live Bot shells and invalidates immediately on OrchestratorV2 lifecycle events",
  () => {
    const startMs = Date.parse("2026-12-25T02:00:00.000Z");
    const orchestration = makeOrchestration();
    const bot = orchestration.addThread(botThreadId, {
      title: "Nico",
      botConfig: { enabled: true, muteChildren: false },
    }) as unknown as {
      runtimeMode: "auto" | "full-access";
      interactionMode: "default";
      archivedAt: string | null;
    };
    bot.runtimeMode = "auto";
    bot.interactionMode = "default";
    const secondBotId = ThreadId.make("bot-disabling");
    const secondBot = orchestration.addThread(secondBotId, {
      title: "Helper",
      botConfig: { enabled: true, muteChildren: false },
    }) as unknown as {
      runtimeMode: "auto" | "full-access";
      interactionMode: "default";
      botConfig: { readonly enabled: true; readonly muteChildren: boolean } | null;
    };
    secondBot.runtimeMode = "auto";
    secondBot.interactionMode = "default";
    const link: PeerLink = {
      environmentId: target.environmentId,
      label: "Build Box",
      urls: ["https://build-box.example"],
      access: "full-access",
      linkedAt: DateTime.makeUnsafe(startMs),
      expiresAt: DateTime.makeUnsafe(startMs + 30 * 86_400_000),
      lastReachedAt: null,
      lastError: null,
    };
    let shellReads = 0;
    let peerThreadReads = 0;
    const syncedRosters: Array<
      ReadonlyArray<{ readonly threadId: string; readonly runtimeMode: string }>
    > = [];
    const peerCall = (input: { readonly tool: string; readonly arguments?: unknown }) =>
      Effect.sync(() => {
        if (input.tool === "t3_peer_bot_relay") {
          const botsList = (
            input.arguments as {
              readonly bots?: ReadonlyArray<{
                readonly threadId: string;
                readonly runtimeMode: string;
              }>;
            }
          )?.bots;
          if (botsList !== undefined) syncedRosters.push(botsList);
          return { pending: [] };
        }
        peerThreadReads++;
        return worker([run("run-1", 1, "running", null, "2026-12-25T02:00:00.000Z")], {
          latestRunId: "run-1",
          activeRunId: "run-1",
          pendingRequestCount: 0,
          nukoAwaitingBackgroundWork: true,
        });
      });

    return Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const secondBotEntered = yield* Deferred.make<void>();
      const releaseSecondBot = yield* Deferred.make<void>();
      let interceptSecondBot = true;
      const files = new Map<string, string>();
      const emptyFs = FileSystem.makeNoop({});
      const memoryFs = FileSystem.makeNoop({
        makeDirectory: () => Effect.void,
        readDirectory: () => Effect.succeed([]),
        writeFileString: (path, text) => Effect.sync(() => void files.set(path, text)),
        rename: (from, to) =>
          Effect.sync(() => {
            files.set(to, files.get(from) ?? "");
            files.delete(from);
          }),
        readFileString: (path, encoding) => {
          const text = files.get(path);
          return text === undefined ? emptyFs.readFileString(path, encoding) : Effect.succeed(text);
        },
      });
      const baseLayer = botLayer(orchestration).pipe(
        Layer.provideMerge(ServerConfig.layerTest("/home", "/home/base")),
        Layer.provideMerge(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            SqlitePersistence.layerMemory,
            Layer.succeed(FileSystem.FileSystem, memoryFs),
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(PeerMcpClient.PeerMcpClient, { call: peerCall } as never),
            Layer.succeed(PeerLinks.PeerLinks, {
              disabled: undefined,
              get: () => Effect.succeedSome(link),
            } as never),
            Layer.succeed(Orchestrator.OrchestratorV2, {
              streamReactorEvents: () => Stream.fromQueue(events),
            } as never),
          ),
        ),
      );

      const envLayer = Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.map(ThreadManagement.ThreadManagementService, (threads) => ({
          ...threads,
          getThreadShell: (id: ThreadId) =>
            Effect.gen(function* () {
              shellReads++;
              if (id === secondBotId && interceptSecondBot) {
                interceptSecondBot = false;
                yield* Deferred.succeed(secondBotEntered, undefined);
                yield* Deferred.await(releaseSecondBot);
              }
              return yield* threads.getThreadShell(id);
            }),
        })),
      ).pipe(Layer.provideMerge(baseLayer));

      yield* Effect.gen(function* () {
        const bots = yield* BotService;
        yield* bots.addWatch(botThreadId, {
          ...target,
          runId: RunId.make("run-1"),
          reason: "launched",
        });

        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(secondBotEntered);
        secondBot.botConfig = null;
        yield* Queue.offer(events, {
          type: "thread.metadata-updated",
          payload: { id: secondBotId, botConfig: null },
        } as unknown as OrchestrationV2DomainEvent);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseSecondBot, undefined);
        yield* TestClock.adjust("5 seconds");
        expect(syncedRosters.at(-1)?.map((entry) => entry.threadId)).toEqual([botThreadId]);

        const readsAfterInit = shellReads;
        const peerReadsAfterInit = peerThreadReads;
        yield* TestClock.adjust("5 minutes");
        const peerDelta = peerThreadReads - peerReadsAfterInit;
        expect(peerDelta).toBe(60);
        expect(shellReads - readsAfterInit - peerDelta).toBeLessThanOrEqual(20);
        expect(syncedRosters.at(-1)?.[0]?.runtimeMode).toBe("auto");

        bot.runtimeMode = "full-access";
        yield* Queue.offer(events, {
          type: "thread.runtime-mode-updated",
          payload: { id: botThreadId, botConfig: { enabled: true } },
        } as unknown as OrchestrationV2DomainEvent);
        yield* TestClock.adjust("5 seconds");
        expect(syncedRosters.at(-1)?.[0]?.runtimeMode).toBe("full-access");

        bot.archivedAt = "2026-12-25T02:06:00.000Z";
        yield* Queue.offer(events, {
          type: "thread.archived",
          payload: { id: botThreadId, botConfig: { enabled: true } },
        } as unknown as OrchestrationV2DomainEvent);
        yield* TestClock.adjust("5 seconds");
        expect(yield* bots.watches(botThreadId)).toEqual([]);
      }).pipe(Effect.provide(linkedWorkersLayer.pipe(Layer.provideMerge(envLayer))), Effect.scoped);
    });
  },
);
