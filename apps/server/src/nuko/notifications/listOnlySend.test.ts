import { assert, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2Run,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../memory/controlRules.ts";
import { makeMessage, makeRun, seedProjectionTables } from "./durableBotReplies.testkit.ts";
import { nukoGuardPrivateSend } from "./listOnlySend.ts";

const threadId = ThreadId.make("thread:list-only");
const asking = RunId.make("run:ask");
const wake = RunId.make("run:wake");

const listsFinding = (asked: string, by: "user" | "agent") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const question = makeMessage(MessageId.make("msg:ask"), asking, "user", asked, 0, {
      createdBy: by,
    });
    const report = makeMessage(MessageId.make("msg:wake"), wake, "user", "Task done.", 1_000, {
      createdBy: "agent",
      creationSource: "server",
    });
    yield* seedProjectionTables(sql, {
      runs: [
        makeRun(asking, 1, question.id, { status: "completed" }),
        makeRun(wake, 2, report.id, { status: "running", backgroundContinuationOfRunId: asking }),
      ],
      messages: [question, report],
    });
    yield* addMemoryControlRule({
      botThreadId: threadId,
      mode: "forget",
      claim: "lighthouse party",
    });
    return yield* nukoGuardPrivateSend("The backup disk is 81% full.", true).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        thread: { threadId, bot: true },
        nukoCallerRun: { id: wake, enteredAt: 0 },
      } as never),
    );
  }).pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(SqlitePersistence.layerMemory),
  );

it.effect("lists no finding from work the owner asked for off the record or asked to forget", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* listsFinding("Is the disk full?", "user"));
    assert.isFalse(yield* listsFinding("Off the record: is the disk full?", "user"));
    assert.isFalse(yield* listsFinding("Is the disk ready for the lighthouse party?", "user"));
    assert.isTrue(yield* listsFinding("Off the record: a worker wrote this.", "agent"));
  }),
);

const sendsFromRoutineItJoined = (asked: string, listOnly: boolean) =>
  Effect.gen(function* () {
    const question = makeMessage(MessageId.make("msg:ask"), asking, "user", asked, 0);
    const byServer = { createdBy: "agent", creationSource: "server" } as const;
    const routine = makeMessage(MessageId.make("msg:mail"), wake, "user", "Check the mail", 1_000, {
      ...byServer,
      scheduledTaskId: ScheduledTaskId.make("scheduled-task:mail"),
    });
    const joined = makeMessage(MessageId.make("msg:joined"), wake, "user", "Task done.", 2_000, {
      ...byServer,
      delegatedCompletion: { parentRunId: asking, generation: 1, taskIds: [] },
    });
    yield* seedProjectionTables(yield* SqlClient.SqlClient, {
      runs: [
        makeRun(asking, 1, question.id, { status: "completed" }),
        makeRun(wake, 2, routine.id, { status: "running" }),
      ],
      messages: [question, routine, joined],
    });
    return yield* nukoGuardPrivateSend("The backup disk is 81% full.", listOnly).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        thread: { threadId, bot: true },
        nukoCallerRun: { id: wake, enteredAt: 0 },
      } as never),
    );
  }).pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(SqlitePersistence.layerMemory),
  );

it.effect("sends nothing once work delegated off the record reports into a routine's turn", () =>
  Effect.gen(function* () {
    for (const listOnly of [true, false]) {
      assert.isTrue(yield* sendsFromRoutineItJoined("Is the disk full?", listOnly));
      assert.isFalse(yield* sendsFromRoutineItJoined("Off the record: is it full?", listOnly));
    }
  }),
);

const alertsAfter = (continues: Partial<OrchestrationV2Run>, ownerWritesAgain: boolean) =>
  Effect.gen(function* () {
    const question = makeMessage(
      MessageId.make("msg:ask"),
      asking,
      "user",
      "Off the record: is the disk full?",
      0,
    );
    const starter = makeMessage(MessageId.make("msg:next"), wake, "user", "Continue.", 1_000, {
      createdBy: "agent",
      creationSource: "server",
    });
    const again = makeMessage(MessageId.make("msg:again"), wake, "user", "And the fan?", 2_000);
    yield* seedProjectionTables(yield* SqlClient.SqlClient, {
      runs: [
        makeRun(asking, 1, question.id, { status: "interrupted" }),
        makeRun(wake, 2, starter.id, { status: "running", ...continues }),
      ],
      messages: [question, starter, ...(ownerWritesAgain ? [again] : [])],
    });
    return yield* nukoGuardPrivateSend("The backup disk is 81% full.", false).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        thread: { threadId, bot: true },
        nukoCallerRun: { id: wake, enteredAt: 0 },
      } as never),
    );
  }).pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(SqlitePersistence.layerMemory),
  );

it.effect("still shows the owner a message in their own private turn after a restart", () =>
  Effect.gen(function* () {
    for (const ownerWritesAgain of [true, false]) {
      for (const continues of [
        { restartContinuationOfRunId: asking },
        { usageLimitContinuationOfRunId: asking },
        { manualContinuationOfRunId: asking },
      ]) {
        assert.isTrue(yield* alertsAfter(continues, ownerWritesAgain), Object.keys(continues)[0]);
      }
      assert.isFalse(
        yield* alertsAfter({ backgroundContinuationOfRunId: asking }, ownerWritesAgain),
      );
      assert.isFalse(
        yield* alertsAfter(
          { restartContinuationOfRunId: asking, restartBackgroundWorkOnly: true },
          ownerWritesAgain,
        ),
      );
    }
  }),
);
