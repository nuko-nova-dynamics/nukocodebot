import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2TurnItem,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import * as ServerConfig from "../../config.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { catchUpRoutinePrompt } from "../catchUpRoutinePrompt.ts";
import { nukoIsJulioMessage } from "../botCreateTool.ts";
import { nukoDreamFallbackMessageId } from "./dreamFallback.ts";
import { routineChatEvent } from "./handlers.ts";
import { routineRunCheck } from "./routineQuiet.ts";
import * as RoutineService from "./RoutineService.ts";
import { acme, botId, commandFor, makeRoutineWorld, model, scratch } from "./RoutineTestkit.ts";
import {
  ensureRoutineTables,
  findOccurrence,
  findOccurrenceByThread,
  insertOccurrence,
  insertRoutineOwner,
  lastStartedAt,
  markOccurrence,
  recentOccurrences,
  routineRunOwner,
  updateRoutineOwner,
} from "./routineStore.ts";
import { routineLaunches } from "./routineTasks.ts";
import { decorateBots } from "./routineWakes.ts";
import {
  getRoutinePreCheckBinding,
  readRoutineDefinitionHash,
  upsertRoutinePreCheckBinding,
} from "../rsi/store.ts";

const fifteenMinutes = { type: "interval", everyMs: 15 * 60_000 } as const;
const fiveMinutes = 5 * 60_000;
const cheaper = { ...model, model: "gpt-5-mini" };

const run = <A, E>(
  world: ReturnType<typeof makeRoutineWorld>,
  body: Effect.Effect<
    A,
    E,
    RoutineService.RoutineService | ScheduledTaskService.ScheduledTaskService | SqlClient.SqlClient
  >,
) =>
  body.pipe(
    Effect.provide(world.layer),
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  );

const services = Effect.all({
  routines: RoutineService.RoutineService,
  scheduled: ScheduledTaskService.ScheduledTaskService,
});

const routineOf = (id: ScheduledTaskId) =>
  RoutineService.RoutineService.pipe(
    Effect.flatMap((routines) => routines.list()),
    Effect.map(({ routines }) => routines.find((routine) => routine.task.id === id)!),
  );

it.effect("runs each time in a fresh worker under its Bot, told how to report", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const routine = yield* routines.save(
        { botThreadId: botId, title: "PR queue", prompt: "Check the open PRs." },
        { kind: "bot" },
      );
      assert.deepStrictEqual(routine.task.schedule, { type: "interval", everyMs: 3_600_000 });
      assert.strictEqual(routine.task.projectId, scratch);
      assert.deepStrictEqual(routine.task.modelSelection, model);

      yield* scheduled.runNow({ id: routine.task.id });
      world.finishRun(world.launched[0]!.threadId!, "completed", "NOTHING TO REPORT");
      yield* routines.handleRunSettled({
        threadId: world.launched[0]!.threadId!,
        runId: world.runs.get(world.launched[0]!.threadId!)![0]!.id,
        outcome: "completed",
      });
      yield* TestClock.adjust("1 second");
      yield* scheduled.runNow({ id: routine.task.id });
      const [first, second] = world.launched;
      assert.notStrictEqual(first!.threadId, second!.threadId);
      assert.strictEqual(first!.groupedUnderThreadId, botId);
      assert.include(first!.initialMessage!.text, "Check the open PRs.");
      assert.include(first!.initialMessage!.text, "\nNOTHING TO REPORT\n");
      const listed = yield* routines.list();
      assert.includeMembers([...listed.runThreadIds], [first!.threadId!, second!.threadId!]);
      const isRoutineRun = yield* routineRunCheck;
      assert.isTrue(yield* isRoutineRun(first!.threadId!));
      assert.isFalse(yield* isRoutineRun(botId));
      // NOTHING TO REPORT routine runs auto-settle at completion without waking the Bot.
      assert.deepStrictEqual(world.settledThreads, [first!.threadId!]);
    }),
  );
});

it.effect(
  "prefers final_answer over commentary turn items, and falls back to the last reply without phases",
  () => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const labelled = yield* routines.save(
          { botThreadId: botId, title: "Fixture validation", prompt: "Check the fixture." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: labelled.task.id });
        const t1 = world.launched.at(-1)!.threadId!;
        const r1 = world.finishRun(t1, "completed", "Validation failed; review case 1.");
        const m1 = world.messages.get(t1)!;
        const finalMsg = m1.at(-1)!;
        const commentaryMsg = {
          ...finalMsg,
          id: MessageId.make("z-commentary"),
          text: "NOTHING TO REPORT",
        };
        m1.push(commentaryMsg);
        const itemBase = {
          threadId: t1,
          runId: r1.id,
          title: null,
          nodeId: null,
          parentItemId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          startedAt: finalMsg.createdAt,
          completedAt: finalMsg.createdAt,
          updatedAt: finalMsg.createdAt,
        };
        world.turnItems.set(t1, [
          {
            ...itemBase,
            id: TurnItemId.make("a-final"),
            ordinal: 1,
            status: "completed",
            type: "assistant_message",
            phase: "final_answer",
            messageId: finalMsg.id,
            text: finalMsg.text,
            streaming: false,
          } satisfies OrchestrationV2TurnItem,
          {
            ...itemBase,
            id: TurnItemId.make("a-commentary"),
            ordinal: 2,
            status: "completed",
            type: "assistant_message",
            phase: "commentary",
            messageId: commentaryMsg.id,
            text: commentaryMsg.text,
            streaming: false,
          } satisfies OrchestrationV2TurnItem,
        ]);
        yield* routines.handleRunSettled({ threadId: t1, runId: r1.id, outcome: "completed" });
        const stored1 = (yield* routineOf(labelled.task.id)).lastResult;
        assert.strictEqual(stored1?.kind, "attention");
        assert.strictEqual(stored1?.text, "Validation failed; review case 1.");
        assert.lengthOf(world.sent, 1);

        const legacy = yield* routines.save(
          { botThreadId: botId, title: "Legacy check", prompt: "Check." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: legacy.task.id });
        const t2 = world.launched.at(-1)!.threadId!;
        const r2 = world.finishRun(t2, "completed", "Progress note.");
        const m2 = world.messages.get(t2)!;
        const first2 = m2.at(-1)!;
        m2.push({
          ...first2,
          id: MessageId.make("z-last-reply"),
          text: "Legacy failure found.",
          createdAt: DateTime.makeUnsafe(DateTime.toEpochMillis(first2.createdAt) + 1),
        });
        yield* routines.handleRunSettled({ threadId: t2, runId: r2.id, outcome: "completed" });
        const stored2 = (yield* routineOf(legacy.task.id)).lastResult;
        assert.strictEqual(stored2?.kind, "attention");
        assert.strictEqual(stored2?.text, "Legacy failure found.");
      }),
    );
  },
);

