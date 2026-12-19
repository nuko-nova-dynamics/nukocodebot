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
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { nukoIsOwnerMessage } from "../botCreateTool.ts";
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
  lastStartedAt,
  markOccurrence,
  recentOccurrences,
  routineRunOwner,
} from "./routineStore.ts";
import { routineLaunches } from "./routineTasks.ts";
import { decorateBots } from "./routineWakes.ts";
import {
  getRoutinePreCheckBinding,
  listDreamReports,
  readRoutineDefinitionHash,
  upsertRoutinePreCheckBinding,
} from "../rsi/store.ts";
import {
  fifteenMinutes,
  fiveMinutes,
  cheaper,
  run,
  services,
  routineOf,
  catchUpCycleAfterSkip,
  catchUpFailureSettledByBothPaths,
  catchUpFailureAfterLastWriteFailure,
  catchUpFailureWithFailedSettlement,
  catchUpFailureOutboxAcrossRestart,
} from "./RoutineService.testkit.ts";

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
          { kind: "bot", ownerMessageId: "message:alex" },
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

        // Webhook rate: held from non-Alex turn, stale card rejected, Alex turn & user immediate.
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

        const ownerFast = yield* routines.save(
          { botThreadId: botId, id: hook.task.id, webhookEveryMs: fiveMinutes },
          { kind: "bot", ownerMessageId: "message:alex" },
        );
        assert.isNull(ownerFast.pendingChange);
        assert.strictEqual(ownerFast.webhookEveryMs, fiveMinutes);
        assert.strictEqual(ownerFast.approval?.by, "message");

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
              { kind: "bot", ownerMessageId: "message:alex" },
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
              { kind: "bot", ownerMessageId: "message:alex" },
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
        { kind: "bot", ownerMessageId: "message:alex" },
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
        assert.isFalse(nukoIsOwnerMessage(world.messages.get(botId)!.at(-1)!));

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

      // A pause Alex makes while the Bot is archived survives its restore.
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

      world.finishRun(botId, "completed", "Told Alex CI is red.");
      assert.isFalse(
        yield* routines.handleRunSettled({
          threadId: botId,
          runId: botRun.id,
          outcome: "completed",
        }),
      );
      assert.isTrue(yield* handled);

      const report = world.startReportRun(runThread, "delegated");
      world.finishRun(runThread, "completed", "NEEDS ALEX NOW\nCI is still red after the retry.");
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
    assert.deepStrictEqual(yield* catchUpCycleAfterSkip("continuation failed before start"), {
      status: "failed",
      notices: 1,
    });
    assert.deepStrictEqual(
      yield* catchUpCycleAfterSkip("continuation failed before start while retrying"),
      {
        status: "failed",
        notices: 1,
      },
    );
  }),
);

it.effect(
  "settles a failed catch-up continuation once when startup reconciliation and the event handler race",
  () =>
    Effect.gen(function* () {
      const result = yield* catchUpFailureSettledByBothPaths();
      assert.strictEqual(result.state, "settled");
      assert.strictEqual(result.resultKind, "failed");
      assert.strictEqual(result.lastStatus, "failed");
      assert.strictEqual(result.settledRows, 1);
      assert.strictEqual(result.notices, 1);
    }),
);

it.effect(
  "delivers a catch-up failure notice once after a failed last.json write, settling once",
  () =>
    Effect.gen(function* () {
      const result = yield* catchUpFailureAfterLastWriteFailure();
      assert.strictEqual(result.beforeSettled, "settled");
      assert.isFalse(result.beforeQueueExists);
      assert.deepStrictEqual(result.beforeNoticeFiles, []);
      assert.strictEqual(result.afterRetryNoticeFiles.length, 1);
      assert.match(result.afterRetryNoticeFiles[0] ?? "", /^[a-f0-9-]{36}\.json$/);
      assert.deepStrictEqual(result.afterSecondRetryNoticeFiles, result.afterRetryNoticeFiles);
      assert.strictEqual(result.lastStatus, "failed");
      assert.strictEqual(result.settledRows, 1);
      assert.strictEqual(result.outboxRows, 0);
      assert.strictEqual(result.sent, 0);
    }),
);

it.effect("sends no catch-up notice when the settlement transaction fails", () =>
  Effect.gen(function* () {
    const result = yield* catchUpFailureWithFailedSettlement();
    assert.isFalse(result.handled);
    assert.strictEqual(result.state, "running");
    assert.isNull(result.lastResult);
    assert.strictEqual(result.outboxRows, 0);
    assert.isFalse(result.queueExists);
    assert.isFalse(result.lastExists);
    assert.strictEqual(result.sent, 0);
  }),
);

