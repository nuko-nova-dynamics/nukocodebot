import { assert, it } from "@effect/vitest";
import {
  MessageId,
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
import { ServerActivation } from "../../serverActivation.ts";
import { nukoIsJulioMessage } from "../botCreateTool.ts";
import { routineRunCheck } from "./routineQuiet.ts";
import * as RoutineService from "./RoutineService.ts";
import { acme, botId, commandFor, makeRoutineWorld, model, scratch } from "./RoutineTestkit.ts";
import {
  findOccurrenceByThread,
  insertOccurrence,
  lastStartedAt,
  routineRunOwner,
} from "./routineStore.ts";
import { routineLaunches } from "./routineTasks.ts";

const fifteenMinutes = { type: "interval", everyMs: 15 * 60_000 } as const;

/** Each test parks the scheduler and the startup reconcile, and drives them itself. */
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
      // Clients keep the worker quiet from the moment it is chosen.
      const listed = yield* routines.list();
      assert.includeMembers([...listed.runThreadIds], [first!.threadId!, second!.threadId!]);
      const isRoutineRun = yield* routineRunCheck;
      assert.isTrue(yield* isRoutineRun(first!.threadId!));
      assert.isFalse(yield* isRoutineRun(botId));
    }),
  );
});

const verifiedResult = "Fixture validation exited 1; review the failing case.";
const quietResult = "Fixture validation passed.\nNOTHING TO REPORT";
const progressText = "Still checking optional fixture notes.";
it.effect.each([
  {
    name: "preserves the completed result despite a same-time commentary quiet marker",
    reply: verifiedResult,
    commentary: "NOTHING TO REPORT",
    labelled: true,
    sameTime: true,
    kind: "attention",
    text: verifiedResult,
    exitCode: 1,
    wakes: 1,
  },
  {
    name: "keeps a genuinely quiet final result quiet despite later commentary",
    reply: quietResult,
    commentary: progressText,
    labelled: true,
    sameTime: false,
    kind: "nothing",
    text: "Fixture validation passed.",
    exitCode: 0,
    wakes: 0,
  },
  {
    name: "retains the legacy result with mixed provider phase metadata",
    reply: quietResult,
    commentary: verifiedResult,
    labelled: "final-only",
    sameTime: false,
    kind: "attention",
    text: verifiedResult,
    exitCode: 1,
    wakes: 1,
  },
  {
    name: "retains the last reply for a legacy routine with no provider phase metadata",
    reply: progressText,
    commentary: verifiedResult,
    labelled: false,
    sameTime: false,
    kind: "attention",
    text: verifiedResult,
    exitCode: 1,
    wakes: 1,
  },
] as const)("$name", (scenario) => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const routine = yield* routines.save(
        { botThreadId: botId, title: "Fixture validation", prompt: "Check the fixture." },
        { kind: "user" },
      );
      yield* scheduled.runNow({ id: routine.task.id });
      const threadId = world.launched.at(-1)!.threadId!;
      const settled = world.finishRun(threadId, "completed", scenario.reply);
      const messages = world.messages.get(threadId)!;
      const reply = messages.at(-1)!;
      const commentary = {
        ...reply,
        id: MessageId.make("z-later-assistant-message"),
        text: scenario.commentary,
        createdAt: DateTime.makeUnsafe(
          DateTime.toEpochMillis(reply.createdAt) + (scenario.sameTime ? 0 : 1),
        ),
      };
      messages.push(commentary);
      if (scenario.labelled) {
        const itemBase = {
          threadId,
          runId: settled.id,
          title: null,
          nodeId: null,
          parentItemId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          startedAt: reply.createdAt,
          completedAt: reply.createdAt,
          updatedAt: reply.createdAt,
        };
        world.turnItems.set(threadId, [
          {
            ...itemBase,
            id: TurnItemId.make("fixture-command"),
            ordinal: 1,
            status: scenario.exitCode === 0 ? "completed" : "failed",
            type: "command_execution",
            input: "Synthetic validation, never executed",
            exitCode: scenario.exitCode,
          },
          ...([reply, commentary] as const).map((message, index): OrchestrationV2TurnItem => ({
            ...itemBase,
            id: TurnItemId.make(`assistant:${message.id}`),
            ordinal: index + 2,
            status: "completed",
            type: "assistant_message",
            ...(index === 0
              ? { phase: "final_answer" }
              : scenario.labelled === true
                ? { phase: "commentary" }
                : {}),
            messageId: message.id,
            text: message.text,
            streaming: false,
          })),
        ]);
      }

      const settlement = { threadId, runId: settled.id, outcome: "completed" as const };
      yield* routines.handleRunSettled(settlement);
      yield* routines.handleRunSettled(settlement);

      const stored = (yield* routineOf(routine.task.id)).lastResult;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "user" },
      );
      yield* TestClock.adjust("1 second");
      yield* scheduled.runNow({ id: heartbeat.task.id });
      const nextPrompt = world.launched.at(-1)!.initialMessage!.text;
      const nextResultLine = nextPrompt
        .split("\n")
        .find((line) => line.includes('"Fixture validation":'));
      assert.deepStrictEqual(
        {
          kind: stored?.kind,
          text: stored?.text,
          wakes: world.sent.length,
          wakeHasResult: world.sent.some(({ text }) => text.includes(scenario.text)),
          nextHasResult: nextResultLine?.includes(scenario.text),
          nextHasKind: nextResultLine?.includes(`": ${scenario.kind} at`),
        },
        {
          kind: scenario.kind,
          text: scenario.text,
          wakes: scenario.wakes,
          wakeHasResult: scenario.wakes > 0,
          nextHasResult: true,
          nextHasKind: true,
        },
      );
    }),
  );
});

