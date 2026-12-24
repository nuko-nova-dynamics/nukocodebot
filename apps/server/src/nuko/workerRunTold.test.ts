import { assert, expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { BotService, TOLD_QUEUED_WAIT_MS, TOLD_WAIT_MS } from "../bots/BotService.ts";
import { setupWorker } from "../bots/BotService.testkit.ts";
import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import { ensureBotWakeBatch, makeBotWakeBatch } from "./botWakeBatch.ts";
import { followLinkedWorker } from "./linkedWorkerWatches.ts";
import { botThreadId, run, scope, target, worker } from "./linkedWorkerWatches.testkit.ts";
import {
  bot,
  botRun,
  iso,
  linkedAt,
  MINUTE,
  openWorkOf,
  provideSql,
  remote,
  sendMessage,
  settled,
  START,
  worker as localWorker,
  workerRun,
  world,
} from "./openWork/OpenWorkService.testkit.ts";
import { OPEN_WORK_THRESHOLDS } from "./openWork/thresholds.ts";
import { workerEndReachedBot, workerEndWakeKey } from "./workerRunTold.ts";

const watched = { ...target, runId: RunId.make("run-1") };
const STARTED = "2026-12-17T09:40:00.000Z";
const ENDED = "2026-12-17T09:48:00.000Z";
const ended = worker([run("run-1", 1, "completed", ENDED, STARTED)], {
  latestRunId: "run-1",
  activeRunId: null,
  pendingBackgroundTasks: [],
});

const saveTask = (status: string, delivery: string | null, completedAt: string | null = null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const payload = JSON.stringify({
      remoteChild: { ...watched, label: "hopper" },
      ...(delivery === null ? {} : { completionDelivery: { state: delivery } }),
      completedAt,
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents (
        subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at,
        payload_json, completion_delivery_state
      ) VALUES (
        'task-1', ${botThreadId}, 'node', 'codex', 'app_owned', ${status}, ${ENDED},
        ${payload}, ${delivery}
      )
      ON CONFLICT (subagent_id) DO UPDATE SET
        status = excluded.status, payload_json = excluded.payload_json,
        completion_delivery_state = excluded.completion_delivery_state
    `;
  });

const saveWorkerMessage = (
  createdAt: string,
  botRunId: string,
  botRun: {
    readonly status: string;
    readonly started: boolean;
    readonly item?: "completed" | "pending" | "cancelled";
  } = { status: "running", started: true, item: "completed" },
  from: { readonly bot: ThreadId; readonly sender: object } = {
    bot: botThreadId,
    sender: { linkedSender: { ...target, title: "Audit" } },
  },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (
        ${botRunId}, ${from.bot}, 7, 'claudeAgent', ${botRun.status}, ${createdAt},
        ${JSON.stringify({ startedAt: botRun.started ? createdAt : null })}
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (
        ${`message:${createdAt}`}, ${from.bot}, ${botRunId}, 'user', 0, ${createdAt},
        ${createdAt}, ${JSON.stringify(from.sender)}
      )
    `;
    if (botRun.item !== undefined) yield* saveMessageItem(createdAt, botRunId, botRun.item);
  });

const saveMessageItem = (createdAt: string, botRunId: string, status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        ${`item:${createdAt}`}, ${botThreadId}, ${botRunId}, 1, 'user_message', ${status},
        ${createdAt}, ${JSON.stringify({ messageId: `message:${createdAt}` })}
      )
      ON CONFLICT (turn_item_id) DO UPDATE SET status = excluded.status
    `;
  });

const startBotRun = (createdAt: string, botRunId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET status = 'running', payload_json = json_set(payload_json, '$.startedAt', ${ENDED})
      WHERE run_id = ${botRunId}
    `;
    yield* saveMessageItem(createdAt, botRunId, "completed");
  });

const followEnded = Effect.gen(function* () {
  const bots = yield* BotService;
  yield* followLinkedWorker(
    { readThread: () => Effect.succeed(ended) },
    bots,
    scope,
    botThreadId,
    watched,
  );
});

const linkedWorld = () => {
  const orchestration = makeOrchestration();
  orchestration.addThread(botThreadId, { botConfig: { enabled: true, muteChildren: false } });
  const watch = Effect.gen(function* () {
    const bots = yield* BotService;
    yield* bots.addWatch(botThreadId, { ...watched, reason: "launched" });
  });
  return {
    orchestration,
    run: <A, E>(test: Effect.Effect<A, E, BotService | SqlClient.SqlClient>) =>
      Effect.andThen(watch, test).pipe(provideBots(orchestration)),
  };
};