it.effect("delivers a committed catch-up notice once on startup after a restart", () =>
  Effect.gen(function* () {
    const result = yield* catchUpFailureOutboxAcrossRestart();
    assert.strictEqual(result.firstSettled, "settled");
    assert.strictEqual(result.firstOutboxRows, 1);
    assert.isFalse(result.firstQueueExists);
    assert.strictEqual(result.firstSent, 0);
    assert.strictEqual(result.secondOutboxRows, 0);
    assert.strictEqual(result.lastStatus, "failed");
    assert.strictEqual(result.noticeFiles.length, 1);
    assert.match(result.noticeFiles[0] ?? "", /^[a-f0-9-]{36}\.json$/);
  }),
);

it.effect("settles a restart continuation failure with its reason unless a retry is due", () => {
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
      const worker = world.launched.at(-1)!.threadId!;
      const first = world.finishRun(worker, "interrupted", null);
      const release = world.holdRestart(first.id);
      yield* routines.handleRunSettled({
        threadId: worker,
        runId: first.id,
        outcome: "interrupted",
      });
      const retryHold = world.holdRestart(RunId.make(`run:${worker}:2`));
      const failed = world.startReportRun(worker, { kind: "system" });
      failed.restartContinuationOfRunId = first.id;
      (failed as { startedAt: DateTime.Utc | null }).startedAt = null;
      world.finishRun(worker, "failed", null);
      world.turnItems.set(worker, [
        {
          type: "error",
          status: "failed",
          runId: failed.id,
          nodeId: failed.rootNodeId,
          id: TurnItemId.make("err-continuation"),
          ordinal: 1,
          updatedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now)),
          failure: { class: "permission_error", message: "Provider session requires sign-in." },
        } as never,
      ]);
      release();
      yield* routines.handleRunSettled({
        threadId: worker,
        runId: failed.id,
        outcome: "failed",
      });
      assert.isNull((yield* routineOf(routine.task.id)).lastResult);

      const retried = world.startReportRun(worker, { kind: "system" });
      retried.restartContinuationOfRunId = failed.id;
      retryHold();
      yield* routines.reconcile();
      world.finishRun(worker, "completed", "CI is green.");
      yield* routines.handleRunSettled({
        threadId: worker,
        runId: retried.id,
        outcome: "completed",
      });
      assert.strictEqual((yield* routineOf(routine.task.id)).lastResult?.text, "CI is green.");
    }),
  );
});

it.effect("settles a restart continuation that failed before starting with its error", () => {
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
      const worker = world.launched.at(-1)!.threadId!;
      const first = world.finishRun(worker, "interrupted", null);
      const release = world.holdRestart(first.id);
      yield* routines.handleRunSettled({
        threadId: worker,
        runId: first.id,
        outcome: "interrupted",
      });
      const failed = world.startReportRun(worker, { kind: "system" });
      failed.restartContinuationOfRunId = first.id;
      (failed as { startedAt: DateTime.Utc | null }).startedAt = null;
      world.finishRun(worker, "failed", null);
      world.turnItems.set(worker, [
        {
          type: "error",
          status: "failed",
          runId: failed.id,
          nodeId: failed.rootNodeId,
          id: TurnItemId.make("err-continuation"),
          ordinal: 1,
          updatedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now)),
          failure: { class: "permission_error", message: "Provider session requires sign-in." },
        } as never,
      ]);
      release();
      yield* routines.handleRunSettled({
        threadId: worker,
        runId: failed.id,
        outcome: "failed",
      });
      const result = (yield* routineOf(routine.task.id)).lastResult;
      assert.strictEqual(result?.kind, "failed");
      assert.include(result?.text ?? "", "Provider session requires sign-in.");
      assert.lengthOf(world.sent, 1);
    }),
  );
});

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

        // A Bot can set modelSelection and fallbackModelSelection from a non-Alex turn.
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

        // Model changes apply and reset failures in a non-Alex turn without widening rate or dream gates.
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

        // A heartbeat takes a model and fallback of its own from a non-Alex turn, and gives them back.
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
            { kind: "bot", ownerMessageId: "message:alex" },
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

