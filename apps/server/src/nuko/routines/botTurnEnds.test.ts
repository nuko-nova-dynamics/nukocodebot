import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { ensureBotChatTables } from "../botChat/store.ts";
import { ensureOpenWorkTable } from "../openWork/openWorkStore.ts";
import { ensureRsiTables } from "../rsi/store.ts";
import * as RoutineService from "./RoutineService.ts";
import { routineOf, run, services } from "./RoutineService.testkit.ts";
import { botId, makeRoutineWorld } from "./RoutineTestkit.ts";

type World = ReturnType<typeof makeRoutineWorld>;
type End = "completed" | "failed" | "interrupted" | "cancelled";

const FINDING = "Line 1: the release worker waits on a decision.";

const settle = (threadId: ThreadId, runId: RunId, outcome: End) =>
  RoutineService.RoutineService.pipe(
    Effect.flatMap((routines) => routines.handleRunSettled({ threadId, runId, outcome })),
  );

const endRoutineRun = (world: World, reply: string) => {
  const worker = world.launched.at(-1)!.threadId!;
  return settle(worker, world.finishRun(worker, "completed", reply).id, "completed");
};

const startTurnOnWake = (world: World) => {
  const wake = world.messages.get(botId)!.at(-1)!;
  const runs = world.runs.get(botId) ?? [];
  world.runs.set(botId, runs);
  const turn = { ...world.startReportRun(botId, { kind: "system" }), userMessageId: wake.id };
  runs[runs.length - 1] = turn;
  return turn;
};

const endBotTurn = (world: World, status: End) =>
  Effect.gen(function* () {
    const turn = world.finishRun(botId, status, null);
    turn.completedAt = yield* DateTime.now;
    yield* settle(botId, turn.id, status);
    return turn;
  });

const goOnAfterRestart = (world: World, cut: { readonly id: RunId }) => {
  const next = world.startReportRun(botId, { kind: "system" });
  next.restartContinuationOfRunId = cut.id;
  return next;
};

