import { makeWorkerReplyCursor } from "./workerReplyPeerCompat.ts";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ThreadId,
  RunId,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";
import { assert, expect, it } from "@effect/vitest";
import { SqlClient } from "effect/sql/SqlClient";

import { BotService, type BotWake } from "../bots/BotService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import { nextReadRetry } from "./linkedWorkerRetry.ts";
import {
  followLinkedWorker,
  linkedReadEnded,
  makeLinkedRepairState,
  makeLinkedWatchCursors,
  repairLinkedItems,
} from "./linkedWorkerWatches.ts";
import { OPEN_WORK_THRESHOLDS } from "./openWork/thresholds.ts";
import { makeWorkerStallTracker, WORKER_STALL_THRESHOLD_MS } from "./workerStallWatch.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { makeLinkedCancelAudit, type SuppressedLinkedCancel } from "./linkedCancelAudit.ts";

const botThreadId = ThreadId.make("bot");
const target = { environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("worker") };
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("home"),
  requestNamespace: "linked-worker-test",
  client: undefined,
  thread: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const snapshot = (status: string, items: ReadonlyArray<object> = [], pendingRequestCount = 0) =>
  ({
    thread: { latestRunId: "run", pendingRequestCount },
    recentRuns: [{ runId: "run", status, ordinal: 2 }],
    items,
    hasMore: false,
    nextPosition: null,
  }) as unknown as OrchestratorMcpThreadReadResult;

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

const firstRun = RunId.make("run-1");
const followed = { ...target, runId: firstRun };
const run = (
  runId: string,
  ordinal: number,
  status: string,
  completedAt: string | null = null,
) => ({
  runId,
  ordinal,
  status,
  completedAt,
});
const worker = (
  runs: ReadonlyArray<ReturnType<typeof run>>,
  thread: Record<string, unknown>,
): OrchestratorMcpThreadReadResult =>
  ({
    thread: { title: "Audit", pendingRequestCount: 0, ...thread },
    recentRuns: runs,
    items: [],
    hasMore: false,
    nextPosition: null,
  }) as unknown as OrchestratorMcpThreadReadResult;

const following = () => {
  const wakes: BotWake[] = [];
  const ended: string[] = [];
  const follow = (reply: OrchestratorMcpThreadReadResult) =>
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
      followed,
      0,
      {
        linkedRead: () => Effect.void,
        linkedEnded: (input) =>
          Effect.sync(() => {
            ended.push(input.outcome);
          }),
      },
    );
  return { wakes, ended, follow };
};