it.effect.each([
  { status: "failed", afterShutdown: false, stopRequested: false },
  { status: "cancelled", afterShutdown: false, stopRequested: false },
  { status: "cancelled", afterShutdown: true, stopRequested: false },
  { status: "cancelled", afterShutdown: true, stopRequested: true },
] as const)(
  "settles nightly dreams after failure, cancellation, or an explicit Stop request %j",
  ({ status, afterShutdown, stopRequested }) => {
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
    const worker = ThreadId.make("thread:dream-worker");
    const occurrenceId = "occ:dream";
    const promptId = MessageId.make("msg:dream");
    const primaryRunId = RunId.make("run:dream:1");
    const fallbackRunId = RunId.make("run:dream:2");
    const fallbackMessageId = nukoDreamFallbackMessageId(occurrenceId);
    const requestedAt = "2026-12-10T07:36:22.061Z";
    const startedAt = DateTime.makeUnsafe("2026-12-10T07:36:27.026Z");
    const completedAt = DateTime.makeUnsafe("2026-12-10T07:49:45.762Z");
    world.addThread(worker, { groupedUnderThreadId: botId, modelSelection: ember });
    world.messages.set(worker, [
      {
        id: promptId,
        runId: primaryRunId,
        role: "user",
        text: "dream prompt",
        createdAt: DateTime.makeUnsafe(requestedAt),
        createdBy: "user",
        creationSource: "server",
      } as never,
    ]);
    const endRun = (
      id: RunId,
      ordinal: number,
      userMessageId: MessageId,
      status: "failed" | "cancelled" | "completed",
      startedAt: DateTime.Utc | null = null,
    ) => {
      world.runs.set(worker, [
        ...(world.runs.get(worker) ?? []),
        {
          id,
          ordinal,
          userMessageId,
          startedAt,
          status,
          modelSelection: ordinal === 1 ? ember : flash,
          rootNodeId: `node:${id}`,
        },
      ]);
      return {
        type: "run.updated",
        threadId: worker,
        payload: {
          id,
          status,
          startedAt,
          completedAt,
        },
      } as const;
    };
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const routines = yield* RoutineService.RoutineService;
      const { task } = yield* routines.save(
        { botThreadId: botId, kind: "dream", modelSelection: ember, fallbackModelSelection: flash },
        { kind: "user" },
      );
      yield* insertOccurrence(sql, {
        occurrenceId,
        taskId: task.id,
        threadId: worker,
        messageId: promptId,
        state: "launching",
        startedAt: requestedAt,
      });
      yield* markOccurrence(sql, occurrenceId, "running");
      yield* world.domainEventsStarted;

      const primary = endRun(primaryRunId, 1, promptId, status, afterShutdown ? startedAt : null);
      if (stopRequested) {
        world.turnItems.set(worker, [
          { type: "run_interrupt_request", status: "completed", runId: primaryRunId } as never,
        ]);
      }
      // After shutdown, the run is already cancelled when the service reconciles its occurrence.
      if (afterShutdown) yield* routines.reconcile();
      else yield* world.deliverDomainEvent(primary as never);
      if (stopRequested) {
        assert.lengthOf(world.dispatched, 0, "fallback dispatch count after Stop");
        assert.strictEqual((yield* findOccurrence(sql, occurrenceId))?.state, "settled");
        return;
      }
      assert.lengthOf(world.dispatched, 1, "fallback dispatch count");
      assert.strictEqual(world.dispatched[0]!.messageId, fallbackMessageId);
      assert.strictEqual(world.dispatched[0]!.requireUnstoppedRunId, primaryRunId);
      assert.deepStrictEqual(world.dispatched[0]!.modelSelection, flash);
      assert.strictEqual((yield* findOccurrence(sql, occurrenceId))?.state, "running");

      if (afterShutdown) {
        yield* sql`
          INSERT INTO nuko_dream_runs (
            occurrence_id, task_id, bot_thread_id, owner_messages_json, note_slugs_json, created_at
          ) VALUES (${occurrenceId}, ${task.id}, ${botId}, '[]', '[]', ${requestedAt})
        `;
        endRun(fallbackRunId, 2, fallbackMessageId, "completed", completedAt);
        world.finishRun(worker, "completed", "NOTHING TO REPORT");
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: fallbackRunId,
          outcome: "completed",
        });
      } else {
        yield* world.deliverDomainEvent(
          endRun(fallbackRunId, 2, fallbackMessageId, status) as never,
        );
      }
      const settled = yield* findOccurrence(sql, occurrenceId);
      assert.strictEqual(settled?.state, "settled");
      assert.strictEqual(settled?.resultKind, afterShutdown ? "nothing" : "failed");
      yield* routines.handleRunSettled({ threadId: worker, runId: primaryRunId, outcome: status });
      assert.lengthOf(world.dispatched, 1);
      if (afterShutdown) {
        const reports = yield* listDreamReports(sql, botId);
        assert.strictEqual(
          reports.find((report) => report.occurrenceId === occurrenceId)?.status,
          "completed",
        );
      }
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
