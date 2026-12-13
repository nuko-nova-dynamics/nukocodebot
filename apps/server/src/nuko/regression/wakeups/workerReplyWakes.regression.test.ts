/**
 * Protected regression tests: when a watched worker's reply or end wakes its Bot, and when it stays quiet.
 */
import { SqlClient } from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../../../config.ts";
import * as BotService from "../../../bots/BotService.ts";
import { botLayer, provideBots } from "../../../bots/BotTestkit.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "../../owner.ts";
import {
  bot,
  completionTask,
  recoverEnds,
  releaseWorkerEnd,
  setupWorker,
} from "../../../bots/BotService.testkit.ts";

// These tests assert the text Alex's installs get.
beforeEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

// Regression for #103: https://github.com/nuko-nova-dynamics/nuko/pull/103
it.effect.each(["finished", "archived", "deleted"] as const)(
  "#103 recovers a %s worker's held end and pending reply after the Bot service restarts",
  (ending) => {
    const { orchestration, leader, worker, record } = setupWorker();
    // An explicit watch has no grouping to fall back to.
    worker.groupedUnderThreadId = null;
    const layer = botLayer(orchestration);
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        yield* bots.addWatch(leader.id, { threadId: worker.id, reason: "manual" });
        yield* bots.handleMilestone(yield* record(1, leader.id, "Started. Which base?"));
        yield* TestClock.adjust("10 seconds");
        yield* bots.handleMilestone(yield* record(2, leader.id));
        assert.lengthOf(orchestration.sent, 1);
      }).pipe(Effect.provide(layer));

      if (ending === "finished") worker.pendingBackgroundTasks = [];
      if (ending === "archived") worker.archivedAt = "2026-11-30T06:00:00Z";
      if (ending === "deleted") worker.deletedAt = "2026-11-30T06:00:00Z";

      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        if (ending === "finished") {
          yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
        } else {
          const event = yield* bots.settledAfterBackgroundWork({
            type: ending === "archived" ? "thread.archived" : "thread.deleted",
            threadId: worker.id,
          } as OrchestrationV2DomainEvent);
          assert.isDefined(event);
          yield* bots.handleMilestone(event!, true);
        }
        yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
        assert.lengthOf(orchestration.sent, 2);
        assert.include(
          orchestration.sent[1]!.text,
          "Earlier reply in run 2. It replied to your message.",
        );
        assert.strictEqual(
          orchestration.sent[1]!.commandId,
          `bot-wake:run:run:worker-2:${leader.id}`,
        );
        assert.deepStrictEqual(yield* bots.watches(leader.id), []);
      }).pipe(Effect.provide(Layer.fresh(layer)));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-restart-" }).pipe(
          Layer.provideMerge(
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SqlitePersistence.layerMemory),
          ),
        ),
      ),
    );
  },
);

// Dec 8 2026: the Example Church Bot was woken 10 times in two hours by "replied and is still working"
// updates and acted on 2.
// Regression for #505: https://github.com/nuko-nova-dynamics/nuko/pull/505
it.effect(
  "#505 a still-working worker's later replies start no Bot turn; its end wakes once with the newest",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    const observer = orchestration.addThread("other-bot", { botConfig: bot });
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
      for (let n = 1; n <= 5; n += 1) {
        yield* TestClock.adjust("10 seconds");
        // A reply that asks something wakes at once.
        yield* bots.handleMilestone(
          yield* record(n, leader.id, n === 1 ? "Started. Which branch should I use?" : undefined),
        );
      }
      assert.lengthOf(orchestration.sent, 1);
      assert.include(orchestration.sent[0]!.text, "Read run 1");
      // Past the cooldown, the four "still working" replies still start no turn.
      yield* TestClock.adjust("11 minutes");
      yield* bots.flushWorkerReplies();
      assert.lengthOf(orchestration.sent, 1);

      // The end wakes both watching Bots once; only the one the worker replied to gets the reply.
      worker.pendingBackgroundTasks = [];
      yield* bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));
      assert.deepStrictEqual(
        orchestration.sent.map(({ threadId }) => threadId).toSorted(),
        [leader.id, leader.id, observer.id].toSorted(),
      );
      const ends = orchestration.sent.slice(1);
      assert.isTrue(ends.every(({ text }) => text.includes("turn completed.")));
      const leaderEnd = ends.find(({ threadId }) => threadId === leader.id)!;
      assert.include(leaderEnd.text, "Earlier reply in run 5. It replied to your message.");
    }).pipe(provideBots(orchestration));
  },
);