it.effect("keeps following a worker whose turn ended with background work open", () =>
  Effect.gen(function* () {
    const { wakes, ended, follow } = following();
    yield* follow(
      worker([run("run-1", 1, "completed")], {
        latestRunId: "run-1",
        activeRunId: null,
        pendingBackgroundTasks: [{ taskId: "agent-1", kind: "subagent" }],
      }),
    );
    // A finished background task starts a run by itself.
    yield* follow(
      worker([run("run-2", 2, "running"), run("run-1", 1, "completed")], {
        latestRunId: "run-2",
        activeRunId: "run-2",
        pendingBackgroundTasks: [],
      }),
    );
    expect(wakes).toEqual([]);
    expect(ended).toEqual([]);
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

it.effect("a restart's cancelled runs wake nothing while recovery continues the work", () =>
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
  }),
);

it.effect("observes only superseded cancellations without changing linked wakes or cursors", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const audit = makeLinkedCancelAudit(sql);
    const auditRows = sql<{ id: string }>`SELECT cancelled_run_id AS id
      FROM nuko_linked_cancel_audit ORDER BY cancelled_run_id`;
    const decisions = new Map<RunId, SuppressedLinkedCancel>();
    const checked = { ordinal: 0 };
    const stallTracker = makeWorkerStallTracker();
    const wakes: BotWake[] = [];
    const reads: Array<readonly [number | undefined, number | undefined]> = [];
    let position = 0;
    let watchExists = true;
    const follow = (snapshot: OrchestratorMcpThreadReadResult, nextPosition: number) =>
      Effect.gen(function* () {
        expect(watchExists).toBe(true);
        position = yield* followLinkedWorker(
          {
            readThread: (_scope, _peer, input) => {
              reads.push([input.afterPosition, input.nukoWatchAfter]);
              return Effect.succeed({ ...snapshot, nextPosition });
            },
          },
          {
            wakeLinkedWorker: (wake) =>
              Effect.sync(() => {
                wakes.push(wake);
                if (wake.ends.length > 0) watchExists = false;
              }),
          },
          scope,
          botThreadId,
          followed,
          position,
          undefined,
          undefined,
          checked,
          undefined,
          stallTracker,
          (batch) => {
            for (const decision of batch) decisions.set(decision.cancelledRunId, decision);
            audit.offer(batch);
          },
        );
      });
    const at = "1970-01-01T00:00:00.000Z";
    const cancelled2 = run("run-2", 2, "cancelled", at);
    const earlier = run("run-1", 1, "completed", at);
    const thread = { activeRunId: null, pendingBackgroundTasks: [] };
    yield* follow(worker([cancelled2, earlier], { ...thread, latestRunId: "run-2" }), 11);
    expect(decisions.size).toBe(0);
    expect(wakes).toEqual([]);
    expect(checked.ordinal).toBe(2);
    yield* audit.flush;
    expect(yield* auditRows).toEqual([]);
    yield* sql`CREATE TRIGGER fixture_fail_cancel_audit BEFORE INSERT ON nuko_linked_cancel_audit
      BEGIN SELECT RAISE(ABORT, 'fixture unavailable'); END`;

    yield* TestClock.adjust("25 seconds");
    const cancelled3 = run("run-3", 3, "cancelled", at);
    const active = { ...run("run-4", 4, "running"), requestedAt: at, startedAt: at };
    const continuing = worker([active, cancelled3, cancelled2, earlier], {
      ...thread,
      latestRunId: "run-4",
      activeRunId: "run-4",
    });
    yield* follow(continuing, 22);
    const duringRecovery = [...decisions.keys()];
    yield* follow(continuing, 22);
    const afterSamePoll = [...decisions.keys()];
    expect(wakes).toEqual([]);
    expect(checked.ordinal).toBe(3);
    yield* audit.flush;
    expect(yield* auditRows).toEqual([]);

    yield* follow(
      worker([run("run-4", 4, "completed", at), cancelled3, cancelled2, earlier], {
        ...thread,
        latestRunId: "run-4",
      }),
      33,
    );
    expect(wakes.map(({ key, ends, notification }) => [key, ends, notification.outcome])).toEqual([
      [
        JSON.stringify([target.environmentId, target.threadId, botThreadId, "run:run-4"]),
        [followed],
        "completed",
      ],
    ]);
    expect(reads).toEqual([
      [0, 0],
      [11, 2],
      [22, 3],
      [22, 3],
    ]);
    expect([position, checked.ordinal]).toEqual([33, 4]);
    expect(watchExists).toBe(false);
    expect([duringRecovery, afterSamePoll]).toEqual([
      ["run-2", "run-3"],
      ["run-2", "run-3"],
    ]);
    expect([...decisions.values()]).toEqual(
      ["run-2", "run-3"].map((cancelledRunId) => ({
        botThreadId,
        ...target,
        cancelledRunId,
        replacementRunId: "run-4",
        cancelledAtMs: 0,
        reason: "superseded_by_newer_observed_run",
      })),
    );
    // The watch has ended. No retry can come from another peer read.
    yield* audit.flush;
    expect(yield* auditRows).toEqual([]);
    yield* sql`DROP TRIGGER fixture_fail_cancel_audit`;
    yield* audit.flush;
    expect(yield* auditRows).toEqual([{ id: "run-2" }, { id: "run-3" }]);
    audit.offer([...decisions.values()]);
    yield* audit.flush;
    expect(yield* auditRows).toEqual([{ id: "run-2" }, { id: "run-3" }]);
    expect([reads.length, wakes.length, position, checked.ordinal]).toEqual([4, 1, 33, 4]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("follows restart recovery's run on a peer that does not report background work", () =>
  Effect.gen(function* () {
    const { wakes, ended, follow } = following();
    const cancelled = run("run-1", 1, "cancelled", "1970-01-01T00:00:00.000Z");
    yield* follow(worker([cancelled], { latestRunId: "run-1", activeRunId: null }));
    yield* TestClock.adjust("2 minutes");
    yield* follow(
      worker([run("run-2", 2, "running"), cancelled], {
        latestRunId: "run-2",
        activeRunId: "run-2",
      }),
    );
    expect(wakes).toEqual([]);
    expect(ended).toEqual([]);
    yield* follow(
      worker([run("run-2", 2, "completed", "1970-01-01T00:05:00.000Z"), cancelled], {
        latestRunId: "run-2",
        activeRunId: null,
      }),
    );
    expect(ended).toEqual(["completed"]);
    expect(wakes.map((wake) => [wake.key.includes("run:run-2"), wake.ends])).toEqual([
      [true, [followed]],
    ]);
  }),
);

it.effect("a cancelled run nothing continues ends the watch once the recovery grace passes", () =>
  Effect.gen(function* () {
    const { wakes, ended, follow } = following();
    const reply = worker(
      [run("run-2", 2, "cancelled", "1970-01-01T00:00:00.000Z"), run("run-1", 1, "completed")],
      { latestRunId: "run-2", activeRunId: null, pendingBackgroundTasks: [] },
    );
    yield* follow(reply);
    expect(wakes).toEqual([]);
    yield* TestClock.adjust("91 seconds");
    yield* follow(reply);
    expect(ended).toEqual(["cancelled"]);
    expect(wakes.map((wake) => wake.notification.summary)).toEqual([
      "Linked worker's turn cancelled",
    ]);
  }),
);

it.effect("ends at the watched run for a peer that does not report background work", () =>
  Effect.gen(function* () {
    const { wakes, ended, follow } = following();
    yield* follow(
      worker([run("run-2", 2, "running"), run("run-1", 1, "completed")], {
        latestRunId: "run-2",
        activeRunId: "run-2",
      }),
    );
    expect(ended).toEqual(["completed"]);
    expect(wakes.map((wake) => [wake.key.includes("run:run-1"), wake.ends])).toEqual([
      [true, [followed]],
    ]);
  }),
);

it.effect("reports the end once after more than 50 runs since the watched run", () =>
  Effect.gen(function* () {
    const { wakes, ended, follow } = following();
    // The peer returns the 50 newest runs, so run-1 is no longer among them.
    const runs = (latestStatus: string) =>
      Array.from({ length: 50 }, (_, i) =>
        run(`run-${52 - i}`, 52 - i, i === 0 ? latestStatus : "completed"),
      );
    yield* follow(
      worker(runs("running"), {
        latestRunId: "run-52",
        activeRunId: "run-52",
        pendingBackgroundTasks: [],
      }),
    );
    expect(ended).toEqual([]);
    yield* follow(
      worker(runs("completed"), {
        latestRunId: "run-52",
        activeRunId: null,
        pendingBackgroundTasks: [],
      }),
    );
    expect(ended).toEqual(["completed"]);
    expect(wakes.map((wake) => [wake.key.includes("run:run-52"), wake.ends])).toEqual([
      [true, [followed]],
    ]);
  }),
);

const endedItem = (environmentId: EnvironmentId, id = `item-${environmentId}`) => ({
  id,
  round: 1,
  botThreadId,
  environmentId,
  threadId: target.threadId,
  runId: firstRun,
  endedRunId: firstRun,
  endedAtMs: 0,
});

const repairing = (
  items: ReadonlyArray<ReturnType<typeof endedItem>>,
  reply: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>,
) => {
  const reads: string[] = [];
  const resumed: string[] = [];
  const watched: unknown[] = [];
  const watches = new Map<ThreadId, ReadonlyArray<never>>();
  const watch = { result: Effect.succeed([]) as Effect.Effect<ReadonlyArray<never>> };
  const pass = (state = makeLinkedRepairState()) =>
    repairLinkedItems(
      {
        readThread: (_scope, environmentId) =>
          Effect.suspend(() => {
            reads.push(environmentId);
            return reply(environmentId);
          }),
      },
      {
        isBot: () => Effect.succeed(true),
        linkedWatches: Effect.succeed(watches),
        addWatch: (_bot, added) =>
          watch.result.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                watched.push(added);
                watches.set(botThreadId, [{ ...added, addedAt: "" }] as never);
              }),
            ),
          ),
      },
      {
        linkedEndedItems: Effect.sync(() => items.filter((item) => !resumed.includes(item.id))),
        linkedLiveItems: Effect.sync(() => items.filter((item) => resumed.includes(item.id))),
        linkedResumed: (input) =>
          Effect.sync(() => {
            resumed.push(input.id);
            return true;
          }),
      },
      () => Effect.succeed(scope),
      state,
    );
  return { reads, resumed, watched, watch, pass };
};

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