it.effect("holds a Bot's faster-than-hourly change for the user's approval (1)", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      // A new fast routine exists but stays off until approved.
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

      // Renaming it while it waits keeps the request on, though its task is still off.
      const renamed = yield* routines.save(
        { botThreadId: botId, id: created.task.id, title: "Deploy queue" },
        { kind: "bot" },
      );
      assert.isTrue(renamed.pendingChange?.enabled);
      assert.strictEqual(renamed.pendingChange?.title, "Deploy queue");
      assert.isFalse(renamed.task.enabled);

      // Revising the requested clock keeps the request on, though its task is still held off.
      const revised = yield* routines.save(
        {
          botThreadId: botId,
          id: created.task.id,
          schedule: { type: "interval", everyMs: 20 * 60_000 },
        },
        { kind: "bot" },
      );
      assert.isTrue(revised.pendingChange?.enabled);
      assert.isFalse(revised.task.enabled);
      yield* routines.save(
        { botThreadId: botId, id: created.task.id, schedule: fifteenMinutes },
        { kind: "bot" },
      );

      // Resuming it runs it at the hourly default while the faster clock keeps waiting.
      const resumed = yield* routines.save(
        { botThreadId: botId, id: created.task.id, enabled: true },
        { kind: "bot" },
      );
      assert.isTrue(resumed.task.enabled);
      assert.deepStrictEqual(resumed.task.schedule, { type: "interval", everyMs: 3_600_000 });
      assert.deepStrictEqual(resumed.pendingChange?.schedule, fifteenMinutes);

      // A request with an id is answered only by that id.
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

      // The approval covers that rate, not a faster one; the running settings stay meanwhile.
      yield* routines.save(
        { botThreadId: botId, id: created.task.id, enabled: false },
        { kind: "bot" },
      );
      yield* routines.save(
        { botThreadId: botId, id: created.task.id, enabled: true },
        { kind: "bot" },
      );
      const faster = yield* routines.save(
        {
          botThreadId: botId,
          id: created.task.id,
          schedule: { type: "interval", everyMs: 5 * 60_000 },
        },
        { kind: "bot" },
      );
      assert.deepStrictEqual(faster.task.schedule, fifteenMinutes);
      assert.isTrue(faster.task.enabled);
      const declined = yield* routines.decide({
        id: created.task.id,
        approve: false,
        requestId: faster.pendingChange!.requestId!,
      });
      assert.isNull(declined.pendingChange);
      assert.deepStrictEqual(declined.task.schedule, fifteenMinutes);

      // The user's own save from the Bot's page takes effect at once.
      const own = yield* routines.save(
        {
          botThreadId: botId,
          title: "Mine",
          prompt: "Watch the queue.",
          schedule: { type: "interval", everyMs: 60_000 },
        },
        { kind: "user" },
      );
      assert.isTrue(own.task.enabled);
      assert.isNull(own.pendingChange);
    }),
  );
});

it.effect("starts a webhook routine at most hourly unless the user allowed more (1)", () => {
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
    assert.isTrue(hook.task.enabled);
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
    assert.strictEqual(world.launched.length, 2);
  }).pipe(
    // The routine launch decorator itself, over the world's base launch.
    Effect.provide(routineLaunches.pipe(Layer.provideMerge(world.layer))),
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  );
});

const fiveMinutes = 5 * 60_000;