// Regression for #549: https://github.com/nuko-nova-dynamics/nuko/pull/549
it.effect(
  "#549 a still-working lead's delegated-completion turn wakes only its owning Bot when it needs action and holds pure progress",
  () => {
    const { orchestration, leader, worker, record } = setupWorker("Nico");
    const observer = orchestration.addThread("other-bot-delegated", {
      title: "Observer",
      botConfig: bot,
    });
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
      yield* TestClock.adjust("10 seconds");
      // Pure progress on a subagent completion stays silent.
      yield* bots.handleMilestone(
        yield* record(
          1,
          "delegated",
          "PR 4 is merged. Still waiting on PR 2, PR 3 and PR 7. This isn't the final report.",
        ),
      );
      assert.lengthOf(orchestration.sent, 0);

      // A time-limited sign-in relay addressed to Nico wakes Nico at once (without a '?')
      // and does not wake an unrelated manual observer.
      yield* TestClock.adjust("10 seconds");
      yield* bots.handleMilestone(
        yield* record(
          2,
          "delegated",
          "Nico, the Neon sign-in for boxes is ready. Please pass this to Alex:\nhttps://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fexample.test",
        ),
      );
      assert.lengthOf(orchestration.sent, 1);
      assert.strictEqual(orchestration.sent[0]!.threadId, leader.id);
      assert.include(orchestration.sent[0]!.text, "Read run 2");

      // Explicit NEEDS BOT: structural marker wakes Nico at once even past no cooldown.
      yield* TestClock.adjust("10 seconds");
      yield* bots.handleMilestone(
        yield* record(3, "delegated", "NEEDS BOT: Ready for Tailscale grant verification."),
      );
      assert.lengthOf(orchestration.sent, 2);
      assert.strictEqual(orchestration.sent[1]!.threadId, leader.id);
      assert.include(orchestration.sent[1]!.text, "Read run 3");

      // Alex-started reply addressed to the owning Bot wakes only the named Bot, keeping an
      // unrelated manual observer quiet (S5 + S9).
      yield* TestClock.adjust("10 seconds");
      yield* bots.handleMilestone(yield* record(4, "owner", "Nico, the report is ready."));
      assert.lengthOf(orchestration.sent, 3);
      assert.strictEqual(orchestration.sent[2]!.threadId, leader.id);
      assert.include(orchestration.sent[2]!.text, "Read run 4");
    }).pipe(provideBots(orchestration));
  },
);

// Regression for #514: https://github.com/nuko-nova-dynamics/nuko/pull/514
it.effect.each([
  ["a successful idle compaction", "agent", "server", "beforeCacheExpires", "completed", false, 0],
  ["a failed idle compaction run", "agent", "server", "beforeCacheExpires", "failed", false, 1],
  ["a completed run whose compaction failed", "agent", "server", undefined, "completed", true, 1],
  ["a /compact someone typed", "user", "web", undefined, "completed", false, 1],
] as const)(
  "#514 after a routine's quiet result, only real work wakes its Bot: %s",
  ([, createdBy, creationSource, idleCompaction, outcome, failedItem, wakes]) => {
    const { orchestration, leader, worker, record, stage } = setupWorker();
    worker.pendingBackgroundTasks = [];
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient;
      const routine = yield* record(1, "monitor", "NOTHING TO REPORT");
      // The routine layer took this end; the compaction after it is a separate turn.
      yield* bots.forgetWorkerEnd(worker.id, routine.runId);
      yield* bots.addWatch(leader.id, { threadId: worker.id, reason: "manual" });
      yield* TestClock.adjust("1 minute");
      const compact = yield* record(2, "owner", "", false, outcome);
      const run = orchestration.workerRuns.get(compact.runId)!.run;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${run.userMessageId}, ${worker.id}, ${run.id}, 'user', 0,
          ${compact.occurredAt}, ${compact.occurredAt},
          ${JSON.stringify({ createdBy, creationSource, idleCompaction, text: "/compact", attachments: [] })})
      `;
      if (failedItem)
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
          VALUES ('compaction-item', ${worker.id}, ${run.id}, 1, 'compaction', 'failed',
            ${compact.occurredAt}, '{}')
        `;
      yield* stage(compact);
      yield* bots.handleMilestone(compact);
      assert.lengthOf(orchestration.sent, wakes);
      // Housekeeping does not end the watch either.
      assert.lengthOf(yield* bots.watches(leader.id), wakes === 0 ? 1 : 0);
    }).pipe(provideBots(orchestration));
  },
);

