import { assert, describe, expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
        ${botRunId}, ${from.bot}, ${Number(botRunId.split("-").at(-1))}, 'claudeAgent',
        ${botRun.status}, ${createdAt},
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

const botRunEnds = (botRunId: string, status: "completed" | "failed") =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      UPDATE orchestration_v2_projection_runs SET status = ${status}, completed_at = ${ENDED}
      WHERE run_id = ${botRunId}
    `,
  );
const looksFor = (minutes: number) =>
  Effect.gen(function* () {
    const bots = yield* BotService;
    for (let minute = 0; minute < minutes; minute += 1) {
      yield* TestClock.adjust("1 minute");
      yield* bots.flushWakeBatches();
    }
  });
const LAST = "2026-12-17T09:47:50.000Z";
const EARLIER = "2026-12-17T09:47:40.000Z";

describe("an end that the worker's last message stood for", () => {
  it.effect.each([
    { turn: "completed", delivery: undefined, told: 0 },
    { turn: "failed", delivery: undefined, told: 1 },
    { turn: "completed", delivery: "acknowledged", told: 0 },
    { turn: "failed", delivery: "acknowledged", told: 1 },
    { turn: "failed", delivery: "delivered", told: 0 },
  ] as const)(
    "is told $told times when the turn that read it $turn, with a delegated result $delivery",
    ({ turn, delivery, told }) => {
      const { orchestration, run } = linkedWorld();
      return run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* TestClock.setTime(Date.parse(ENDED));
          yield* saveWorkerMessage(LAST, "bot-run-7");
          if (delivery !== undefined) yield* saveTask("completed", delivery);
          yield* followEnded;
          yield* looksFor(1);
          assert.lengthOf(orchestration.sent, 0);
          yield* botRunEnds("bot-run-7", turn);
          if (delivery === undefined)
            assert.strictEqual(
              yield* workerEndReachedBot(sql, { botThreadId, local: false, ...watched }),
              turn === "completed",
            );
          yield* looksFor(30);
          assert.lengthOf(orchestration.sent, told);
          for (const { text } of orchestration.sent) assert.include(text, "turn completed");
        }),
      );
    },
  );

  it.effect.each([
    { failed: "bot-run-7", completed: "bot-run-8", told: 0 },
    { failed: "bot-run-8", completed: "bot-run-7", told: 1 },
  ])("goes by the turn that read the last of two messages: $failed failed", (runs) => {
    const { orchestration, run } = linkedWorld();
    return run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(ENDED));
        yield* saveWorkerMessage(EARLIER, "bot-run-7");
        yield* saveWorkerMessage(LAST, "bot-run-8");
        yield* followEnded;
        yield* botRunEnds(runs.failed, "failed");
        yield* botRunEnds(runs.completed, "completed");
        yield* looksFor(30);
        assert.lengthOf(orchestration.sent, runs.told);
      }),
    );
  });

  const inOneBatch = (...others: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const bots = yield* BotService;
      const members = others.map((id) => ({ ...watched, threadId: ThreadId.make(id) }));
      yield* TestClock.setTime(Date.parse(ENDED));
      for (const member of members)
        yield* bots.addWatch(botThreadId, { ...member, reason: "launched" });
      yield* bots.watchBatch(botThreadId, [target, ...members]);
      yield* saveWorkerMessage(LAST, "bot-run-7");
      yield* followEnded;
      return members.map((member) =>
        followLinkedWorker(
          { readThread: () => Effect.succeed(ended) },
          bots,
          scope,
          botThreadId,
          member,
        ),
      );
    });

  it.effect.each([{ endIsSeen: "once" }, { endIsSeen: "again after a restart" }])(
    "waits for the rest of its batch before it is told again, when its end is seen $endIsSeen",
    ({ endIsSeen }) => {
      const { orchestration, run } = linkedWorld();
      return run(
        Effect.gen(function* () {
          const bots = yield* BotService;
          const [secondEnds] = yield* inOneBatch("worker-2");
          if (endIsSeen !== "once")
            yield* bots.wakeLinkedWorker({
              target: watched,
              botThreadId,
              key: workerEndWakeKey({ botThreadId, local: false, ...watched }),
              text: "Linked worker's turn completed.",
              notification: { source: { kind: "system" }, outcome: "completed", summary: "Audit" },
              ends: [],
              worker: {
                environmentId: watched.environmentId,
                threadId: watched.threadId,
                phase: "end",
                ended: { runId: watched.runId, startedAt: STARTED, completedAt: ENDED },
              },
            });
          yield* botRunEnds("bot-run-7", "failed");
          yield* looksFor(5);
          assert.lengthOf(orchestration.sent, 0);
          yield* secondEnds!;
          yield* looksFor(5);
          const told = orchestration.sent.map(({ text }) => text).join("\n");
          assert.include(told, target.threadId);
          assert.include(told, "worker-2");
        }),
      );
    },
  );

  it.effect("does not shorten the wait of the next end in its batch", () => {
    const { orchestration, run } = linkedWorld();
    return run(
      Effect.gen(function* () {
        const [secondEnds] = yield* inOneBatch("worker-2", "worker-3");
        yield* botRunEnds("bot-run-7", "completed");
        yield* looksFor(8);
        yield* secondEnds!;
        yield* looksFor(5);
        assert.lengthOf(orchestration.sent, 0);
        yield* looksFor(6);
        assert.lengthOf(orchestration.sent, 1);
      }),
    );
  });

  it.effect("leaves no text behind once the turn that heard of it completed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotWakeBatch(sql);
      const wakes = makeBotWakeBatch(sql);
      yield* saveWorkerMessage(LAST, "bot-run-7");
      const told = (key: string) =>
        wakes.told(
          botThreadId,
          {
            key,
            text: `${key} ended`,
            notification: { source: { kind: "system" }, outcome: "completed", summary: key },
          },
          START,
          { environmentId: target.environmentId, threadId: ThreadId.make(key) },
          RunId.make("bot-run-7"),
        );
      const kept = sql<{ readonly text: string }>`
        SELECT text FROM nuko_bot_wakes WHERE text <> '' ORDER BY wake_key
      `.pipe(Effect.map((rows) => rows.map(({ text }) => text)));
      yield* told("first");
      yield* told("second");
      yield* wakes.forgetTold();
      assert.deepStrictEqual(yield* kept, ["first ended", "second ended"]);
      yield* botRunEnds("bot-run-7", "completed");
      yield* told("third");
      yield* wakes.forgetTold();
      assert.deepStrictEqual(yield* kept, []);
    }).pipe(provideSql),
  );
});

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
    yield* bots.addWatch(botThreadId, {
      ...watched,
      threadId: ThreadId.make("worker-still-running"),
      reason: "launched",
    });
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

const wakeTurn = (
  w: ReturnType<typeof world>,
  batchId: string,
  runId: string,
  ordinal: number,
  status: string,
) => {
  w.runs.set(`${bot}:${runId}`, { ordinal, status });
  w.runUserMessages.set(`${bot}:${runId}`, [
    {
      id: MessageId.make(`bot-wake:${batchId}`),
      role: "user",
      at: START,
      text: "Watch update.",
      createdBy: "agent",
      creationSource: "server",
    },
  ]);
};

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
      wakeTurn(w, key, "run-of-the-wake", 9, turn);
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
    wakeTurn(w, first!.id, "run-that-failed", 8, "failed");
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
        wakeTurn(w, second!.id, ownersTurn, 9, "completed");
        w.starts.set(`${bot}:${ownersTurn}`, {
          text: "How did it go?",
          createdBy: "user",
          creationSource: "web",
        });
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