it.effect("applies a Bot's faster webhook rate at once in a turn Julio's message started", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const hook = yield* routines.save(
        { botThreadId: botId, title: "Mail", prompt: "Sort mail.", schedule: { type: "webhook" } },
        { kind: "bot" },
      );
      assert.strictEqual(hook.webhookEveryMs, 3_600_000);
      const fast = yield* routines.save(
        { botThreadId: botId, id: hook.task.id, webhookEveryMs: fiveMinutes },
        { kind: "bot", julioMessageId: "message:julio" },
      );
      assert.isNull(fast.pendingChange);
      assert.strictEqual(fast.webhookEveryMs, fiveMinutes);
      assert.strictEqual(fast.approval?.by, "message");
      assert.strictEqual(fast.approval?.messageId, "message:julio");

      // Slowing down needs nobody, and keeps who approved the faster rate.
      const slower = yield* routines.save(
        { botThreadId: botId, id: hook.task.id, webhookEveryMs: 10 * 60_000 },
        { kind: "bot" },
      );
      assert.isNull(slower.pendingChange);
      assert.strictEqual(slower.webhookEveryMs, 10 * 60_000);
      assert.strictEqual(slower.approval?.messageId, "message:julio");
    }),
  );
});

it.effect("holds a Bot's faster webhook rate from any other turn for Allow or Not now", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const hook = yield* routines.save(
        { botThreadId: botId, title: "Mail", prompt: "Sort mail.", schedule: { type: "webhook" } },
        { kind: "bot" },
      );
      const held = yield* routines.save(
        { botThreadId: botId, id: hook.task.id, webhookEveryMs: fiveMinutes },
        { kind: "bot" },
      );
      assert.strictEqual(held.pendingChange?.webhookEveryMs, fiveMinutes);
      assert.strictEqual(held.webhookEveryMs, 3_600_000);
      assert.isTrue(held.task.enabled);
      // Pausing does not slip a faster rate past the user either.
      const paused = yield* routines.save(
        { botThreadId: botId, id: hook.task.id, enabled: false, webhookEveryMs: fiveMinutes },
        { kind: "bot" },
      );
      assert.strictEqual(paused.webhookEveryMs, 3_600_000);
      assert.isFalse(paused.pendingChange?.enabled);
      const asked = yield* routines.save(
        { botThreadId: botId, id: hook.task.id, enabled: true, webhookEveryMs: fiveMinutes },
        { kind: "bot" },
      );

      const allowed = yield* routines.decide({
        id: hook.task.id,
        approve: true,
        from: "chat",
        requestId: asked.pendingChange!.requestId!,
      });
      assert.isNull(allowed.pendingChange);
      assert.isTrue(allowed.task.enabled);
      assert.strictEqual(allowed.webhookEveryMs, fiveMinutes);
      assert.strictEqual(allowed.approval?.by, "card");
      assert.isNull(allowed.approval?.messageId);

      const again = yield* routines.save(
        { botThreadId: botId, id: hook.task.id, webhookEveryMs: 60_000 },
        { kind: "bot" },
      );
      const notNow = yield* routines.decide({
        id: hook.task.id,
        approve: false,
        from: "chat",
        requestId: again.pendingChange!.requestId!,
      });
      assert.isNull(notNow.pendingChange);
      assert.strictEqual(notNow.webhookEveryMs, fiveMinutes);
    }),
  );
});

it.effect("answers only the request the user saw, and never stores a fast clock unapproved", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const hook = yield* routines.save(
        { botThreadId: botId, title: "Mail", prompt: "Sort mail.", schedule: { type: "webhook" } },
        { kind: "bot" },
      );
      const first = yield* routines.save(
        { botThreadId: botId, id: hook.task.id, webhookEveryMs: fiveMinutes },
        { kind: "bot" },
      );
      // In the same millisecond, so only the request id tells them apart.
      yield* routines.save(
        { botThreadId: botId, id: hook.task.id, webhookEveryMs: 60_000 },
        { kind: "bot" },
      );
      // The five-minute card cannot approve the one-minute request that replaced it.
      const stale = yield* Effect.flip(
        routines.decide({
          id: hook.task.id,
          approve: true,
          from: "chat",
          requestId: first.pendingChange!.requestId!,
        }),
      );
      assert.include(stale.message, "newer one");
      // A client that cannot name the rate request cannot approve it.
      const unnamed = yield* Effect.flip(routines.decide({ id: hook.task.id, approve: true }));
      assert.include(unnamed.message, "Update Nuko");
      assert.strictEqual((yield* routineOf(hook.task.id)).webhookEveryMs, 3_600_000);

      // A paused or new routine's fast clock waits too, and the task keeps an hourly clock.
      const created = yield* routines.save(
        {
          botThreadId: botId,
          title: "Deploys",
          prompt: "Check deploys.",
          enabled: false,
          schedule: fifteenMinutes,
        },
        { kind: "bot" },
      );
      assert.deepStrictEqual(created.task.schedule, { type: "interval", everyMs: 3_600_000 });
      assert.isFalse(created.pendingChange?.enabled);
    }),
  );
});

