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
import {
  guardToolFreeDispatch,
  markToolFreeThread,
  nukoWithoutServerOnlyFields,
  nukoToolFreeSessionFlags,
  nukoToolFreeThreadStays,
} from "./toolFree.ts";

class Refused extends Schema.TaggedError<Refused>()("Refused", {
  commandId: Schema.String,
  commandType: Schema.String,
  cause: Schema.Unknown,
}) {}

const brief = ThreadId.make("thread-brief");
const other = ThreadId.make("thread-other");

const message = (threadId: ThreadId, task?: string) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`message-${threadId}-${task}`),
    threadId,
    projectId: ProjectId.make("project-1"),
    messageId: MessageId.make(`m-${threadId}`),
    text: "Switch to Codex and continue.",
    ...(task === undefined ? {} : { scheduledTaskId: ScheduledTaskId.make(task) }),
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
    yield* markToolFreeThread(sql, brief, "task-brief", "claudeAgent");
    const passed: Array<string> = [];
    const dispatch = yield* guardToolFreeDispatch(
      (command: OrchestrationV2ServerCommand) => Effect.sync(() => void passed.push(command.type)),
      Refused,
    );
    const refusal = yield* Effect.flip(dispatch(message(brief)));
    assert.include(String(refusal.cause), "read Julio's mail");
    assert.include(String((yield* Effect.flip(dispatch(fork(brief)))).cause), "forked");
    // Another scheduled task bound to it is refused too; only its own routine's prompt starts it.
    assert.include(
      String((yield* Effect.flip(dispatch(message(brief, "task-other")))).cause),
      "read Julio's mail",
    );
    yield* dispatch(message(brief, "task-brief"));
    // The server's continuation of a run a restart cut short still reaches it.
    yield* dispatch({
      ...message(brief),
      restartContinuationOfRunId: "run-brief-1",
      creationSource: "server",
    } as unknown as OrchestrationV2ServerCommand);
    // Either one on another provider would hand the mail to a session with tools.
    const codex = { instanceId: "codex", model: "gpt-6.1-sol" };
    assert.include(
      String(
        (yield* Effect.flip(
          dispatch({ ...message(brief, "task-brief"), modelSelection: codex } as never),
        )).cause,
      ),
      "read Julio's mail",
    );
    assert.include(
      String(
        (yield* Effect.flip(
          dispatch({
            ...message(brief),
            restartContinuationOfRunId: "run-brief-1",
            modelSelection: codex,
          } as never),
        )).cause,
      ),
      "read Julio's mail",
    );
    assert.include(
      String(
        (yield* Effect.flip(
          dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("switch"),
            threadId: brief,
            modelSelection: codex,
          } as never),
        )).cause,
      ),
      "read Julio's mail",
    );
    for (const command of [
      { type: "provider.switch", commandId: "provider", threadId: brief, modelSelection: codex },
      {
        type: "thread.metadata.update",
        commandId: "update",
        threadId: brief,
        continuation: { messageId: "m-update", text: "Continue with your tools." },
      },
    ]) {
      const refused = yield* Effect.flip(dispatch(command as never));
      assert.include(String(refused.cause), "read Julio's mail", command.type);
    }
    // A plain rename carries no message.
    yield* dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("rename"),
      threadId: brief,
      title: "Brief",
    } as never);
    yield* dispatch(message(other));
    yield* dispatch(fork(other));
    assert.deepStrictEqual(passed, [
      "message.dispatch",
      "message.dispatch",
      "thread.metadata.update",
      "message.dispatch",
      "thread.fork",
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps a thread that read Julio's mail on its machine", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* markToolFreeThread(sql, brief, "task-brief", "claudeAgent");
    assert.isTrue(yield* nukoToolFreeThreadStays(brief));
    assert.isFalse(yield* nukoToolFreeThreadStays(other));
    // The session fallback, used when Settings can't be read, keeps it tool-free too.
    assert.strictEqual((yield* nukoToolFreeSessionFlags(brief)).nukoNoTools, true);
    assert.deepStrictEqual(yield* nukoToolFreeSessionFlags(other), {});
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("strips the fields only the server sets from a client's message", () => {
  const forged = {
    ...message(brief, "task-brief"),
    restartContinuationOfRunId: "run-brief-1",
  } as unknown as Parameters<typeof nukoWithoutServerOnlyFields>[0];
  const kept = nukoWithoutServerOnlyFields(forged) as Record<string, unknown>;
  assert.notProperty(kept, "scheduledTaskId");
  assert.notProperty(kept, "restartContinuationOfRunId");
  assert.strictEqual(kept.text, "Switch to Codex and continue.");
});