const watching = Effect.gen(function* () {
  const bots = yield* BotService;
  return (yield* bots.watches(botThreadId)).some(
    (watch) =>
      "threadId" in watch && watch.threadId === target.threadId && watch.endedRunId === undefined,
  );
});

it.effect(
  "a remote delegate_task's completion that reached the Bot first leaves the watch's end wake out",
  () => {
    const { orchestration, run } = linkedWorld();
    return run(
      Effect.gen(function* () {
        yield* saveTask("completed", "delivered");
        yield* followEnded;
        yield* followEnded;
        expect(orchestration.sent).toHaveLength(0);
        expect(yield* watching).toBe(false);
      }),
    );
  },
);

it.effect("an end the watch sees first waits for the delegated completion and adds no wake", () => {
  const { orchestration, run } = linkedWorld();
  return run(
    Effect.gen(function* () {
      yield* saveTask("running", null);
      yield* followEnded;
      yield* saveTask("completed", "claimed");
      yield* followEnded;
      expect(orchestration.sent).toHaveLength(0);
      expect(yield* watching).toBe(true);
      yield* saveTask("completed", "delivered");
      yield* followEnded;
      expect(orchestration.sent).toHaveLength(0);
      expect(yield* watching).toBe(false);
    }),
  );
});

it.effect("with no other channel, the watch's end wakes the Bot once", () => {
  const { orchestration, run } = linkedWorld();
  return run(
    Effect.gen(function* () {
      yield* followEnded;
      yield* followEnded;
      expect(orchestration.sent).toHaveLength(1);
      expect(orchestration.sent[0]?.text).toContain("turn completed");
    }),
  );
});

it.effect("an end stops waiting for a completion that does not come, and wakes the Bot", () => {
  const { orchestration, run } = linkedWorld();
  return run(
    Effect.gen(function* () {
      yield* saveTask("running", null);
      yield* followEnded;
      expect(orchestration.sent).toHaveLength(0);
      yield* TestClock.adjust(TOLD_WAIT_MS);
      yield* followEnded;
      expect(orchestration.sent).toHaveLength(1);
    }),
  );
});

it.effect("a cancelled delegated completion leaves the watch's end wake to tell the Bot", () => {
  const { orchestration, run } = linkedWorld();
  return run(
    Effect.gen(function* () {
      yield* saveTask("completed", "disposed");
      yield* followEnded;
      expect(orchestration.sent).toHaveLength(1);
    }),
  );
});

it.effect(
  "the worker's message at its run's end is the only wake: the end and the completion stay out",
  () => {
    const { orchestration, run } = linkedWorld();
    return run(
      Effect.gen(function* () {
        yield* saveWorkerMessage("2026-12-17T09:47:50.000Z", "bot-run-7");
        yield* saveTask("completed", "claimed");
        yield* followEnded;
        expect(orchestration.sent).toHaveLength(0);
        expect(orchestration.dispatched).toContainEqual(
          expect.objectContaining({
            type: "delegated_task.completion-delivery.acknowledge",
            taskId: "task-1",
            observedByRunId: "bot-run-7",
          }),
        );
        expect(yield* watching).toBe(false);
      }),
    );
  },
);