it.effect("keeps a waiting clock separate from a Bot's later edits and pauses", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const hourly = yield* routines.save(
        { botThreadId: botId, title: "Deploys", prompt: "Check deploys." },
        { kind: "bot" },
      );
      yield* routines.save(
        { botThreadId: botId, id: hourly.task.id, schedule: fifteenMinutes },
        { kind: "bot" },
      );
      // A rename in Julio's turn renames it; it neither starts nor approves the waiting clock.
      const renamed = yield* routines.save(
        { botThreadId: botId, id: hourly.task.id, title: "Deploy queue" },
        { kind: "bot", julioMessageId: "message:julio" },
      );
      assert.strictEqual(renamed.task.title, "Deploy queue");
      assert.deepStrictEqual(renamed.task.schedule, { type: "interval", everyMs: 3_600_000 });
      assert.isFalse(renamed.fastApproved);
      assert.strictEqual(renamed.pendingChange?.title, "Deploy queue");
      assert.isTrue(renamed.pendingChange?.enabled);
      // A pause from the Bot's page also reaches the waiting request.
      yield* (yield* ScheduledTaskService.ScheduledTaskService).setEnabled({
        id: hourly.task.id,
        enabled: false,
      });
      assert.isFalse((yield* routineOf(hourly.task.id)).pendingChange?.enabled);
      yield* (yield* ScheduledTaskService.ScheduledTaskService).setEnabled({
        id: hourly.task.id,
        enabled: true,
      });
      // Pausing pauses the running routine at once, and a later approval keeps it paused.
      const paused = yield* routines.save(
        { botThreadId: botId, id: hourly.task.id, enabled: false },
        { kind: "bot" },
      );
      assert.isFalse(paused.task.enabled);
      const approved = yield* routines.decide({
        id: hourly.task.id,
        approve: true,
        requestId: paused.pendingChange!.requestId!,
      });
      assert.deepStrictEqual(approved.task.schedule, fifteenMinutes);
      assert.isFalse(approved.task.enabled);
      assert.strictEqual(approved.task.title, "Deploy queue");
    }),
  );
});

it.effect("refuses a Bot's rate faster than once a minute or on the wrong trigger", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const hook = yield* routines.save(
        { botThreadId: botId, title: "Mail", prompt: "Sort mail.", schedule: { type: "webhook" } },
        { kind: "bot" },
      );
      const tooFast = yield* Effect.flip(
        routines.save(
          { botThreadId: botId, id: hook.task.id, webhookEveryMs: 30_000 },
          { kind: "bot", julioMessageId: "message:julio" },
        ),
      );
      assert.include(tooFast.message, "once a minute");
      const clock = yield* Effect.flip(
        routines.save(
          {
            botThreadId: botId,
            title: "Fast clock",
            prompt: "Check.",
            schedule: { type: "interval", everyMs: 30_000 },
          },
          { kind: "bot", julioMessageId: "message:julio" },
        ),
      );
      assert.include(clock.message, "once a minute");
      const hourly = yield* routines.save(
        { botThreadId: botId, title: "Hourly", prompt: "Check." },
        { kind: "bot" },
      );
      const wrongTrigger = yield* Effect.flip(
        routines.save(
          { botThreadId: botId, id: hourly.task.id, webhookEveryMs: fiveMinutes },
          { kind: "bot" },
        ),
      );
      assert.include(wrongTrigger.message, "webhook routines");
    }),
  );
});

it.effect("starts a webhook routine no sooner than the rate the user allowed", () => {
  const world = makeRoutineWorld();
  return Effect.gen(function* () {
    const { routines } = yield* services;
    const hook = yield* routines.save(
      { botThreadId: botId, title: "Mail", prompt: "Sort mail.", schedule: { type: "webhook" } },
      { kind: "bot" },
    );
    yield* routines.save(
      { botThreadId: botId, id: hook.task.id, webhookEveryMs: fiveMinutes },
      { kind: "bot", julioMessageId: "message:julio" },
    );
    const launches = yield* ThreadLaunchService.ThreadLaunchService;
    const fire = (delivery: string) =>
      launches.launch({
        commandId: commandFor(hook.task.id, `webhook:${delivery}`),
        projectId: scratch,
        title: "Mail",
        modelSelection: model,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: {
          messageId: MessageId.make(`message:${delivery}`),
          scheduledTaskId: hook.task.id,
          text: "Sort mail.",
          attachments: [],
        },
        createdBy: "agent",
        creationSource: "mcp",
      });
    yield* fire("one");
    world.finishRun(world.launched[0]!.threadId!, "completed", "NOTHING TO REPORT");
    yield* TestClock.adjust("2 minutes");
    yield* Effect.flip(fire("two"));
    assert.include((yield* routineOf(hook.task.id)).lastSkip?.reason, "less than 5 minutes ago");
    yield* TestClock.adjust("3 minutes");
    yield* fire("three");
    assert.strictEqual(world.launched.length, 2);
  }).pipe(
    Effect.provide(routineLaunches.pipe(Layer.provideMerge(world.layer))),
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  );
});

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