it.effect(
  "gates a Bot's faster-than-hourly schedule and webhook rates behind user approval",
  () => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines } = yield* services;
        const created = yield* routines.save(
          {
            botThreadId: botId,
            title: "Deploys",
            prompt: "Check deploys.",
            schedule: fifteenMinutes,
          },
          { kind: "bot" },
        );
        assert.isFalse(created.task.enabled);
        assert.deepStrictEqual(created.pendingChange?.schedule, fifteenMinutes);

        // Resuming runs at hourly default while the faster clock waits; edits/pauses keep it separate.
        const resumed = yield* routines.save(
          { botThreadId: botId, id: created.task.id, enabled: true, title: "Deploy queue" },
          { kind: "bot", julioMessageId: "message:julio" },
        );
        assert.isTrue(resumed.task.enabled);
        assert.deepStrictEqual(resumed.task.schedule, { type: "interval", everyMs: 3_600_000 });
        assert.strictEqual(resumed.pendingChange?.title, "Deploy queue");

        // Unnamed or stale requestId is rejected; matching requestId approves.
        const unnamed = yield* Effect.flip(routines.decide({ id: created.task.id, approve: true }));
        assert.include(unnamed.message, "Update Nuko");
        const approved = yield* routines.decide({
          id: created.task.id,
          approve: true,
          requestId: resumed.pendingChange!.requestId!,
        });
        assert.isTrue(approved.task.enabled);
        assert.isNull(approved.pendingChange);
        assert.isTrue(approved.fastApproved);

        // Approval does not cover an even faster rate; declining leaves the approved rate intact.
        const faster = yield* routines.save(
          {
            botThreadId: botId,
            id: created.task.id,
            schedule: { type: "interval", everyMs: fiveMinutes },
          },
          { kind: "bot" },
        );
        assert.deepStrictEqual(faster.task.schedule, fifteenMinutes);
        const declined = yield* routines.decide({
          id: created.task.id,
          approve: false,
          requestId: faster.pendingChange!.requestId!,
        });
        assert.isNull(declined.pendingChange);
        assert.deepStrictEqual(declined.task.schedule, fifteenMinutes);

        // Webhook rate: held from non-Julio turn, stale card rejected, Julio turn & user immediate.
        const hook = yield* routines.save(
          {
            botThreadId: botId,
            title: "Mail",
            prompt: "Sort mail.",
            schedule: { type: "webhook" },
          },
          { kind: "bot" },
        );
        const firstReq = yield* routines.save(
          { botThreadId: botId, id: hook.task.id, webhookEveryMs: fiveMinutes },
          { kind: "bot" },
        );
        assert.strictEqual(firstReq.webhookEveryMs, 3_600_000);
        assert.strictEqual(firstReq.pendingChange?.webhookEveryMs, fiveMinutes);
        yield* routines.save(
          { botThreadId: botId, id: hook.task.id, webhookEveryMs: 60_000 },
          { kind: "bot" },
        );
        const stale = yield* Effect.flip(
          routines.decide({
            id: hook.task.id,
            approve: true,
            from: "chat",
            requestId: firstReq.pendingChange!.requestId!,
          }),
        );
        assert.include(stale.message, "newer one");

        const julioFast = yield* routines.save(
          { botThreadId: botId, id: hook.task.id, webhookEveryMs: fiveMinutes },
          { kind: "bot", julioMessageId: "message:julio" },
        );
        assert.isNull(julioFast.pendingChange);
        assert.strictEqual(julioFast.webhookEveryMs, fiveMinutes);
        assert.strictEqual(julioFast.approval?.by, "message");

        const own = yield* routines.save(
          {
            botThreadId: botId,
            title: "Mine",
            prompt: "Watch queue.",
            schedule: { type: "interval", everyMs: 60_000 },
          },
          { kind: "user" },
        );
        assert.isTrue(own.task.enabled);
        assert.isNull(own.pendingChange);

        // Sub-minute rates and webhookEveryMs on non-webhook triggers are refused.
        assert.include(
          (yield* Effect.flip(
            routines.save(
              { botThreadId: botId, id: hook.task.id, webhookEveryMs: 30_000 },
              { kind: "bot", julioMessageId: "message:julio" },
            ),
          )).message,
          "once a minute",
        );
        assert.include(
          (yield* Effect.flip(
            routines.save(
              {
                botThreadId: botId,
                title: "Too fast",
                prompt: "Check.",
                schedule: { type: "interval", everyMs: 30_000 },
              },
              { kind: "bot", julioMessageId: "message:julio" },
            ),
          )).message,
          "once a minute",
        );
        assert.include(
          (yield* Effect.flip(
            routines.save(
              { botThreadId: botId, id: own.task.id, webhookEveryMs: fiveMinutes },
              { kind: "bot" },
            ),
          )).message,
          "webhook routines",
        );
      }),
    );
  },
);

it.effect(
  "enforces webhook routine minimum spacing at hourly default and user-approved rate",
  () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      const { routines } = yield* services;
      const hook = yield* routines.save(
        {
          botThreadId: botId,
          title: "CI hook",
          prompt: "Look at CI.",
          schedule: { type: "webhook" },
        },
        { kind: "bot" },
      );
      const launches = yield* ThreadLaunchService.ThreadLaunchService;
      const fire = (delivery: string) =>
        launches.launch({
          commandId: commandFor(hook.task.id, `webhook:${delivery}`),
          projectId: scratch,
          title: "CI hook",
          modelSelection: model,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId: MessageId.make(`message:${delivery}`),
            scheduledTaskId: hook.task.id,
            text: "Look at CI.",
            attachments: [],
          },
          createdBy: "agent",
          creationSource: "mcp",
        });
      yield* fire("one");
      world.finishRun(world.launched[0]!.threadId!, "completed", "NOTHING TO REPORT");
      yield* TestClock.adjust("10 minutes");
      yield* Effect.flip(fire("two"));
      assert.include((yield* routineOf(hook.task.id)).lastSkip?.reason, "at most hourly");
      yield* TestClock.adjust("1 hour");
      yield* fire("three");
      world.finishRun(world.launched[1]!.threadId!, "completed", "NOTHING TO REPORT");

      yield* routines.save(
        { botThreadId: botId, id: hook.task.id, webhookEveryMs: fiveMinutes },
        { kind: "bot", julioMessageId: "message:julio" },
      );
      yield* TestClock.adjust("2 minutes");
      yield* Effect.flip(fire("four"));
      assert.include((yield* routineOf(hook.task.id)).lastSkip?.reason, "less than 5 minutes ago");
      yield* TestClock.adjust("3 minutes");
      yield* fire("five");
      assert.strictEqual(world.launched.length, 3);
    }).pipe(
      Effect.provide(routineLaunches.pipe(Layer.provideMerge(world.layer))),
      Effect.provideService(ServerActivation, Effect.never),
      Effect.provide(SqlitePersistence.layerMemory),
    );
  },
);