it.effect("gives a reopened item its watch on the next pass after a restart in between", () =>
  Effect.gen(function* () {
    const { resumed, watched, watch, pass } = repairing([endedItem(target.environmentId)], () =>
      Effect.succeed(
        worker([run("run-2", 2, "running")], {
          latestRunId: "run-2",
          activeRunId: "run-2",
          pendingBackgroundTasks: [],
        }),
      ),
    );
    watch.result = Effect.die("server stopped");
    expect(Exit.isFailure(yield* Effect.exit(pass()))).toBe(true);
    expect([resumed, watched]).toEqual([["item-remote"], []]);
    // After the restart: the item is running, so the pass gives it its watch.
    watch.result = Effect.succeed([]);
    yield* pass();
    yield* pass();
    expect(resumed).toEqual(["item-remote"]);
    expect(watched).toEqual([{ ...followed, reason: "launched" }]);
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

it.effect("keeps a linked watch's read position when the Bot service replaces the watch", () =>
  Effect.gen(function* () {
    const positions: Array<number | undefined> = [];
    const forwarding = {
      readThread: (
        _scope: unknown,
        _peer: unknown,
        input: { readonly afterPosition?: number | undefined },
      ) => {
        positions.push(input.afterPosition);
        return Effect.succeed({ ...snapshot("running"), nextPosition: 42 });
      },
    };
    const cursors = makeLinkedWatchCursors();
    const follow = (watch: typeof target) =>
      followLinkedWorker(
        forwarding,
        { wakeLinkedWorker: () => Effect.void },
        scope,
        botThreadId,
        watch,
        cursors.position(botThreadId, watch),
      ).pipe(
        Effect.tap((position) =>
          Effect.sync(() => cursors.setPosition(botThreadId, watch, position)),
        ),
      );
    const watch = { ...target, addedAt: "2026-12-03T10:00:00.000Z" };
    yield* follow(watch);
    // A reachability note saves the watch list again, with a new object for this watch.
    const replaced = { ...watch, unreachableSince: 1 };
    cursors.keepOnly([[botThreadId, replaced]]);
    yield* follow(replaced);
    assert.deepStrictEqual(positions, [0, 42]);
    cursors.keepOnly([]);
    assert.isUndefined(cursors.position(botThreadId, replaced), "a removed watch drops its cursor");
  }),
);

it.effect("an old peer gets one cursor probe per hour across its watches", () =>
  Effect.gen(function* () {
    const attempts: boolean[] = [];
    let upgraded = false;
    const readCursor = makeWorkerReplyCursor();
    const forwarding = {
      readThread: (
        _scope: unknown,
        _peer: unknown,
        input: { readonly nukoWatchAfter?: number | undefined },
      ) => {
        const cursor = input.nukoWatchAfter !== undefined;
        attempts.push(cursor);
        return cursor && !upgraded
          ? Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "Invalid parameters for tool 't3_thread_read': Unknown argument \"nukoWatchAfter\". Accepted arguments: threadId.",
              }),
            )
          : Effect.succeed(snapshot("running"));
      },
    };
    const follow = (threadId: ThreadId) =>
      followLinkedWorker(
        forwarding,
        { wakeLinkedWorker: () => Effect.void },
        scope,
        botThreadId,
        { ...target, threadId },
        0,
        undefined,
        undefined,
        undefined,
        readCursor,
      );
    yield* Effect.all([follow(target.threadId), follow(ThreadId.make("second"))], {
      concurrency: 2,
    });
    expect(attempts).toEqual([true, false, false]);
    yield* TestClock.adjust("59 minutes");
    yield* follow(target.threadId);
    expect(attempts.at(-1)).toBe(false);
    upgraded = true;
    yield* TestClock.adjust("1 minute");
    yield* follow(target.threadId);
    expect(attempts.at(-1)).toBe(true);
  }),
);

