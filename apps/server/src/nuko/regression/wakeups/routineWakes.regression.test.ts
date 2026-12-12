/**
 * Protected regression tests: a routine that cannot start wakes its Bot.
 */
import { assert, it } from "@effect/vitest";
import { MessageId, type OrchestrationV2TurnItem, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { ServerActivation } from "../../../serverActivation.ts";
import { botId, makeRoutineWorld } from "../../routines/RoutineTestkit.ts";
import {
  findOccurrenceByThread,
  insertOccurrence,
  markOccurrence,
} from "../../routines/routineStore.ts";
import { run, services, routineOf } from "../../routines/RoutineService.testkit.ts";

// Regression for #664: https://github.com/nuko-nova-dynamics/nuko/pull/664
it.effect(
  "#664 a routine that keeps failing to start wakes its Bot from the second failure",
  () => {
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
  },
);

const verifiedResult = "Fixture validation exited 1; review the failing case.";
const quietResult = "Fixture validation passed.\nNOTHING TO REPORT";
const progressText = "Still checking optional fixture notes.";

// Regression for #405: https://github.com/nuko-nova-dynamics/nuko/pull/405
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
] as const)("#405 $name", (scenario) => {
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

// Regression for #397: https://github.com/nuko-nova-dynamics/nuko/pull/397
it.effect.each(["read failed", "missing Bot", "archived Bot"] as const)(
  "#397 settles a routine without sending to an unverified Bot owner: %s",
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