it.effect("keeps a routine's task out of other editors and out of bound threads (2)", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const routine = yield* routines.save(
        { botThreadId: botId, title: "Nightly", prompt: "Tidy up." },
        { kind: "user" },
      );
      const fromSettings = yield* scheduled
        .upsert({
          id: routine.task.id,
          requireExisting: true,
          title: "Nightly",
          prompt: "Tidy up.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: scratch,
          threadId: botId,
          threadMode: "continue",
          workspaceStrategy: { type: "root" },
          modelSelection: model,
          runtimeMode: "full-access",
          interactionMode: "default",
        })
        .pipe(Effect.flip);
      assert.include(fromSettings.message, "Bot's page");
      const stored = yield* routineOf(routine.task.id);
      assert.strictEqual(stored.task.threadMode, "new_thread");
      assert.isNull(stored.task.threadId);
    }),
  );
});

it.effect(
  "finishes what a restart interrupted: launches, results, wakes, and transient read retry",
  () => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;

        // (a) A one-time routine marked running whose worker never launched runs on restart.
        const once = yield* routines.save(
          {
            botThreadId: botId,
            title: "Once",
            prompt: "Do it once.",
            schedule: { type: "once", runAt: "2030-01-01T00:00:00.000Z" },
          },
          { kind: "user" },
        );
        const lostThread = ThreadId.make("thread:lost");
        yield* insertOccurrence(sql, {
          occurrenceId: commandFor(once.task.id, "lost"),
          taskId: once.task.id,
          threadId: lostThread,
          messageId: "message:lost",
          state: "launching",
          startedAt: "2026-11-28T00:00:00.000Z",
        });

        // (b) A worker that settled while the server was down is read on restart.
        const loud = yield* routines.save(
          { botThreadId: botId, title: "Loud", prompt: "Check CI." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: loud.task.id });
        const loudThread = world.launched.at(-1)!.threadId!;
        world.finishRun(loudThread, "completed", "CI on main is red.");

        // (c) Wake lost in transit is retried on reconcile with the same commandId.
        world.setDeliverWakes(false);
        yield* routines.reconcile();
        assert.isTrue(world.launched.some((launch) => launch.threadId === lostThread));
        assert.strictEqual((yield* routineOf(loud.task.id)).lastResult?.kind, "attention");
        assert.include(world.visited, loudThread);
        assert.strictEqual(world.sent.length, 1);
        world.setDeliverWakes(true);
        yield* routines.reconcile();
        yield* routines.reconcile();
        assert.deepStrictEqual(
          world.sent.map((wake) => wake.commandId),
          [world.sent[0]!.commandId, world.sent[0]!.commandId],
        );
        assert.include(world.sent[0]!.text, "CI on main is red.");
        assert.isFalse(nukoIsJulioMessage(world.messages.get(botId)!.at(-1)!));

        // (d) Transient Bot projection read failure leaves wake pending and retries on reconcile.
        const retry = yield* routines.save(
          { botThreadId: botId, title: "Retry", prompt: "Check." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: retry.task.id });
        const retryThread = world.launched.at(-1)!.threadId!;
        const retryRun = world.finishRun(retryThread, "failed", "Transient error.");
        world.failNextBotProjectionRead();
        assert.isTrue(
          yield* routines.handleRunSettled({
            threadId: retryThread,
            runId: retryRun.id,
            outcome: "failed",
          }),
        );
        assert.strictEqual((yield* findOccurrenceByThread(sql, retryThread))?.wakeState, "pending");
        yield* routines.reconcile();
        assert.strictEqual((yield* findOccurrenceByThread(sql, retryThread))?.wakeState, "sent");
      }),
    );
  },
);

it.effect(
  "skips an occurrence while the last run works, lists recent runs, and keeps newest result",
  () => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Slow", prompt: "Take a while." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        const older = world.launched[0]!.threadId!;
        yield* TestClock.adjust("1 hour");
        const skipped = yield* scheduled.runNow({ id: routine.task.id });
        assert.strictEqual(skipped.task.lastRunStatus, "failed");
        assert.strictEqual(world.launched.length, 1);
        assert.strictEqual(
          (yield* routineOf(routine.task.id)).lastSkip?.reason,
          "The last run was still working.",
        );

        // The older run ends unseen; a newer one starts and reports first.
        const olderRun = world.finishRun(older, "completed", "Old news.");
        yield* TestClock.adjust("1 hour");
        yield* scheduled.runNow({ id: routine.task.id });
        const newer = world.launched[1]!.threadId!;
        const newerRun = world.finishRun(newer, "completed", "Fresh news.");
        yield* routines.handleRunSettled({
          threadId: newer,
          runId: newerRun.id,
          outcome: "completed",
        });
        yield* routines.handleRunSettled({
          threadId: older,
          runId: olderRun.id,
          outcome: "completed",
        });
        const listed = yield* routineOf(routine.task.id);
        assert.strictEqual(listed.lastResult?.text, "Fresh news.");
        assert.deepStrictEqual(
          (listed.recentRuns ?? []).map((entry) => [entry.state, entry.resultKind, entry.text]),
          [
            ["settled", "attention", "Fresh news."],
            ["skipped", null, "The last run was still working."],
            ["settled", "attention", "Old news."],
          ],
        );
      }),
    );
  },
);