it.effect("finishes what a restart interrupted: launches, results and wakes (3)", () => {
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

      // (c) The wake is lost on the way to the Bot, then delivered once the Bot can take it.
      world.setDeliverWakes(false);
      yield* routines.reconcile();
      assert.isTrue(world.launched.some((launch) => launch.threadId === lostThread));
      assert.strictEqual((yield* routineOf(loud.task.id)).lastResult?.kind, "attention");
      // Read on arrival, so no client marks the worker unread (6).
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
      // A wake is the Bot's news, not Julio's message, so it cannot start a Bot.
      const wake = world.messages.get(botId)!.at(-1)!;
      assert.isFalse(nukoIsJulioMessage(wake));
    }),
  );
});

it.effect.each(["read failed", "missing Bot", "archived Bot"] as const)(
  "settles a routine without sending to an unverified Bot owner: %s",
  (owner) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const heartbeat = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: heartbeat.task.id });
        const worker = world.launched.at(-1)!.threadId!;
        const settled = world.finishRun(worker, "failed", "The synthetic model is unavailable.");
        if (owner === "read failed") world.failNextBotProjectionRead();
        if (owner === "missing Bot") world.threads.delete(botId);
        if (owner === "archived Bot") world.bot.archivedAt = "2026-12-05T00:00:00.000Z";

        // Handled means the decorator must not emit a second generic worker wake.
        assert.isTrue(
          yield* routines.handleRunSettled({
            threadId: worker,
            runId: settled.id,
            outcome: "failed",
          }),
        );
        assert.lengthOf(world.sent, 0);
        const first = yield* findOccurrenceByThread(sql, worker);
        assert.strictEqual(first?.wakeState, owner === "read failed" ? "pending" : "dropped");
        assert.strictEqual(first?.resultKind, "failed");

        world.threads.set(botId, world.bot);
        world.bot.archivedAt = null;
        yield* routines.reconcile();
        yield* routines.reconcile();
        const last = yield* findOccurrenceByThread(sql, worker);
        if (owner === "read failed") {
          assert.strictEqual(last?.wakeState, "sent");
          assert.include(first!.wakeId, "routine-wake:");
          assert.deepStrictEqual(
            world.sent.map(({ commandId }) => commandId),
            [first!.wakeId],
          );
        } else {
          assert.strictEqual(last?.wakeState, "dropped");
          assert.lengthOf(world.sent, 0);
        }
      }),
    );
  },
);

it.effect("skips an occurrence while the last run works, and keeps the newest result (4)", () => {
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
      assert.strictEqual((yield* routineOf(routine.task.id)).lastResult?.text, "Fresh news.");
    }),
  );
});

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

      // A pause sent with a faster clock pauses it now; archive and restore leave the request be.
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

it.effect("lists a routine's latest runs, newest first, saying why one was skipped", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      const routine = yield* routines.save(
        { botThreadId: botId, title: "CI", prompt: "Check CI." },
        { kind: "user" },
      );
      yield* scheduled.runNow({ id: routine.task.id });
      const runThread = world.launched.at(-1)!.threadId!;
      world.finishRun(runThread, "completed", "CI on main is red.");
      yield* routines.reconcile();
      yield* insertOccurrence(sql, {
        occurrenceId: commandFor(routine.task.id, "later"),
        taskId: routine.task.id,
        threadId: null,
        messageId: null,
        state: "skipped",
        startedAt: "2030-01-01T00:00:00.000Z",
        skipReason: "The last run was still working.",
      });
      const runs = (yield* routineOf(routine.task.id)).recentRuns ?? [];
      assert.deepStrictEqual(
        runs.map((entry) => [entry.state, entry.resultKind, entry.text, entry.threadId]),
        [
          ["skipped", null, "The last run was still working.", null],
          ["settled", "attention", "CI on main is red.", runThread],
        ],
      );
    }),
  );
});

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

      // The wake starts a turn in the Bot's thread; while it works, the run still waits on it.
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

      // A later turn of the run replaces the result with a new wake, which waits on the Bot again,
      // and the old wake's turn ending again does not mark it.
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