// Regression for #122: https://github.com/nuko-nova-dynamics/nuko/pull/122
it.effect(
  "#122 a delivery held in the queue after its provider is disabled releases the worker end with one wake",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      worker.pendingBackgroundTasks = [];
      const owner = yield* record(1, "monitor");
      const task = completionTask(
        worker.id,
        owner.runId,
        yield* DateTime.now,
        "completed",
        "claimed",
      );
      orchestration.subagents.set(worker.id, [task]);
      const ownerFile = orchestration.workerRuns.get(owner.runId)!;
      const messageId = MessageId.make("disabled-delivery");
      orchestration.workerRuns.set(owner.runId, {
        ...ownerFile,
        run: {
          ...ownerFile.run,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { generation: 1, messageId, taskIds: [task.id] },
          },
        },
      });
      const queued: OrchestrationV2Run = {
        ...(ownerFile.run as OrchestrationV2Run),
        id: RunId.make("run:disabled-delivery"),
        ordinal: 2,
        status: "queued",
        userMessageId: messageId,
        startedAt: null,
        completedAt: null,
      };
      const queue = (run: OrchestrationV2Run) =>
        orchestration.workerRuns.set(run.id, {
          threadId: worker.id,
          run,
          messages: [
            {
              id: messageId,
              runId: run.id,
              role: "user",
              delegatedCompletion: { parentRunId: owner.runId, taskIds: [task.id], generation: 1 },
            },
          ],
        });
      queue(queued);
      yield* bots.handleMilestone(owner);
      assert.lengthOf(orchestration.sent, 0, "a queued delivery holds the end");

      const held = { ...queued, queueHeld: true };
      queue(held);
      const candidate = yield* bots.settledAfterBackgroundWork({
        id: EventId.make("delivery-queue-held"),
        type: "run.updated",
        threadId: worker.id,
        runId: held.id,
        occurredAt: yield* DateTime.now,
        payload: held,
      });
      if (candidate !== undefined) yield* bots.handleMilestone(candidate, true);
      const wakes = [`bot-wake:run:${owner.runId}:${leader.id}`];
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        wakes,
      );
      yield* releaseWorkerEnd(bots, worker.id);
      yield* recoverEnds(bots);
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        wakes,
      );
    }).pipe(provideBots(orchestration));
  },
);

// Regression for dc7e7070fa: https://github.com/nuko-nova-dynamics/nuko/commit/dc7e7070fa
it.effect(
  "dc7e7070fa a rolled-back run's reserved delivery does not hold a later worker end",
  () => {
    const { orchestration, leader, worker, record } = setupWorker();
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient;
      worker.pendingBackgroundTasks = [];
      yield* TestClock.adjust("1 second");
      const rolledBack = yield* record(1, "monitor", "", false);
      const file = orchestration.workerRuns.get(rolledBack.runId)!;
      const delegatedCompletion = {
        disposition: "open" as const,
        nextGeneration: 2,
        delivery: { generation: 1, messageId: MessageId.make("no-run"), taskIds: [] as NodeId[] },
      };
      const task = completionTask(
        worker.id,
        rolledBack.runId,
        yield* DateTime.now,
        "completed",
        "claimed",
      );
      delegatedCompletion.delivery.taskIds.push(task.id);
      orchestration.subagents.set(worker.id, [task]);
      orchestration.workerRuns.set(rolledBack.runId, {
        ...file,
        run: { ...file.run, status: "rolled_back", delegatedCompletion },
      });
      yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${rolledBack.runId}, ${worker.id}, 1, 'codex', 'rolled_back',
        ${rolledBack.occurredAt}, ${rolledBack.occurredAt}, ${JSON.stringify({ delegatedCompletion })})
    `;
      const end = yield* record(2, "monitor");
      yield* bots.handleMilestone(end);
      assert.deepStrictEqual(
        orchestration.sent.map(({ commandId }) => commandId),
        [`bot-wake:run:${end.runId}:${leader.id}`],
      );
    }).pipe(provideBots(orchestration));
  },
);
