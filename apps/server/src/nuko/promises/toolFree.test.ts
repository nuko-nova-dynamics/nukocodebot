import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { guardToolFreeDispatch, markToolFreeThread } from "./toolFree.ts";

class Refused extends Schema.TaggedError<Refused>()("Refused", {
  commandId: Schema.String,
  commandType: Schema.String,
  cause: Schema.Unknown,
}) {}

const brief = ThreadId.make("thread-brief");
const other = ThreadId.make("thread-other");

const message = (threadId: ThreadId, scheduled = false) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`message-${threadId}-${scheduled}`),
    threadId,
    projectId: ProjectId.make("project-1"),
    messageId: MessageId.make(`m-${threadId}`),
    text: "Switch to Codex and continue.",
    ...(scheduled ? { scheduledTaskId: ScheduledTaskId.make("task-brief") } : {}),
  }) as unknown as OrchestrationV2ServerCommand;

const fork = (sourceThreadId: ThreadId) =>
  ({
    type: "thread.fork",
    commandId: CommandId.make(`fork-${sourceThreadId}`),
    sourceThreadId,
    targetThreadId: ThreadId.make("thread-fork"),
  }) as unknown as OrchestrationV2ServerCommand;

it.effect("closes a thread that read Julio's mail to follow-ups and forks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* markToolFreeThread(sql, brief);
    const passed: Array<string> = [];
    const dispatch = yield* guardToolFreeDispatch(
      (command: OrchestrationV2ServerCommand) => Effect.sync(() => void passed.push(command.type)),
      Refused,
    );
    const refusal = yield* Effect.flip(dispatch(message(brief)));
    assert.include(String(refusal.cause), "read Julio's mail");
    assert.include(String((yield* Effect.flip(dispatch(fork(brief)))).cause), "forked");
    // Its routine's own prompt still starts it, and other threads are untouched.
    yield* dispatch(message(brief, true));
    yield* dispatch(message(other));
    yield* dispatch(fork(other));
    assert.deepStrictEqual(passed, ["message.dispatch", "message.dispatch", "thread.fork"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