it.effect.each([
  "known pending",
  "temporary read failure",
  "read fails through reconcile",
] as const)(
  "takes a run's result only once background work has reported back (#85): %s",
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
        const failures =
          shellRead === "temporary read failure"
            ? 1
            : shellRead === "read fails through reconcile"
              ? 4
              : 0;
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
        // A restart while work is pending records nothing either.
        yield* routines.reconcile();
        const throughReconcileFailures = failedReads();
        const stillPending = yield* capture;

        // Reconcile recovers a report that finished without a live milestone.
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
        assert.include(world.sent[0]!.text, "The merge failed.");
      }),
    );
  },
);

it.effect.each(["ordinary shell", "genuinely missing shell", "temporary read failure"] as const)(
  "settles finished routine reports without another milestone: %s",
  (shellRead) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Fixture check", prompt: "Check the fixture." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        const worker = world.launched[0]!.threadId!;
        const result = "The fixture needs a second check.";
        const ending = world.finishRun(worker, "completed", result);
        if (shellRead === "genuinely missing shell") world.threads.delete(worker);
        const failedReads =
          shellRead === "temporary read failure" ? world.failThreadShellReads(worker) : undefined;
        const settlement = { threadId: worker, runId: ending.id, outcome: "completed" as const };
        assert.isTrue(yield* routines.handleRunSettled(settlement));
        if (failedReads !== undefined) assert.strictEqual(failedReads(), 1);

        // No new report, replay or reconcile is needed to recover from one transient read error.
        yield* TestClock.adjust("1 minute");
        assert.strictEqual((yield* routineOf(routine.task.id)).lastResult?.text, result);
        assert.lengthOf(world.sent, 1);
        yield* routines.handleRunSettled(settlement);
        assert.lengthOf(world.sent, 1);
      }),
    );
  },
);

it.effect("lets a later turn of the run replace its recorded result (#85)", () => {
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
      yield* routines.handleRunSettled({ threadId: worker, runId: first.id, outcome: "completed" });
      assert.strictEqual((yield* routineOf(routine.task.id)).lastResult?.kind, "attention");

      const report = world.startReportRun(worker, "delegated");
      world.finishRun(worker, "completed", "Merged and verified.\nNOTHING TO REPORT");
      // The Bot continues the run before the report's end is handled; the report still counts,
      // even while the Bot's turn runs.
      world.startReportRun(worker, { kind: "system" });
      yield* routines.handleRunSettled({
        threadId: worker,
        runId: report.id,
        outcome: "completed",
      });
      world.finishRun(worker, "completed", "Looked into it.");
      // A replayed end of the first turn does not bring its stale result back.
      yield* routines.handleRunSettled({ threadId: worker, runId: first.id, outcome: "completed" });
      const result = (yield* routineOf(routine.task.id)).lastResult;
      assert.strictEqual(result?.kind, "nothing");
      assert.strictEqual(result?.text, "Merged and verified.");
      assert.lengthOf(world.sent, 1);
    }),
  );
});

it.effect("leaves a turn someone else started in the run to the Bot", () => {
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
      const worker = world.launched[0]!.threadId!;
      const first = world.finishRun(worker, "completed", "CI on main is red.");
      yield* routines.handleRunSettled({ threadId: worker, runId: first.id, outcome: "completed" });
      const followUp = world.startReportRun(worker, { kind: "system" });
      world.finishRun(worker, "completed", "Fixed it.");
      assert.isFalse(
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: followUp.id,
          outcome: "completed",
        }),
      );
      // Nor is the report of work the follow-up started.
      const report = world.startReportRun(worker);
      world.finishRun(worker, "completed", "Its tests passed.");
      assert.isFalse(
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: report.id,
          outcome: "completed",
        }),
      );
      assert.strictEqual(
        (yield* routineOf(routine.task.id)).lastResult?.text,
        "CI on main is red.",
      );
    }),
  );
});

it.effect("takes a run's result from the turn the server resumed after a restart", () => {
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
      const worker = world.launched[0]!.threadId!;
      const first = world.finishRun(worker, "interrupted", null);
      // The server queues its continuation of the cut-short turn as it comes back up.
      const resumed = world.startReportRun(worker, { kind: "system" });
      resumed.restartContinuationOfRunId = first.id;
      yield* routines.handleRunSettled({
        threadId: worker,
        runId: first.id,
        outcome: "interrupted",
      });
      world.finishRun(worker, "completed", "CI on main is red.");
      assert.isTrue(
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: resumed.id,
          outcome: "completed",
        }),
      );
      assert.strictEqual(
        (yield* routineOf(routine.task.id)).lastResult?.text,
        "CI on main is red.",
      );
    }),
  );
});

