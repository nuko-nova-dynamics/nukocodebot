import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { OrchestratorProjectionError } from "../../orchestration-v2/Orchestrator.ts";
import { stillRunning } from "./keptEvents.ts";
import { run, services } from "./RoutineService.testkit.ts";
import { botId, makeRoutineWorld } from "./RoutineTestkit.ts";

type World = ReturnType<typeof makeRoutineWorld>;

const HOURLY = { type: "interval", everyMs: 60 * 60_000 } as const;

const startWorker = (world: World) =>
  Effect.gen(function* () {
    const { routines } = yield* services;
    yield* routines.save(
      {
        botThreadId: botId,
        title: "Reply to reviews",
        prompt: "Answer every open review comment.",
        schedule: HOURLY,
      },
      { kind: "user" },
    );
    yield* SlowClock.adjust("61 minutes");
    assert.lengthOf(world.launched, 1);
    return world.launched[0]!.threadId!;
  });

const endTurn = (world: World, worker: ThreadId, outcome: "completed" | "cancelled") =>
  Effect.gen(function* () {
    const { routines } = yield* services;
    const { id } = world.finishRun(worker, outcome, null);
    yield* routines.handleRunSettled({ threadId: worker, runId: id, outcome });
    return id;
  });

const leaveCommand = (world: World, worker: ThreadId, awaited: boolean) => {
  world.threads.get(worker)!.pendingBackgroundTasks = [
    { taskId: "ci", kind: "command", ...(awaited ? { awaited } : {}) },
  ];
};

it.effect.each([
  ["goes on after a restart", 1],
  ["goes on after a restart while a queued message was taken back", 1],
  ["is about to go on after a restart", 1],
  ["failed to go on after a restart and is about to try again", 1],
  ["waits for its background command", 1],
  ["left a server running that it does not wait for", 2],
  ["waits for its background command, but was archived", 2],
  ["was deleted while it worked", 2],
] as const)("the next slot of a routine whose worker %s leaves %d worker(s)", ([how, workers]) => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const worker = yield* startWorker(world);
      if (
        how === "goes on after a restart" ||
        how === "goes on after a restart while a queued message was taken back"
      ) {
        const cut = world.finishRun(worker, "cancelled", null);
        world.startReportRun(worker, { kind: "system" }).restartContinuationOfRunId = cut.id;
        if (how !== "goes on after a restart") {
          world.startReportRun(worker, { kind: "system" }).startedAt = null;
          world.finishRun(worker, "cancelled", null);
        }
      } else if (how === "failed to go on after a restart and is about to try again") {
        const cut = world.finishRun(worker, "cancelled", null);
        world.failContinuationStart(worker, cut, {
          class: "provider_error",
          message: "Provider timed out.",
        });
      } else if (how === "was deleted while it worked") {
        world.threads.delete(worker);
        world.runs.delete(worker);
      } else if (how === "is about to go on after a restart") {
        const cut = world.runs.get(worker)!.at(-1)!;
        world.holdRestart(cut.id);
        yield* endTurn(world, worker, "cancelled");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_effect_outbox
            (effect_id, command_id, thread_id, effect_type, payload_json, status,
             available_at, created_at, updated_at)
          VALUES (${`effect:restart-continuation:${cut.id}`}, 'command:continue', ${worker},
            'provider-runtime.continue',
            ${`{"type":"provider-runtime.continue","sourceRunId":"${cut.id}"}`}, 'pending', '2026-01-01', '2026-01-01', '2026-01-01')
        `;
      } else {
        leaveCommand(world, worker, how !== "left a server running that it does not wait for");
        yield* endTurn(world, worker, "completed");
        if (how === "waits for its background command, but was archived")
          world.threads.get(worker)!.archivedAt = "2026-01-01T00:00:00.000Z";
      }
      yield* SlowClock.adjust("60 minutes");
      assert.lengthOf(world.launched, workers);
    }),
    Effect.void,
  );
});

const answerFor = (
  state: "launching" | "running",
  runs: ReadonlyArray<object>,
  more: { goesOn?: string; startsToWait?: boolean; reportIsComing?: boolean } = {},
) => {
  let pendingBackgroundTasks: ReadonlyArray<object> = [];
  return stillRunning(
    {
      getThreadShell: () =>
        Effect.sync(() => ({ deletedAt: null, archivedAt: null, pendingBackgroundTasks }) as never),
      getThreadRecords: () =>
        Effect.sync(() => {
          if (more.startsToWait === true) pendingBackgroundTasks = [{ awaited: true }];
          return { runs } as never;
        }),
    },
    {
      continuationEnd: (_, runId) =>
        Effect.succeed(
          runId === more.goesOn
            ? { state: "waiting" }
            : { state: "ended", runId, outcome: "completed" },
        ),
      reportTurns: { settled: () => (more.reportIsComing === true ? Effect.void : undefined) },
    },
    {
      threadId: ThreadId.make("worker"),
      messageId: "start",
      state,
      startedAt: "2026-01-01T00:00:00.000Z",
    } as never,
    Date.parse("2026-01-01T00:11:00.000Z"),
  );
};

const turn = (ordinal: number, status: string, endedAt: number) => ({
  id: `run:${ordinal}`,
  ordinal,
  userMessageId: ordinal === 1 ? "start" : `message:${ordinal}`,
  startedAt: DateTime.makeUnsafe(1),
  completedAt: DateTime.makeUnsafe(endedAt),
  status,
});

it.effect.each([
  ["running", true],
  ["completed", false],
] as const)(
  "a worker whose start was never recorded still counts while its turn is %s",
  ([status, works]) =>
    Effect.gen(function* () {
      assert.strictEqual(yield* answerFor("launching", [turn(1, status, 2)]), works);
    }),
);

it.effect("a worker goes on although a newer message ran before the turn a restart cut", () =>
  Effect.gen(function* () {
    const runs = [turn(1, "completed", 2), turn(2, "cancelled", 4), turn(3, "completed", 3)];
    assert.isTrue(yield* answerFor("running", runs, { goesOn: "run:2" }));
    assert.isFalse(yield* answerFor("running", runs));
  }),
);

it.effect.each(["startsToWait", "reportIsComing"] as const)(
  "a worker whose turn just ended still counts: %s",
  (sign) =>
    Effect.gen(function* () {
      const runs = [turn(1, "completed", 2)];
      assert.isTrue(yield* answerFor("running", runs, { [sign]: true }));
    }),
);

it.effect.each([
  ["is gone", null, false],
  ["is there", { deletedAt: null, archivedAt: null }, true],
] as const)(
  "a worker whose turns cannot be read counts only while its thread %s",
  ([, shell, works]) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("worker");
      const answer = yield* stillRunning(
        {
          getThreadShell: () => Effect.succeed(shell as never),
          getThreadRecords: () => Effect.fail(new OrchestratorProjectionError({ threadId })),
        },
        { continuationEnd: () => Effect.succeed({ state: "waiting" }), reportTurns: {} },
        { threadId, messageId: "start", state: "running", startedAt: "2026-01-01" } as never,
        Date.parse("2026-01-01T00:11:00.000Z"),
      );
      assert.strictEqual(answer, works);
    }),
);