it.effect("pauses a Bot's routines while it is archived and turns them off when gone (7)", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const routine = yield* routines.save(
        { botThreadId: botId, title: "Daily", prompt: "Report." },
        { kind: "user" },
      );
      const inProject = yield* routines.save(
        { botThreadId: botId, title: "Repo", prompt: "Check the repo.", projectId: acme },
        { kind: "user" },
      );

      const pausedFast = yield* routines.save(
        { botThreadId: botId, id: routine.task.id, enabled: false, schedule: fifteenMinutes },
        { kind: "bot" },
      );
      assert.isFalse(pausedFast.task.enabled);
      yield* routines.save(
        { botThreadId: botId, id: routine.task.id, enabled: true },
        { kind: "bot" },
      );

      world.bot.archivedAt = "2026-11-28T00:00:00.000Z";
      yield* routines.reconcile();
      let paused = yield* routineOf(routine.task.id);
      assert.isFalse(paused.task.enabled);
      assert.isTrue(paused.pausedWithBot);

      world.bot.archivedAt = null;
      yield* routines.reconcile();
      paused = yield* routineOf(routine.task.id);
      assert.isTrue(paused.task.enabled);
      assert.isFalse(paused.pausedWithBot);
      assert.isTrue(paused.pendingChange?.enabled);

      // A pause Julio makes while the Bot is archived survives its restore.
      world.bot.archivedAt = "2026-11-29T00:00:00.000Z";
      yield* routines.reconcile();
      yield* (yield* ScheduledTaskService.ScheduledTaskService).setEnabled({
        id: routine.task.id,
        enabled: false,
      });
      world.bot.archivedAt = null;
      yield* routines.reconcile();
      paused = yield* routineOf(routine.task.id);
      assert.isFalse(paused.task.enabled);
      assert.isFalse(paused.pendingChange?.enabled);

      // Transient Bot or project read failures leave live routines enabled without a deletion reason,
      // while a confirmed Bot archive still pauses even when project lookup fails.
      yield* (yield* ScheduledTaskService.ScheduledTaskService).setEnabled({
        id: routine.task.id,
        enabled: true,
      });
      world.failNextBotProjectionRead();
      yield* routines.reconcile();
      for (const id of [routine.task.id, inProject.task.id]) {
        const entry = yield* routineOf(id);
        assert.isTrue(entry.task.enabled);
        assert.isNull(entry.disabledReason);
      }

      world.failNextProjectRead();
      yield* routines.reconcile();
      const live = yield* routineOf(inProject.task.id);
      assert.isTrue(live.task.enabled);
      assert.isNull(live.disabledReason);

      world.bot.archivedAt = "2026-11-30T00:00:00.000Z";
      world.failNextProjectRead();
      yield* routines.reconcile();
      const archivedDespiteProjectFault = yield* routineOf(inProject.task.id);
      assert.isFalse(archivedDespiteProjectFault.task.enabled);
      assert.isTrue(archivedDespiteProjectFault.pausedWithBot);
      assert.isNull(archivedDespiteProjectFault.disabledReason);
      world.bot.archivedAt = null;
      yield* routines.reconcile();

      world.deletedProjects.add(acme);
      yield* routines.reconcile();
      const projectGone = yield* routineOf(inProject.task.id);
      assert.isFalse(projectGone.task.enabled);
      assert.strictEqual(projectGone.disabledReason, "The routine's project was deleted.");

      world.bot.deletedAt = "2026-11-28T00:00:00.000Z";
      yield* routines.reconcile();
      const botGone = yield* routineOf(routine.task.id);
      assert.isFalse(botGone.task.enabled);
      assert.strictEqual(botGone.disabledReason, "The routine's Bot was deleted.");
    }),
  );
});

it.effect(
  "retries only deferred one-time occurrences after a transient thread-shell read failure",
  () => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const once = yield* routines.save(
          {
            botThreadId: botId,
            title: "One-off",
            prompt: "Check once.",
            schedule: { type: "once", runAt: "2026-11-28T00:00:00.000Z" },
          },
          { kind: "user" },
        );
        const recurring = yield* routines.save(
          { botThreadId: botId, title: "Hourly", prompt: "Check hourly." },
          { kind: "user" },
        );
        const threadId = ThreadId.make("thread:once-retry");
        yield* insertOccurrence(sql, {
          occurrenceId: commandFor(once.task.id, "once-1"),
          taskId: once.task.id,
          threadId,
          messageId: MessageId.make("message:once-1"),
          state: "launching",
          startedAt: "2026-11-28T00:00:00.000Z",
        });
        const reads = world.failThreadShellReads(threadId, 1);
        yield* routines.reconcile();
        assert.strictEqual(reads(), 1);
        assert.strictEqual(world.launched.length, 0);

        // A live recurring launch written after startup reconcile must not be abandoned by the retry.
        const liveLaunchingThread = ThreadId.make("thread:live-launching");
        yield* insertOccurrence(sql, {
          occurrenceId: commandFor(recurring.task.id, "live-1"),
          taskId: recurring.task.id,
          threadId: liveLaunchingThread,
          messageId: MessageId.make("message:live-1"),
          state: "launching",
          startedAt: "2026-11-28T00:00:05.000Z",
        });

        yield* TestClock.adjust("15 seconds");
        assert.strictEqual(world.launched.length, 1);
        assert.strictEqual(world.launched[0]!.threadId, threadId);
        const untouched = yield* findOccurrenceByThread(sql, liveLaunchingThread);
        assert.strictEqual(untouched?.state, "launching");
      }),
    );
  },
);

it.effect("counts a run handled once the Bot finishes the turn its wake started", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const routine = yield* routines.save(
        { botThreadId: botId, title: "CI", prompt: "Check CI." },
        { kind: "user" },
      );
      yield* scheduled.runNow({ id: routine.task.id });
      const runThread = world.launched.at(-1)!.threadId!;
      const workerRun = world.finishRun(runThread, "completed", "CI on main is red.");
      yield* routines.handleRunSettled({
        threadId: runThread,
        runId: workerRun.id,
        outcome: "completed",
      });
      const handled = routineOf(routine.task.id).pipe(
        Effect.map((listed) => listed.recentRuns?.[0]?.handled),
      );
      assert.isFalse(yield* handled);

      const wake = world.messages.get(botId)!.at(-1)!;
      const botRun = {
        id: RunId.make("run:bot:1"),
        ordinal: 1,
        userMessageId: wake.id,
        startedAt: DateTime.makeUnsafe(1),
        status: "running" as const,
      };
      world.runs.set(botId, [botRun]);
      yield* routines.handleRunSettled({ threadId: botId, runId: botRun.id, outcome: "completed" });
      assert.isFalse(yield* handled);

      world.finishRun(botId, "completed", "Told Julio CI is red.");
      assert.isFalse(
        yield* routines.handleRunSettled({
          threadId: botId,
          runId: botRun.id,
          outcome: "completed",
        }),
      );
      assert.isTrue(yield* handled);

      const report = world.startReportRun(runThread, "delegated");
      world.finishRun(runThread, "completed", "NEEDS JULIO NOW\nCI is still red after the retry.");
      yield* routines.handleRunSettled({
        threadId: runThread,
        runId: report.id,
        outcome: "completed",
      });
      yield* routines.handleRunSettled({ threadId: botId, runId: botRun.id, outcome: "completed" });
      assert.isFalse(yield* handled);
    }),
  );
});