it.effect(
  "waits for a restart's pending continuation before it settles a run, so one result goes out",
  () => {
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
        const worker = world.launched[0]!.threadId!;
        const first = world.finishRun(worker, "interrupted", null);
        // Startup reconciliation reaches the cut-short run before recovery has queued its continuation.
        const release = world.holdRestart(first.id);
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: first.id,
          outcome: "interrupted",
        });
        assert.isNull((yield* routineOf(routine.task.id)).lastResult, "no failed result yet");
        const resumed = world.startReportRun(worker, { kind: "system" });
        resumed.restartContinuationOfRunId = first.id;
        release();
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        assert.isNull((yield* routineOf(routine.task.id)).lastResult, "the continuation brings it");
        world.finishRun(worker, "completed", "CI on main is red.");
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: resumed.id,
          outcome: "completed",
        });
        const after = yield* routineOf(routine.task.id);
        assert.strictEqual(after.lastResult?.text, "CI on main is red.");
        assert.strictEqual(after.lastResult?.kind, "attention");
      }),
    );
  },
);

it.effect("settles a cut-short run once its restart continuation is declined", () => {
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
      const worker = world.launched[0]!.threadId!;
      const first = world.finishRun(worker, "interrupted", null);
      const release = world.holdRestart(first.id);
      yield* routines.handleRunSettled({
        threadId: worker,
        runId: first.id,
        outcome: "interrupted",
      });
      assert.isNull((yield* routineOf(routine.task.id)).lastResult);
      release();
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      assert.strictEqual((yield* routineOf(routine.task.id)).lastResult?.kind, "failed");
    }),
  );
});

it.effect("ends a waiting run without a result once the Bot continues it", () => {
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
      world.threads.get(worker)!.pendingBackgroundTasks = [{ taskId: "verify", kind: "command" }];
      const first = world.finishRun(worker, "completed", "Verify is running in the background.");
      yield* routines.handleRunSettled({ threadId: worker, runId: first.id, outcome: "completed" });

      world.threads.get(worker)!.pendingBackgroundTasks = [];
      world.startReportRun(worker, { kind: "system" });
      world.finishRun(worker, "completed", "Looked into it.");
      yield* routines.reconcile();
      const after = yield* routineOf(routine.task.id);
      assert.isNull(after.lastResult);
      assert.strictEqual(
        after.lastSkip?.reason,
        "Someone else continued this run before it had a result.",
      );
      // Its worker started, so it still counts toward a webhook routine's hourly limit.
      assert.isNotNull(yield* lastStartedAt(yield* SqlClient.SqlClient, routine.task.id));
    }),
  );
});

it.effect("records no result for a turn handled after the Bot continued the run", () => {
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
      world.startReportRun(worker, { kind: "system" });
      world.finishRun(worker, "completed", "Looked into it.");
      assert.isTrue(
        yield* routines.handleRunSettled({
          threadId: worker,
          runId: first.id,
          outcome: "completed",
        }),
      );
      assert.isNull((yield* routineOf(routine.task.id)).lastResult);
      assert.lengthOf(world.sent, 0);
    }),
  );
});

it.effect("records a result past a pull request watch whose checks finished", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const routine = yield* routines.save(
        { botThreadId: botId, title: "Catch-up", prompt: "Open the PR." },
        { kind: "user" },
      );
      yield* scheduled.runNow({ id: routine.task.id });
      const worker = world.launched[0]!.threadId!;
      world.threads.get(worker)!.pendingBackgroundTasks = [
        { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
      ];
      const first = world.finishRun(worker, "completed", "Opened PR #1; its checks passed.");
      yield* routines.handleRunSettled({ threadId: worker, runId: first.id, outcome: "completed" });
      assert.strictEqual(
        (yield* routineOf(routine.task.id)).lastResult?.text,
        "Opened PR #1; its checks passed.",
      );
    }),
  );
});

const cheaper = { ...model, model: "gpt-5-mini" };