const waitsForOwner = (sql: SqlClient.SqlClient, threadId: string) =>
  Effect.gen(function* () {
    yield* ensureOpenWorkTable(sql);
    yield* ensureBotChatTables(sql);
    const at = DateTime.formatIso(yield* DateTime.now);
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES (${`request:${threadId}`}, ${threadId}, 'node', 'user_input', 'pending', ${at}, '{}')`;
  });

const told = (world: World) => world.sent.filter(({ text }) => text.includes(FINDING)).length;

it.effect.each([
  ["completed", 1],
  ["failed", 2],
  ["never started because its provider did not open", 2],
  ["failed, then its backup model completed it", 1],
  ["was cut by a restart and never went on", 2],
  ["was cut by a restart and failed when it went on", 2],
  ["lost the background work it waited for and failed when it went on", 2],
  ["was stopped before it went on after a restart", 1],
  ["hit a usage limit, and a restart cut its resume before the next one failed", 2],
  ["hit a usage limit, and its resume failed before it started", 2],
] as const)(
  "a heartbeat finding is told again only when the Bot's turn on it came to nothing: it %s",
  ([how, times]) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const heartbeat = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: heartbeat.task.id });
        yield* endRoutineRun(world, FINDING);
        assert.strictEqual(told(world), 1);

        const turn = startTurnOnWake(world);
        if (how === "completed" || how === "failed") yield* endBotTurn(world, how);
        else if (how === "never started because its provider did not open") {
          turn.startedAt = null;
          world.finishRun(botId, "failed", null).completedAt = yield* DateTime.now;
          yield* world.domainEventsStarted;
          yield* world.deliverDomainEvent({
            type: "run.updated",
            threadId: botId,
            payload: turn,
          } as never);
          yield* SlowClock.adjust("3 minutes");
        } else if (how === "failed, then its backup model completed it") {
          yield* endBotTurn(world, "failed");
          yield* SlowClock.adjust("30 seconds");
          world.startReportRun(botId, { kind: "system" }).manualContinuationOfRunId = turn.id;
          yield* SlowClock.adjust("5 minutes");
          yield* endBotTurn(world, "completed");
        } else if (how.startsWith("hit a usage limit")) {
          const resume = () => {
            const next = world.startReportRun(botId, { kind: "system" });
            next.usageLimitContinuationOfRunId = turn.id;
            return next;
          };
          Object.assign(world.bot, { limitRecovery: { runId: turn.id, autoResume: true } });
          yield* endBotTurn(world, "failed");
          resume().startedAt = null;
          if (how === "hit a usage limit, and its resume failed before it started")
            yield* endBotTurn(world, "failed");
          else {
            yield* endBotTurn(world, "cancelled");
            yield* SlowClock.adjust("3 minutes");
            Object.assign(world.bot, { limitRecovery: null });
            resume();
            yield* endBotTurn(world, "failed");
          }
        } else {
          const release = world.holdRestart(turn.id);
          const lostItsWork =
            how === "lost the background work it waited for and failed when it went on";
          if (lostItsWork)
            turn.restartCancelledBackgroundWork = [
              { kind: "shell", label: "Watch the release", awaited: true },
            ];
          yield* endBotTurn(world, lostItsWork ? "completed" : "cancelled");
          yield* SlowClock.adjust("3 minutes");
          release();
          if (how === "was stopped before it went on after a restart") {
            goOnAfterRestart(world, turn).startedAt = null;
            yield* endBotTurn(world, "cancelled");
          } else if (how !== "was cut by a restart and never went on") {
            goOnAfterRestart(world, turn);
            yield* endBotTurn(world, "failed");
          }
        }
        const { recentRuns } = yield* routineOf(heartbeat.task.id);
        assert.strictEqual(
          recentRuns!.find(({ state }) => state === "settled")!.handled,
          times === 1,
        );

        const launchedBefore = world.launched.length;
        yield* SlowClock.adjust("5 hours");
        if (world.launched.length > launchedBefore) yield* endRoutineRun(world, FINDING);
        assert.strictEqual(told(world), times);
      }),
      Effect.void,
    );
  },
);

it.effect("a Bot turn that fails before its message is marked as sent is not missed", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const { task } = yield* routines.save(
        { botThreadId: botId, title: "Domains", prompt: "Check the domains." },
        { kind: "user" },
      );
      const send = world.sent.push.bind(world.sent);
      world.sent.push = (message) => {
        world.runs.set(botId, [
          {
            id: RunId.make("run:bot"),
            ordinal: 1,
            userMessageId: MessageId.make(message.commandId),
            startedAt: null,
            completedAt: DateTime.makeUnsafe(0),
            status: "failed",
          },
        ]);
        return send(message);
      };
      for (const times of [1, 2]) {
        yield* scheduled.runNow({ id: task.id });
        yield* endRoutineRun(world, FINDING);
        assert.strictEqual(told(world), times);
        yield* SlowClock.adjust("3 minutes");
      }
    }),
    Effect.void,
  );
});

it.effect("each failed turn gives the backup model its own two minutes", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const save = (title: string) =>
        routines.save({ botThreadId: botId, title, prompt: `Check ${title}.` }, { kind: "user" });
      const first = yield* save("Domains");
      const second = yield* save("Invoices");
      const remembers = (id: string) =>
        SqlClient.SqlClient.pipe(
          Effect.flatMap(
            (sql) => sql<{ last_attention_sig: string | null }>`
              SELECT last_attention_sig FROM nuko_routines WHERE task_id = ${id}`,
          ),
          Effect.map(([row]) => row!.last_attention_sig !== null),
        );
      for (const { task } of [first, second]) {
        yield* scheduled.runNow({ id: task.id });
        yield* endRoutineRun(world, FINDING);
        startTurnOnWake(world);
        yield* endBotTurn(world, "failed");
        yield* SlowClock.adjust("119 seconds");
      }
      yield* SlowClock.adjust("1 second");
      assert.isFalse(yield* remembers(first.task.id));
      assert.isTrue(yield* remembers(second.task.id));
      yield* SlowClock.adjust("2 minutes");
      assert.isFalse(yield* remembers(second.task.id));
    }),
    Effect.void,
  );
});

it.effect("a failed turn on an older finding makes only that one count as untold", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      const { task } = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "user" },
      );
      yield* scheduled.runNow({ id: task.id });
      yield* endRoutineRun(world, FINDING);
      startTurnOnWake(world);
      yield* endBotTurn(world, "failed");
      yield* waitsForOwner(sql, botId);
      yield* SlowClock.adjust("90 seconds");
      yield* scheduled.runNow({ id: task.id });
      yield* endRoutineRun(world, "The release is broken.");
      assert.include(world.sent.at(-1)!.text, "no open card shows it");
      yield* SlowClock.adjust("3 minutes");
      const [routine] = yield* sql<{
        last_heartbeat_hash: string | null;
        last_attention_sig: string | null;
      }>`
        SELECT last_heartbeat_hash, last_attention_sig FROM nuko_routines
        WHERE task_id = ${task.id}`;
      assert.isNotNull(routine!.last_heartbeat_hash);
      assert.isNull(routine!.last_attention_sig);
    }),
    Effect.void,
  );
});

it.effect(
  "news for the owner is raised again when the Bot's turn on it failed, and only that",
  () => {
    const world = makeRoutineWorld();
    const ana = ThreadId.make("thread:ana");
    world.addThread(ana, { title: "Ana", botConfig: { enabled: true, muteChildren: false } });
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const { task } = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "user" },
        );
        world.bot.botConfig = { enabled: true, muteChildren: false, chief: true };
        const heartbeat = Effect.gen(function* () {
          yield* scheduled.runNow({ id: task.id });
          yield* endRoutineRun(world, FINDING);
          const { text } = world.sent.at(-1)!;
          return [`"${world.bot.title}" waits`, '"Ana" waits'].map((news) => text.includes(news));
        });
        const botTurn = (end: End) => {
          startTurnOnWake(world);
          return endBotTurn(world, end);
        };
        yield* waitsForOwner(sql, botId);
        yield* SlowClock.adjust("2 minutes");
        assert.deepStrictEqual(yield* heartbeat, [true, false]);
        yield* botTurn("failed");
        yield* waitsForOwner(sql, ana);
        yield* SlowClock.adjust("90 seconds");
        assert.deepStrictEqual(yield* heartbeat, [false, true]);
        yield* botTurn("completed");
        yield* SlowClock.adjust("3 minutes");
        assert.deepStrictEqual(yield* heartbeat, [true, false]);
        yield* botTurn("failed");
        yield* SlowClock.adjust("3 minutes");
        assert.deepStrictEqual(yield* heartbeat, [true, false]);
        yield* botTurn("completed");
        yield* SlowClock.adjust("3 minutes");
        assert.deepStrictEqual(yield* heartbeat, [false, false]);
      }),
      Effect.void,
    );
  },
);

it.effect("a finding the Bot could not deal with is not hidden by an unchanged pre-check", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      const { task } = yield* routines.save(
        { botThreadId: botId, title: "Domains", prompt: "Check the domains." },
        { kind: "user" },
      );
      yield* scheduled.runNow({ id: task.id });
      yield* endRoutineRun(world, FINDING);
      yield* ensureRsiTables(sql);
      yield* sql`
        INSERT INTO nuko_rsi_routine_precheck_bindings
          (task_id, bot_thread_id, pre_check_recipe_id, enabled, last_snapshot_hash,
           created_at, updated_at)
        VALUES (${task.id}, ${botId}, 'recipe', 0, 'unchanged', '2026-01-01', '2026-01-01')
      `;
      startTurnOnWake(world);
      yield* endBotTurn(world, "failed");
      yield* SlowClock.adjust("3 minutes");
      const [binding] = yield* sql<{ last_snapshot_hash: string | null }>`
        SELECT last_snapshot_hash FROM nuko_rsi_routine_precheck_bindings`;
      assert.isNull(binding!.last_snapshot_hash);
    }),
    Effect.void,
  );
});

it.effect.each(["cancelled", "interrupted"] as const)(
  "a result counts as handled once the Bot's turn that a restart cut has gone on and ended: %s",
  (status) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Invoices", prompt: "Check the invoices." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        yield* endRoutineRun(world, "NEEDS OWNER NOW\nInvoice 7 is overdue.");
        const handled = routineOf(routine.task.id).pipe(
          Effect.map(({ recentRuns }) => recentRuns![0]!.handled),
        );

        const cut = startTurnOnWake(world);
        const release = world.holdRestart(cut.id);
        yield* endBotTurn(world, status);
        assert.isFalse(yield* handled, "the turn is about to go on");

        goOnAfterRestart(world, cut);
        release();
        yield* settle(botId, cut.id, status);
        assert.isFalse(yield* handled, "the turn goes on");

        yield* endBotTurn(world, "completed");
        assert.isTrue(yield* handled);
      }),
    );
  },
);