it.effect.each(["known pending", "read fails through reconcile"] as const)(
  "defers recording a run result while background work is pending until its report finishes: %s",
  (shellRead) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Catch-up", prompt: "Merge and verify." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        const worker = world.launched[0]!.threadId!;
        world.threads.get(worker)!.pendingBackgroundTasks = [{ taskId: "verify", kind: "command" }];
        const first = world.finishRun(worker, "completed", "Verify is running in the background.");
        const failures = shellRead === "read fails through reconcile" ? 4 : 0;
        const failedReads = failures > 0 ? world.failThreadShellReads(worker, failures) : () => 0;
        const capture = Effect.gen(function* () {
          const row = yield* findOccurrenceByThread(sql, worker);
          return {
            state: row?.state,
            result: row?.resultText,
            wake: row?.wakeState,
            sends: world.sent.length,
          };
        });
        const handled = yield* routines.handleRunSettled({
          threadId: worker,
          runId: first.id,
          outcome: "completed",
        });
        const firstFailures = failedReads();
        const interim = yield* capture;
        yield* routines.reconcile();
        const throughReconcileFailures = failedReads();
        const stillPending = yield* capture;

        world.threads.get(worker)!.pendingBackgroundTasks = [];
        const report = world.startReportRun(worker);
        world.finishRun(worker, "completed", "The merge failed.");
        yield* routines.reconcile();
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: report.id,
          outcome: "completed",
        });
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: first.id,
          outcome: "completed",
        });
        const waiting = { state: "running", result: null, wake: "none", sends: 0 };
        assert.deepStrictEqual(
          {
            handled,
            firstFailures,
            throughReconcileFailures,
            interim,
            stillPending,
            final: yield* capture,
          },
          {
            handled: true,
            firstFailures: Math.min(failures, 2),
            throughReconcileFailures: failures,
            interim: waiting,
            stillPending: waiting,
            final: { state: "settled", result: "The merge failed.", wake: "sent", sends: 1 },
          },
        );
        assert.strictEqual(
          (yield* routineOf(routine.task.id)).lastResult?.text,
          "The merge failed.",
        );
        assert.lengthOf(world.sent, 1);
      }),
    );
  },
);

it.effect(
  "replaces a run result on a delegated report while ignoring non-routine follow-ups",
  () => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Catch-up", prompt: "Merge and verify." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        const worker = world.launched[0]!.threadId!;
        const first = world.finishRun(worker, "completed", "Verify is running in the background.");
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: first.id,
          outcome: "completed",
        });
        assert.strictEqual((yield* routineOf(routine.task.id)).lastResult?.kind, "attention");

        const report = world.startReportRun(worker, "delegated");
        world.finishRun(worker, "completed", "Merged and verified.\nNOTHING TO REPORT");
        const followUp = world.startReportRun(worker, { kind: "system" });
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: report.id,
          outcome: "completed",
        });
        world.finishRun(worker, "completed", "Looked into it.");
        assert.isFalse(
          yield* routines.handleRunSettled({
            threadId: worker,
            runId: followUp.id,
            outcome: "completed",
          }),
        );
        // Stale replay of the first turn does not overwrite the delegated report.
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: first.id,
          outcome: "completed",
        });
        const result = (yield* routineOf(routine.task.id)).lastResult;
        assert.strictEqual(result?.kind, "nothing");
        assert.strictEqual(result?.text, "Merged and verified.");
        assert.lengthOf(world.sent, 1);
      }),
    );
  },
);

it.effect("waits for a restart continuation and settles whether resumed or declined", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const resumedRoutine = yield* routines.save(
        { botThreadId: botId, title: "CI resumed", prompt: "Check CI." },
        { kind: "user" },
      );
      yield* scheduled.runNow({ id: resumedRoutine.task.id });
      const w1 = world.launched.at(-1)!.threadId!;
      const first1 = world.finishRun(w1, "interrupted", null);
      const release1 = world.holdRestart(first1.id);
      yield* routines.handleRunSettled({ threadId: w1, runId: first1.id, outcome: "interrupted" });
      assert.isNull((yield* routineOf(resumedRoutine.task.id)).lastResult);
      const resumed = world.startReportRun(w1, { kind: "system" });
      resumed.restartContinuationOfRunId = first1.id;
      release1();
      yield* routines.reconcile();
      assert.isNull((yield* routineOf(resumedRoutine.task.id)).lastResult);
      world.finishRun(w1, "completed", "CI on main is red.");
      assert.isTrue(
        yield* routines.handleRunSettled({ threadId: w1, runId: resumed.id, outcome: "completed" }),
      );
      assert.strictEqual(
        (yield* routineOf(resumedRoutine.task.id)).lastResult?.text,
        "CI on main is red.",
      );

      const declinedRoutine = yield* routines.save(
        { botThreadId: botId, title: "CI declined", prompt: "Check CI." },
        { kind: "user" },
      );
      yield* scheduled.runNow({ id: declinedRoutine.task.id });
      const w2 = world.launched.at(-1)!.threadId!;
      const first2 = world.finishRun(w2, "interrupted", null);
      const release2 = world.holdRestart(first2.id);
      yield* routines.handleRunSettled({ threadId: w2, runId: first2.id, outcome: "interrupted" });
      assert.isNull((yield* routineOf(declinedRoutine.task.id)).lastResult);
      release2();
      yield* routines.reconcile();
      assert.strictEqual((yield* routineOf(declinedRoutine.task.id)).lastResult?.kind, "failed");
    }),
  );
});

/**
 * Ends a catch-up routine run whose agent's verify last skipped on the maintenance lock, the way
 * `how` says, and returns the status the server recorded for the cycle.
 */