it.effect.each([
  { end: "fails", outcome: "failed", answer: "", told: "turn failed" },
  { end: "is stopped", outcome: "interrupted", answer: "", told: "turn interrupted" },
  {
    end: "ends asking",
    outcome: "completed",
    answer: "Should I drop the old table?",
    told: "turn completed",
  },
  { end: "completes", outcome: "completed", answer: "The page is live.", told: undefined },
] as const)(
  "a worker writes to its Bot and $end 10 seconds later: the Bot is told $told",
  ({ outcome, answer, told }) => {
    const { orchestration, worker: local, leader, record } = setupWorker();
    local.pendingBackgroundTasks = [];
    return Effect.gen(function* () {
      const bots = yield* BotService;
      yield* TestClock.setTime(Date.parse(ENDED));
      yield* saveWorkerMessage("2026-12-17T09:47:50.000Z", "bot-run-7", undefined, {
        bot: leader.id,
        sender: { senderThreadId: local.id },
      });
      const event = yield* record(1, leader.id, answer, true, outcome);
      const entry = orchestration.workerRuns.get(event.runId)!;
      entry.run = { ...entry.run, startedAt: DateTime.makeUnsafe(STARTED) };
      yield* bots.handleMilestone(event);
      yield* TestClock.adjust("1 hour");
      yield* bots.flushWakeBatches();
      expect(orchestration.sent.map(({ text }) => text)).toEqual(
        told === undefined ? [] : [expect.stringContaining(told)],
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect("a linked worker's failure after its message counts as told only once it is sent", () => {
  const orchestration = makeOrchestration();
  orchestration.addThread(botThreadId, { botConfig: { enabled: true, muteChildren: false } });
  const failed = worker([run("run-1", 1, "failed", ENDED, STARTED)], {
    latestRunId: "run-1",
    activeRunId: null,
    pendingBackgroundTasks: [],
  });
  return Effect.gen(function* () {
    const bots = yield* BotService;
    const sql = yield* SqlClient.SqlClient;
    const reached = workerEndReachedBot(sql, { botThreadId, local: false, ...watched });
    yield* bots.addWatch(botThreadId, { ...watched, reason: "launched" });
    yield* saveWorkerMessage("2026-12-17T09:47:50.000Z", "bot-run-7");
    yield* followLinkedWorker(
      { readThread: () => Effect.succeed(failed) },
      bots,
      scope,
      botThreadId,
      watched,
    );
    expect(yield* reached).toBe(false);
    yield* TestClock.adjust("1 minute");
    yield* bots.flushWakeBatches();
    expect(orchestration.sent.map(({ text }) => text)).toEqual([
      expect.stringContaining("turn failed"),
    ]);
    expect(yield* reached).toBe(true);
  }).pipe(provideBots(orchestration, 15_000));
});

it.effect("a worker message from earlier in a long run does not stand for its end", () => {
  const { orchestration, run } = linkedWorld();
  return run(
    Effect.gen(function* () {
      yield* saveWorkerMessage("2026-12-17T09:42:00.000Z", "bot-run-7");
      yield* followEnded;
      expect(orchestration.sent).toHaveLength(1);
    }),
  );
});

it.effect("a worker message the Bot never took does not stand for the run's end", () => {
  const { orchestration, run } = linkedWorld();
  return run(
    Effect.gen(function* () {
      yield* saveWorkerMessage("2026-12-17T09:47:50.000Z", "bot-run-7", {
        status: "cancelled",
        started: false,
      });
      yield* saveTask("completed", "claimed");
      yield* TestClock.adjust(TOLD_QUEUED_WAIT_MS);
      yield* followEnded;
      expect(orchestration.dispatched).not.toContainEqual(
        expect.objectContaining({ type: "delegated_task.completion-delivery.acknowledge" }),
      );
    }),
  );
});

it.effect(
  "a completion delivered for an earlier run leaves a later run's end wake to the watch",
  () => {
    const { orchestration, run: inWorld } = linkedWorld();
    const later = worker(
      [
        run("run-1", 1, "completed", "2026-12-17T09:30:00.000Z", "2026-12-17T09:20:00.000Z"),
        run("run-2", 2, "completed", ENDED, STARTED),
      ],
      { latestRunId: "run-2", activeRunId: null, pendingBackgroundTasks: [] },
    );
    return inWorld(
      Effect.gen(function* () {
        yield* saveTask("completed", "delivered", ENDED);
        const bots = yield* BotService;
        yield* followLinkedWorker(
          { readThread: () => Effect.succeed(later) },
          bots,
          scope,
          botThreadId,
          watched,
        );
        expect(orchestration.sent).toHaveLength(1);
      }),
    );
  },
);

it.effect(
  "a worker message the Bot takes after minutes in its queue stands for the end before the task records",
  () => {
    const { orchestration, run } = linkedWorld();
    return run(
      Effect.gen(function* () {
        yield* saveWorkerMessage("2026-12-17T09:47:50.000Z", "bot-run-7", {
          status: "queued",
          started: false,
        });
        yield* saveTask("running", null);
        yield* followEnded;
        yield* TestClock.adjust("3 minutes");
        yield* startBotRun("2026-12-17T09:47:50.000Z", "bot-run-7");
        yield* followEnded;
        expect(orchestration.sent).toHaveLength(0);
        expect(yield* watching).toBe(false);
      }),
    );
  },
);

it.effect(
  "a completion recorded while the worker's message waits in the Bot's queue is marked seen when the message starts",
  () => {
    const { orchestration, run } = linkedWorld();
    return run(
      Effect.gen(function* () {
        yield* saveWorkerMessage("2026-12-17T09:47:50.000Z", "bot-run-7", {
          status: "queued",
          started: false,
        });
        yield* saveTask("completed", "claimed");
        yield* followEnded;
        expect(orchestration.sent).toHaveLength(0);
        expect(yield* watching).toBe(true);
        yield* startBotRun("2026-12-17T09:47:50.000Z", "bot-run-7");
        yield* followEnded;
        expect(orchestration.sent).toHaveLength(0);
        expect(orchestration.dispatched).toContainEqual(
          expect.objectContaining({
            type: "delegated_task.completion-delivery.acknowledge",
            observedByRunId: "bot-run-7",
          }),
        );
      }),
    );
  },
);

it.effect(
  "a worker message steered into a running Bot turn counts only once the Bot read it",
  () => {
    const { orchestration, run } = linkedWorld();
    return run(
      Effect.gen(function* () {
        yield* saveWorkerMessage("2026-12-17T09:47:50.000Z", "bot-run-7", {
          status: "running",
          started: true,
          item: "pending",
        });
        yield* followEnded;
        expect(orchestration.sent).toHaveLength(0);
        yield* saveMessageItem("2026-12-17T09:47:50.000Z", "bot-run-7", "cancelled");
        yield* followEnded;
        expect(orchestration.sent).toHaveLength(1);
      }),
    );
  },
);

it.effect("a batch-watched worker told another way still counts as done for its batch", () => {
  const { orchestration, run } = linkedWorld();
  const second = { ...watched, threadId: ThreadId.make("worker-2") };
  return run(
    Effect.gen(function* () {
      const bots = yield* BotService;
      yield* bots.addWatch(botThreadId, { ...second, reason: "launched" });
      yield* bots.watchBatch(botThreadId, [target, second]);
      yield* saveTask("completed", "delivered");
      yield* followEnded;
      expect(orchestration.sent).toHaveLength(0);
      yield* followLinkedWorker(
        { readThread: () => Effect.succeed(ended) },
        bots,
        scope,
        botThreadId,
        second,
      );
      expect(orchestration.sent).toHaveLength(1);
      expect(orchestration.sent[0]?.text).toContain("worker-2");
    }),
  );
});

it.effect("a told end drops its worker's stall alert still waiting in the batch window", () => {
  const orchestration = makeOrchestration();
  orchestration.addThread(botThreadId, { botConfig: { enabled: true, muteChildren: false } });
  return Effect.gen(function* () {
    const bots = yield* BotService;
    yield* bots.addWatch(botThreadId, { ...watched, reason: "launched" });
    yield* bots.wakeLinkedWorker({
      botThreadId,
      target: watched,
      key: "stall:worker",
      text: "Watch update. Linked worker looks stalled.",
      notification: { source: { kind: "system" }, outcome: "updated", summary: "stalled" },
      ends: [],
      urgent: false,
      supersedable: true,
      subject: target,
    });
    yield* saveTask("completed", "delivered");
    yield* followEnded;
    yield* TestClock.adjust("1 minute");
    yield* bots.flushWakeBatches();
    expect(orchestration.sent).toHaveLength(0);
  }).pipe(provideBots(orchestration, 15_000));
});

it.effect("open work nobody asked for brings no reminder once its end reached the Bot", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureBotWakeBatch(sql);
    const w = world();
    w.wakeRuns.add(botRun);
    yield* TestClock.setTime(START);
    const told = { botThreadId: bot, environmentId: remote, threadId: ThreadId.make("told") };
    const untold = { botThreadId: bot, environmentId: remote, threadId: ThreadId.make("untold") };
    const runId = RunId.make("run-remote");
    yield* sql`
      INSERT INTO nuko_bot_wakes (wake_key, bot_thread_id, text, notification_json, queued_at, sent_at)
      VALUES (${workerEndWakeKey({ ...told, local: false, runId })}, ${bot}, '', '{}', ${START}, ${START})
    `;
    yield* w.start((service) =>
      Effect.gen(function* () {
        for (const at of [told, untold]) {
          yield* service.linkedOpened({
            ...at,
            runId,
            title: at.threadId,
            machine: "hopper",
            callerRun: { id: botRun, enteredAt: START },
            kind: "assignment",
          });
          yield* service.linkedEnded({ ...at, runId, outcome: "completed" });
        }
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
        yield* service.sweep;
      }),
    );
    assert.lengthOf(w.wakes, 1);
    assert.include(w.wakes[0]!.text, "untold");
    assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
  }).pipe(provideSql),
);

const saveWakeTurn = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  batchId: string,
  runId: string,
  ordinal: number,
  status: string,
) {
  const at = iso(START);
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
    VALUES (${runId}, ${bot}, ${ordinal}, 'claudeAgent', ${status}, ${at},
      ${JSON.stringify({ startedAt: at })})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
    VALUES (${`bot-wake:${batchId}`}, ${bot}, ${runId}, 'user', 0, ${at}, ${at}, '{}')
  `;
});

it.effect.each([
  { turn: "completed", reminders: 0 },
  { turn: "running", reminders: 0 },
  { turn: "failed", reminders: 1 },
] as const)(
  "open work nobody asked for: the Bot's turn about its end $turn, so it gets $reminders reminders",
  ({ turn, reminders }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotWakeBatch(sql);
      const w = world();
      w.wakeRuns.add(botRun);
      yield* TestClock.setTime(START);
      const key = `run:${workerRun}:${bot}`;
      yield* sql`
        INSERT INTO nuko_bot_wakes
          (wake_key, bot_thread_id, text, notification_json, queued_at, sent_at, batch_id)
        VALUES (${key}, ${bot}, 'turn completed', '{}', ${START}, ${START}, ${key})
      `;
      yield* saveWakeTurn(sql, key, "run-of-the-wake", 9, turn);
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, localWorker, workerRun));
          w.runs.set(`${localWorker}:${workerRun}`, { ordinal: 1, status: "completed" });
          w.shells.get(localWorker)!.activeRunId = null;
          yield* service.onMilestone(settled(localWorker, workerRun));
          w.shells.get(bot)!.activeRunId = null;
          yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
          yield* service.sweep;
          yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
          yield* service.sweep;
        }),
      );
      assert.lengthOf(w.wakes, reminders);
    }).pipe(provideSql),
);

it.effect("an end told again after a failed turn needs no reminder once the owner heard it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureBotWakeBatch(sql);
    const wakes = makeBotWakeBatch(sql);
    const w = world();
    w.ownerRuns.add(botRun);
    yield* TestClock.setTime(START);
    yield* wakes.queue(
      bot,
      {
        key: workerEndWakeKey({ ...linkedAt, local: false }),
        text: "Linked worker's turn completed.",
        notification: { source: { kind: "system" }, outcome: "completed", summary: "Audit" },
      },
      START,
    );
    const first = yield* wakes.next(bot, "first", new Set());
    yield* wakes.sent(first!.id, START);
    yield* saveWakeTurn(sql, first!.id, "run-that-failed", 8, "failed");
    w.runs.set(`${bot}:run-that-failed`, { ordinal: 8, status: "failed" });
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.linkedOpened({
          ...linkedAt,
          title: "Audit",
          machine: "mac",
          callerRun: { id: botRun, enteredAt: START },
          kind: "assignment",
        });
        yield* service.linkedEnded({ ...linkedAt, outcome: "completed" });
        w.shells.get(bot)!.activeRunId = null;

        yield* TestClock.adjust(2 * MINUTE);
        for (const { batchId, tries } of yield* wakes.toTellAgain(START + 2 * MINUTE))
          yield* wakes.tellAgain(batchId, tries);
        const second = yield* wakes.next(bot, "second", new Set());
        yield* wakes.sent(second!.id, START + 2 * MINUTE);
        const ownersTurn = RunId.make("run-of-the-owner");
        yield* saveWakeTurn(sql, second!.id, ownersTurn, 9, "completed");
        w.ownerRuns.add(ownersTurn);
        w.runs.set(`${bot}:${ownersTurn}`, { ordinal: 9, status: "completed" });
        w.replies.set(`${bot}:${ownersTurn}`, [
          { text: "The audit is done.", at: START + 3 * MINUTE },
        ]);

        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
        yield* service.sweep;
      }),
    );
    assert.deepStrictEqual(w.wakes, []);
    assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
  }).pipe(provideSql),
);