it.effect("wakes the Bot once when a watched linked worker's active run goes quiet", () =>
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
    const runningWithFind = {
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
          requestedAt: "2026-12-05T04:23:00.000Z",
          startedAt: "2026-12-05T04:23:00.000Z",
          completedAt: null,
        },
      ],
      items: [
        {
          itemId: "item-find",
          type: "command_execution",
          visibility: "local",
          status: "running",
          title: "$ find / -name foo",
          position: 1,
          updatedAt: "2026-12-05T05:40:00.000Z",
        },
      ],
      hasMore: false,
      nextPosition: 1,
    } as unknown as OrchestratorMcpThreadReadResult;
    const quietRead = {
      ...runningWithFind,
      items: [],
      nextPosition: null,
    } as unknown as OrchestratorMcpThreadReadResult;

    const watched = { ...target, runId: RunId.make("run-4") };
    const stallTracker = makeWorkerStallTracker();
    const pos = yield* followLinkedWorker(
      { readThread: () => Effect.succeed(runningWithFind) },
      bots,
      scope,
      botThreadId,
      watched,
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      stallTracker,
    );
    expect(wakes).toHaveLength(0);
    yield* TestClock.adjust(WORKER_STALL_THRESHOLD_MS + 60_000);
    yield* followLinkedWorker(
      { readThread: () => Effect.succeed(quietRead) },
      bots,
      scope,
      botThreadId,
      watched,
      pos,
      undefined,
      undefined,
      undefined,
      undefined,
      stallTracker,
    );
    // Repeated quiet polls do not repeat the stall alert.
    yield* TestClock.adjust("5 minutes");
    yield* followLinkedWorker(
      { readThread: () => Effect.succeed(quietRead) },
      bots,
      scope,
      botThreadId,
      watched,
      pos,
      undefined,
      undefined,
      undefined,
      undefined,
      stallTracker,
    );
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.text).toContain("looks stalled");
    expect(wakes[0]?.text).toContain("2026-12-05T05:40:00.000Z");
    expect(wakes[0]?.text).toContain("find");
    expect(wakes[0]?.urgent).toBe(true);
    expect(wakes[0]?.ends).toEqual([]);
  }),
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

      // Streaming tool output updates nukoLastActivityAt every 10 minutes: no stall alert.
      yield* poll({
        ...base,
        thread: {
          ...base.thread,
          nukoLastActivityAt: "2026-12-05T05:40:00.000Z",
          nukoLastItem: {
            type: "command_execution",
            status: "running",
            summary: "$ vp test",
            updatedAt: "2026-12-05T05:40:00.000Z",
          },
        },
      });
      yield* TestClock.adjust("10 minutes");
      yield* poll({
        ...base,
        thread: {
          ...base.thread,
          nukoLastActivityAt: "2026-12-05T05:50:00.000Z",
          nukoLastItem: {
            type: "command_execution",
            status: "running",
            summary: "$ vp test",
            updatedAt: "2026-12-05T05:40:00.000Z",
          },
        },
      });
      yield* TestClock.adjust("10 minutes");
      yield* poll({
        ...base,
        thread: {
          ...base.thread,
          nukoLastActivityAt: "2026-12-05T06:00:00.000Z",
          nukoLastItem: {
            type: "command_execution",
            status: "running",
            summary: "$ vp test",
            updatedAt: "2026-12-05T05:40:00.000Z",
          },
        },
      });
      expect(wakes).toHaveLength(0);

      // Awaiting a declared background task for 50 minutes: no 15m or 45m OpenWork stall alert.
      yield* TestClock.adjust("50 minutes");
      yield* poll({
        ...base,
        thread: {
          ...base.thread,
          nukoLastActivityAt: "2026-12-05T06:00:00.000Z",
          nukoAwaitingBackgroundWork: true,
        },
      });
      expect(wakes).toHaveLength(0);
      expect(openWorkTouches.at(-1)).toBe(Date.parse("2026-12-05T06:50:00.000Z"));

      // Resumes from background wait at 06:50; does not false-alarm right away.
      yield* poll({
        ...base,
        thread: {
          ...base.thread,
          nukoLastActivityAt: "2026-12-05T06:00:00.000Z",
          nukoAwaitingBackgroundWork: false,
        },
      });
      expect(wakes).toHaveLength(0);

      // Goes quiet for 15 minutes from 06:50 -> alerts once at 07:05, reporting true last activity 06:00.
      yield* TestClock.adjust(WORKER_STALL_THRESHOLD_MS);
      const stalledAfterWait = {
        ...base,
        thread: {
          ...base.thread,
          nukoLastActivityAt: "2026-12-05T06:00:00.000Z",
          nukoAwaitingBackgroundWork: false,
        },
      };
      yield* poll(stalledAfterWait);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.text).toContain("2026-12-05T06:00:00.000Z");

      // A fresh tracker after restart produces the exact same wake key (durable dedupe).
      yield* poll(stalledAfterWait, makeWorkerStallTracker());
      expect(wakes).toHaveLength(2);
      expect(wakes[1]?.key).toBe(wakes[0]?.key);

      // New activity at 07:10 sends no "resumed" note, then a second 15m quiet stretch alerts once.
      yield* TestClock.adjust("5 minutes");
      yield* poll({
        ...base,
        thread: {
          ...base.thread,
          nukoLastActivityAt: "2026-12-05T07:10:00.000Z",
          nukoLastItem: {
            type: "reasoning",
            status: "running",
            summary: "Checking build logs",
            updatedAt: "2026-12-05T07:10:00.000Z",
          },
        },
      });
      expect(wakes).toHaveLength(2);
      yield* TestClock.adjust(WORKER_STALL_THRESHOLD_MS);
      yield* poll({
        ...base,
        thread: {
          ...base.thread,
          nukoLastActivityAt: "2026-12-05T07:10:00.000Z",
        },
      });
      expect(wakes).toHaveLength(3);
      expect(wakes[2]?.key).not.toBe(wakes[0]?.key);
      expect(wakes[2]?.text).toContain("Checking build logs");
    }),
);