const catchUpCycleAfterSkip = (how: "continuation" | "cancelled work" | "continuation failed") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-routine-restart-" });
    const directory = path.join(home, "catch-up");
    yield* fs.makeDirectory(directory);
    const world = makeRoutineWorld();
    return yield* run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Nuko nightly catch-up", prompt: catchUpRoutinePrompt },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        const worker = world.launched.at(-1)!.threadId!;
        const startedAt = (yield* findOccurrenceByThread(sql, worker))!.startedAt;
        const cycle = `${DateTime.formatIsoDate(
          DateTime.makeZonedUnsafe(startedAt, { timeZone: DateTime.zoneMakeLocal() }),
        )}T01`;
        // The agent's verify loop met the updater's lock, then the update restarted the server.
        yield* fs.writeFileString(
          path.join(directory, "attempt.json"),
          JSON.stringify({
            id: "1d0f6ab4-2a43-4c8e-9a51-1e0f6b3c2d11",
            night: cycle.slice(0, 10),
            cycle,
            at: startedAt,
            threadId: worker,
            status: "skipped",
            step: null,
            reason: "Another maintenance job is running.",
            logPath: path.join(directory, "verify.log"),
            commit: null,
            upstream: { main: null },
          }),
        );
        const cut = world.finishRun(worker, "completed", "Retrying verify in the background.");
        if (how === "cancelled work") {
          // The server did not continue the run, and its restart cancelled the loop it awaited.
          cut.restartCancelledBackgroundWork = [
            { kind: "shell", label: "Retry verify", awaited: true },
          ];
          yield* routines.handleRunSettled({
            threadId: worker,
            runId: cut.id,
            outcome: "completed",
          });
        } else {
          const release = world.holdRestart(cut.id);
          yield* routines.handleRunSettled({
            threadId: worker,
            runId: cut.id,
            outcome: "completed",
          });
          const resumed = world.startReportRun(worker, { kind: "system" });
          resumed.restartContinuationOfRunId = cut.id;
          release();
          yield* routines.reconcile();
          const outcome = how === "continuation" ? "completed" : "failed";
          // Its new verify loop is not listed on the thread yet when the continuation ends.
          world.finishRun(worker, outcome, "The verify retry loop is running again.");
          yield* routines.handleRunSettled({ threadId: worker, runId: resumed.id, outcome });
        }
        const last = JSON.parse(yield* fs.readFileString(path.join(directory, "last.json")));
        assert.strictEqual(last.cycle, cycle);
        const notices = (yield* fs.exists(path.join(home, "maintenance-failures")))
          ? yield* fs.readDirectory(path.join(home, "maintenance-failures"))
          : [];
        return { status: last.status as string, notices: notices.length };
      }),
    ).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("keeps the catch-up cycle open when a restart cuts its agent after a skip", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* catchUpCycleAfterSkip("continuation"), {
      status: "skipped",
      notices: 0,
    });
    assert.deepStrictEqual(yield* catchUpCycleAfterSkip("cancelled work"), {
      status: "skipped",
      notices: 0,
    });
    // A provider error in the resumed turn still ends the cycle.
    assert.deepStrictEqual(yield* catchUpCycleAfterSkip("continuation failed"), {
      status: "failed",
      notices: 1,
    });
  }),
);

it.effect(
  "follows its Bot's model unless overridden, enforces Bot permissions, and preserves rate",
  () => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "PR queue", prompt: "Check the open PRs." },
          { kind: "bot" },
        );
        assert.isFalse(routine.ownModel);
        world.bot.modelSelection = cheaper;
        yield* scheduled.runNow({ id: routine.task.id });
        assert.deepStrictEqual(world.launched.at(-1)!.modelSelection, cheaper);

        // A Bot can set modelSelection and fallbackModelSelection from a non-Julio turn.
        const own = yield* routines.save(
          {
            id: routine.task.id,
            botThreadId: botId,
            modelSelection: model,
            fallbackModelSelection: cheaper,
          },
          { kind: "bot" },
        );
        assert.isTrue(own.ownModel);
        assert.deepStrictEqual(own.fallbackModel, cheaper);
        world.finishRun(world.launched.at(-1)!.threadId!, "completed", "NOTHING TO REPORT");
        yield* TestClock.adjust("1 second");
        yield* scheduled.runNow({ id: routine.task.id });
        assert.deepStrictEqual(world.launched.at(-1)!.modelSelection, model);

        // Model changes apply and reset failures in a non-Julio turn without widening rate or dream gates.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE nuko_routines SET consecutive_failures = 4 WHERE task_id = ${routine.task.id}`;
        const fastWithModel = yield* routines.save(
          {
            id: routine.task.id,
            botThreadId: botId,
            schedule: fifteenMinutes,
            modelSelection: cheaper,
          },
          { kind: "bot" },
        );
        assert.isNotNull(fastWithModel.pendingChange);
        assert.deepStrictEqual(fastWithModel.task.modelSelection, cheaper);
        assert.isTrue(fastWithModel.ownModel);
        const [failuresAfterModelChange] = yield* sql<{ readonly consecutive_failures: number }>`
          SELECT consecutive_failures FROM nuko_routines WHERE task_id = ${routine.task.id}
        `;
        assert.strictEqual(failuresAfterModelChange?.consecutive_failures, 0);
        const botDream = yield* routines
          .save({ botThreadId: botId, kind: "dream", enabled: true }, { kind: "bot" })
          .pipe(Effect.flip);
        assert.include(botDream.message, "Only the user can turn on");

        // Saving a model preserves a pending fast schedule; resetting returns to Bot's model.
        const reset = yield* routines.save(
          { id: routine.task.id, botThreadId: botId, modelSelection: null },
          { kind: "bot" },
        );
        assert.isFalse(reset.ownModel);
        assert.deepStrictEqual(reset.pendingChange?.schedule, fifteenMinutes);

        // A heartbeat takes a model and fallback of its own from a non-Julio turn, and gives them back.
        world.bot.modelSelection = model;
        const heartbeat = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "user" },
        );
        assert.isFalse(heartbeat.ownModel);
        const ownHeartbeat = yield* routines.save(
          {
            id: heartbeat.task.id,
            botThreadId: botId,
            modelSelection: cheaper,
            fallbackModelSelection: model,
          },
          { kind: "bot" },
        );
        assert.isTrue(ownHeartbeat.ownModel);
        assert.deepStrictEqual(ownHeartbeat.task.modelSelection, cheaper);
        assert.deepStrictEqual(ownHeartbeat.fallbackModel, model);
        yield* scheduled.runNow({ id: heartbeat.task.id });
        assert.deepStrictEqual(world.launched.at(-1)!.modelSelection, cheaper);
        const settingsHeartbeat = yield* routines.save(
          {
            id: heartbeat.task.id,
            botThreadId: botId,
            modelSelection: null,
            fallbackModelSelection: null,
          },
          { kind: "bot" },
        );
        assert.isFalse(settingsHeartbeat.ownModel);
        assert.isUndefined(settingsHeartbeat.fallbackModel);
        assert.deepStrictEqual(settingsHeartbeat.task.modelSelection, model);
      }),
    );
  },
);