it.effect("runs on its Bot's model as it is now, unless the routine has its own", () => {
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

      const own = yield* routines.save(
        { id: routine.task.id, botThreadId: botId, modelSelection: model },
        { kind: "user" },
      );
      assert.isTrue(own.ownModel);
      world.finishRun(world.launched.at(-1)!.threadId!, "completed", "NOTHING TO REPORT");
      yield* TestClock.adjust("1 second");
      yield* scheduled.runNow({ id: routine.task.id });
      assert.deepStrictEqual(world.launched.at(-1)!.modelSelection, model);

      const reset = yield* routines.save(
        { id: routine.task.id, botThreadId: botId, modelSelection: null },
        { kind: "user" },
      );
      assert.isFalse(reset.ownModel);
      assert.strictEqual(reset.task.title, "PR queue");
      world.finishRun(world.launched.at(-1)!.threadId!, "completed", "NOTHING TO REPORT");
      yield* TestClock.adjust("1 second");
      yield* scheduled.runNow({ id: routine.task.id });
      assert.deepStrictEqual(world.launched.at(-1)!.modelSelection, cheaper);
    }),
  );
});

it.effect("lets a Bot set a routine's model only in a turn Julio's message started", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const routine = yield* routines.save(
        { botThreadId: botId, title: "PR queue", prompt: "Check the open PRs." },
        { kind: "bot" },
      );
      const unasked = yield* routines
        .save({ id: routine.task.id, botThreadId: botId, modelSelection: cheaper }, { kind: "bot" })
        .pipe(Effect.flip);
      assert.include(unasked.message, "user's own message");
      const asked = yield* routines.save(
        { id: routine.task.id, botThreadId: botId, modelSelection: cheaper },
        { kind: "bot", julioMessageId: "message:julio" },
      );
      assert.isTrue(asked.ownModel);
      assert.deepStrictEqual(asked.task.modelSelection, cheaper);

      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "user" },
      );
      assert.isUndefined(heartbeat.ownModel);
      const refused = yield* routines
        .save(
          { id: heartbeat.task.id, botThreadId: botId, modelSelection: cheaper },
          { kind: "user" },
        )
        .pipe(Effect.flip);
      assert.include(refused.message, "heartbeat model in Settings");
    }),
  );
});

it.effect("settles routines from before the upgrade: on the Bot's model they follow it", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      const older = yield* routines.save(
        { botThreadId: botId, title: "Old", prompt: "Made on the old model." },
        { kind: "user" },
      );
      world.bot.modelSelection = cheaper;
      const same = yield* routines.save(
        { botThreadId: botId, title: "Same", prompt: "Made on the Bot's model." },
        { kind: "user" },
      );
      yield* sql`UPDATE nuko_routines SET own_model = NULL`;
      // Not settled yet: it keeps its task's model.
      assert.isTrue((yield* routineOf(same.task.id)).ownModel);
      yield* routines.reconcile();
      assert.isTrue((yield* routineOf(older.task.id)).ownModel);
      assert.isFalse((yield* routineOf(same.task.id)).ownModel);
    }),
  );
});

it.effect("changes only the model on a model save: the rate and a waiting request stay", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const hook = yield* routines.save(
        { botThreadId: botId, title: "Mail", prompt: "Sort mail.", schedule: { type: "webhook" } },
        { kind: "bot" },
      );
      yield* routines.save(
        { botThreadId: botId, id: hook.task.id, webhookEveryMs: 5 * 60_000 },
        { kind: "bot", julioMessageId: "message:julio" },
      );
      const clock = yield* routines.save(
        { botThreadId: botId, title: "PR queue", prompt: "Check the open PRs." },
        { kind: "bot" },
      );
      yield* routines.save(
        { botThreadId: botId, id: clock.task.id, schedule: fifteenMinutes },
        { kind: "bot" },
      );
      // A fast clock from before approvals were recorded.
      const legacy = yield* routines.save(
        { botThreadId: botId, title: "Old", prompt: "Old fast job.", schedule: fifteenMinutes },
        { kind: "user" },
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE nuko_routines SET approved_trigger = NULL WHERE task_id = ${legacy.task.id}`;
      for (const id of [hook.task.id, clock.task.id, legacy.task.id]) {
        yield* routines.save({ id, botThreadId: botId, modelSelection: cheaper }, { kind: "user" });
        yield* routines.save({ id, botThreadId: botId, modelSelection: null }, { kind: "user" });
      }
      assert.strictEqual((yield* routineOf(hook.task.id)).webhookEveryMs, 5 * 60_000);
      const waiting = yield* routineOf(clock.task.id);
      assert.deepStrictEqual(waiting.pendingChange?.schedule, fifteenMinutes);
      assert.isFalse(waiting.ownModel);
      assert.deepStrictEqual((yield* routineOf(legacy.task.id)).task.schedule, fifteenMinutes);
    }),
  );
});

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
        // While on, the switch stays on the row after the trigger changes, so it can be undone.
        yield* routines.save(
          { id: hook.task.id, botThreadId: botId, botServers: true },
          { kind: "user" },
        );
        assert.isTrue((yield* routineOf(hook.task.id)).botServers);
      }),
    );
  },
);