it.effect(
  "gives runs their Bot's servers, and a webhook's runs only once the user allows it",
  () => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const clock = yield* routines.save(
          { botThreadId: botId, title: "PR queue", prompt: "Check the open PRs." },
          { kind: "bot" },
        );
        assert.isUndefined(clock.botServers);
        yield* scheduled.runNow({ id: clock.task.id });
        const clockRun = world.launched.at(-1)!.threadId!;
        assert.deepStrictEqual(yield* routineRunOwner(sql, clockRun), {
          botThreadId: botId,
          servers: true,
        });

        const hook = yield* routines.save(
          {
            botThreadId: botId,
            title: "Mail",
            prompt: "Sort mail.",
            schedule: { type: "webhook" },
          },
          { kind: "bot" },
        );
        assert.isFalse(hook.botServers);
        const hookRun = ThreadId.make("thread:hook-run");
        yield* insertOccurrence(sql, {
          occurrenceId: `scheduled-task:${hook.task.id}:webhook:delivery-1`,
          taskId: hook.task.id,
          threadId: hookRun,
          messageId: null,
          state: "launching",
          startedAt: "2026-12-01T00:00:00.000Z",
        });
        assert.isFalse((yield* routineRunOwner(sql, hookRun))!.servers);

        const refused = yield* routines
          .save(
            { id: hook.task.id, botThreadId: botId, botServers: true },
            { kind: "bot", julioMessageId: "message:julio" },
          )
          .pipe(Effect.flip);
        assert.include(refused.message, "Only the user");
        const allowed = yield* routines.save(
          { id: hook.task.id, botThreadId: botId, botServers: true },
          { kind: "user" },
        );
        assert.isTrue(allowed.botServers);
        assert.strictEqual(allowed.webhookEveryMs, hook.webhookEveryMs);
        assert.isTrue((yield* routineRunOwner(sql, hookRun))!.servers);
        yield* routines.save(
          { id: hook.task.id, botThreadId: botId, botServers: false },
          { kind: "user" },
        );
        assert.isFalse((yield* routineRunOwner(sql, hookRun))!.servers);
        // The run's own trigger counts, not the routine's schedule now.
        yield* routines.save(
          { id: hook.task.id, botThreadId: botId, schedule: fifteenMinutes },
          { kind: "user" },
        );
        assert.isFalse((yield* routineRunOwner(sql, hookRun))!.servers);
        yield* routines.save(
          { id: hook.task.id, botThreadId: botId, botServers: true },
          { kind: "user" },
        );
        assert.isTrue((yield* routineOf(hook.task.id)).botServers);
      }),
    );
  },
);

it.effect("retains newest finished runs, active runs, and lastStartedAt in routineStore", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRoutineTables(sql);
    const taskId = ScheduledTaskId.make("scheduled-task:half-hourly");
    const at = (index: number) =>
      DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 0, 1) + index * 1_800_000));
    yield* insertOccurrence(sql, {
      occurrenceId: "run-stuck",
      taskId,
      threadId: null,
      messageId: null,
      state: "launching",
      startedAt: at(0),
    });
    yield* insertOccurrence(sql, {
      occurrenceId: "run-last-started",
      taskId,
      threadId: null,
      messageId: null,
      state: "launching",
      startedAt: at(0.5),
    });
    yield* sql`UPDATE nuko_routine_runs SET state = 'settled' WHERE occurrence_id = 'run-last-started'`;
    for (let index = 1; index <= 130; index += 1) {
      yield* insertOccurrence(sql, {
        occurrenceId: `run-${index}`,
        taskId,
        threadId: null,
        messageId: null,
        state: "skipped",
        startedAt: at(index),
        skipReason: `Skip ${index}`,
      });
    }
    const rows = yield* sql<{ occurrence_id: string }>`
      SELECT occurrence_id FROM nuko_routine_runs ORDER BY started_at
    `;
    assert.strictEqual(rows.length, 102);
    assert.strictEqual(rows[0]?.occurrence_id, "run-stuck");
    assert.strictEqual(rows[1]?.occurrence_id, "run-last-started");
    assert.strictEqual(rows[2]?.occurrence_id, "run-31");
    assert.strictEqual(yield* lastStartedAt(sql, taskId), at(0.5));
    const recent = (yield* recentOccurrences(sql, 2)).get(taskId) ?? [];
    assert.deepStrictEqual(
      recent.map((entry) => [entry.state, entry.text]),
      [
        ["skipped", "Skip 130"],
        ["skipped", "Skip 129"],
        ["launching", ""],
      ],
    );
    assert.strictEqual(typeof routineChatEvent, "function");
    assert.strictEqual(typeof decorateBots, "function");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "retries a nightly dream whose run failed before it started, and settles the retry's own early failure",
  () => {
    const world = makeRoutineWorld();
    const opencode = ProviderInstanceId.make("opencode");
    const ember = { instanceId: opencode, model: "opencode/muse-ember-1.1-free" };
    const flash = { instanceId: opencode, model: "px/go-deepseek-v4.1-flash" };
    const provider = {
      instanceId: opencode,
      driver: ProviderDriverKind.make("opencode"),
      enabled: true,
      installed: true,
      version: "1.19.5",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-10T00:00:00.000Z",
      models: [ember.model, flash.model].map((slug) => ({ slug, name: slug, isCustom: false })),
    };
    const taskId = ScheduledTaskId.make("task:dream");
    const worker = ThreadId.make("thread:dream-worker");
    const occurrenceId = "occ:dream";
    const promptId = MessageId.make("msg:dream");
    world.addThread(worker, { groupedUnderThreadId: botId, modelSelection: ember });
    world.messages.set(worker, [
      {
        id: promptId,
        runId: RunId.make("run:dream:1"),
        role: "user",
        text: "dream prompt",
        createdAt: DateTime.makeUnsafe(1),
        createdBy: "user",
        creationSource: "server",
      } as never,
    ]);
    // A run whose session could not open: failed, with a provider error, never started.
    const failBeforeStart = (id: RunId, ordinal: number, userMessageId: MessageId) => {
      world.runs.set(worker, [
        ...(world.runs.get(worker) ?? []),
        {
          id,
          ordinal,
          userMessageId,
          startedAt: null,
          status: "failed",
          modelSelection: ordinal === 1 ? ember : flash,
          rootNodeId: `node:${id}`,
        },
      ]);
      world.turnItems.set(worker, [
        ...(world.turnItems.get(worker) ?? []),
        {
          id: TurnItemId.make(`error:${id}`),
          type: "error",
          status: "failed",
          runId: id,
          nodeId: `node:${id}`,
          ordinal: 1,
          updatedAt: DateTime.makeUnsafe(2),
          failure: { message: "session could not open", class: "unknown" },
        } as never,
      ]);
      return world.deliverDomainEvent({
        type: "run.updated",
        threadId: worker,
        payload: {
          id,
          status: "failed",
          startedAt: null,
          completedAt: DateTime.makeUnsafe(3),
        },
      } as never);
    };
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* RoutineService.RoutineService;
      yield* insertRoutineOwner(sql, taskId, botId, "dream");
      yield* updateRoutineOwner(sql, taskId, { fallbackModel: flash });
      yield* insertOccurrence(sql, {
        occurrenceId,
        taskId,
        threadId: worker,
        messageId: promptId,
        state: "launching",
        startedAt: "2026-12-10T07:30:00.000Z",
      });
      yield* markOccurrence(sql, occurrenceId, "running");
      yield* world.domainEventsStarted;

      yield* failBeforeStart(RunId.make("run:dream:1"), 1, promptId);
      assert.lengthOf(world.dispatched, 1);
      assert.strictEqual(world.dispatched[0]!.messageId, nukoDreamFallbackMessageId(occurrenceId));
      assert.deepStrictEqual(world.dispatched[0]!.modelSelection, flash);
      assert.strictEqual((yield* findOccurrence(sql, occurrenceId))?.state, "running");

      yield* failBeforeStart(
        RunId.make("run:dream:2"),
        2,
        nukoDreamFallbackMessageId(occurrenceId),
      );
      const settled = yield* findOccurrence(sql, occurrenceId);
      assert.strictEqual(settled?.state, "settled");
      assert.strictEqual(settled?.resultKind, "failed");
      assert.lengthOf(world.dispatched, 1);
    }).pipe(
      Effect.provide(world.layer),
      Effect.provideService(ServerActivation, Effect.void),
      Effect.provideService(ProviderRegistry, {
        getProviders: Effect.succeed([provider]),
      } as never),
      Effect.provide(SqlitePersistence.layerMemory),
    );
  },
);

it.effect(
  "disables an active pre-check binding when a routine's prompt or project is edited",
  () => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { routines } = yield* services;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "CI Check", prompt: "Check CI queue.", projectId: acme },
          { kind: "user", by: "page" },
        );
        const initialHash = yield* readRoutineDefinitionHash(sql, routine.task.id);
        yield* upsertRoutinePreCheckBinding(sql, {
          taskId: routine.task.id,
          botThreadId: botId,
          preCheckRecipeId: "rcp-edit-test",
          params: {},
          routineDefinitionHash: initialHash,
          enabled: true,
        });
        assert.isTrue((yield* getRoutinePreCheckBinding(sql, routine.task.id))?.enabled);

        // Editing the prompt rotates routine_definition_hash and disables the stale pre-check binding.
        yield* routines.save(
          {
            id: routine.task.id,
            botThreadId: botId,
            prompt: "Check CI queue and release blockers.",
          },
          { kind: "user", by: "page" },
        );
        const afterPromptEdit = yield* getRoutinePreCheckBinding(sql, routine.task.id);
        assert.isNotNull(afterPromptEdit);
        assert.isFalse(afterPromptEdit?.enabled);

        // Re-bind for the new definition, then edit projectId: binding must be disabled again.
        const updatedHash = yield* readRoutineDefinitionHash(sql, routine.task.id);
        assert.notStrictEqual(updatedHash, initialHash);
        yield* upsertRoutinePreCheckBinding(sql, {
          taskId: routine.task.id,
          botThreadId: botId,
          preCheckRecipeId: "rcp-edit-test",
          params: {},
          routineDefinitionHash: updatedHash,
          enabled: true,
        });
        assert.isTrue((yield* getRoutinePreCheckBinding(sql, routine.task.id))?.enabled);

        yield* routines.save(
          {
            id: routine.task.id,
            botThreadId: botId,
            projectId: null,
          },
          { kind: "user", by: "page" },
        );
        const afterProjectEdit = yield* getRoutinePreCheckBinding(sql, routine.task.id);
        assert.isFalse(afterProjectEdit?.enabled);
      }),
    );
  },
);

it.effect("a routine that keeps failing to start wakes its Bot from the second failure", () => {
  const world = makeRoutineWorld();
  // Each delivery carries its own id; only the error's shape decides "the same error".
  const deliveryIds = new Map([
    ["160,519", "0f8e2a64-1b3c-4d5e-8f90-a1b2c3d4e5f6"],
    ["160,602", "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d"],
    ["160,700", "11223344-5566-4778-8899-aabbccddeeff"],
  ]);
  const oversized = (size: string) =>
    `Message exceeds 120,000 characters after expanding quotes (it has ${size}). Shorten it and try again. Delivery ${deliveryIds.get(size) ?? "none"}.`;
  const nextLaunchFailureWake: Effect.Effect<string> = world.nextSent.pipe(
    Effect.filterOrElse(
      (text) => text.includes("failed to start"),
      () => nextLaunchFailureWake,
    ),
  );
  return Effect.gen(function* () {
    const { routines, scheduled } = yield* services;
    const sql = yield* SqlClient.SqlClient;
    const wakeStates = sql<{ wake_state: string }>`
      SELECT wake_state FROM nuko_routine_runs ORDER BY started_at ASC, rowid ASC
    `.pipe(Effect.map((rows) => rows.map((row) => row.wake_state)));
    const heartbeat = yield* routines.save(
      { botThreadId: botId, kind: "heartbeat" },
      { kind: "bot" },
    );
    const fail = (cause: string) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("1 second");
        world.failLaunches({ cause });
        yield* Effect.exit(scheduled.runNow({ id: heartbeat.task.id }));
      });

    yield* fail(oversized("160,519"));
    assert.deepStrictEqual(yield* wakeStates, ["none"]);
    const first = (yield* routineOf(heartbeat.task.id)).recentRuns?.[0];
    assert.strictEqual(first?.state, "abandoned");
    assert.include(first?.text, "it has 160,519");

    yield* fail(oversized("160,602"));
    const wake = yield* nextLaunchFailureWake;
    assert.include(wake, `(scheduledTaskId ${heartbeat.task.id}) failed to start 2 times`);
    assert.include(wake, "it has 160,602");

    // The same error a third time stays quiet: the Bot already knows.
    yield* fail(oversized("160,700"));
    assert.strictEqual((yield* wakeStates).at(-1), "none");

    // A different error wakes it again at once.
    yield* fail("Project no longer exists.");
    assert.include(yield* nextLaunchFailureWake, "failed to start 4 times");
    assert.deepStrictEqual(yield* wakeStates, ["none", "sent", "none", "sent"]);

    // A run dropped at a restart ends the row, so the same error twice more wakes the Bot again.
    yield* TestClock.adjust("1 second");
    yield* insertOccurrence(sql, {
      occurrenceId: "occurrence:restart",
      taskId: heartbeat.task.id,
      threadId: null,
      messageId: null,
      state: "launching",
      startedAt: DateTime.formatIso(yield* DateTime.now),
    });
    yield* markOccurrence(
      sql,
      "occurrence:restart",
      "abandoned",
      "The server restarted before this run started.",
    );
    yield* fail("Project no longer exists.");
    yield* fail("Project no longer exists.");
    assert.include(yield* nextLaunchFailureWake, "failed to start 2 times");
  }).pipe(
    Effect.provide(world.layer),
    Effect.provideService(ServerActivation, Effect.void),
    Effect.provide(SqlitePersistence.layerMemory),
  );
});
