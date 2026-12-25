import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { renderOwnerText } from "../owner.ts";

/**
 * Threads whose transcript holds the owner's mail, such as a morning-brief run. A row outlives the
 * routine that made it, because the mail stays in the transcript: every session on the thread
 * gets no tool, and nothing continues or copies it into a session that could have some.
 */
const ensureTable = (sql: SqlClient.SqlClient) =>
  sql`
    CREATE TABLE IF NOT EXISTS nuko_tool_free_threads (
      thread_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      marked_at TEXT NOT NULL
    )
  `.pipe(Effect.asVoid);

export const markToolFreeThread = Effect.fn("Nuko.markToolFreeThread")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  /** The routine whose prompt alone may still start the thread, as on a restart. */
  taskId: string,
  /** The provider it runs on: the one provider that keeps it without tools, so it stays there. */
  providerInstanceId: string,
) {
  yield* ensureTable(sql);
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT OR IGNORE INTO nuko_tool_free_threads (thread_id, task_id, provider_instance_id, marked_at)
    VALUES (${threadId}, ${taskId}, ${providerInstanceId}, ${at})
  `;
});

/** The thread's routine task and provider when it read the owner's mail; null for any other thread. */
const toolFreeMark = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  ensureTable(sql).pipe(
    Effect.andThen(
      sql<{ task_id: string; provider_instance_id: string }>`
        SELECT task_id, provider_instance_id FROM nuko_tool_free_threads
        WHERE thread_id = ${threadId} LIMIT 1
      `,
    ),
    Effect.map((rows) => rows[0] ?? null),
  );

export const isToolFreeThread = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  toolFreeMark(sql, threadId).pipe(Effect.map((mark) => mark !== null));

/**
 * A client's dispatch never carries the fields only the server sets: a scheduled task's prompt and
 * a restart's continuation. A thread that read the owner's mail trusts those two alone.
 */
export const nukoWithoutServerOnlyFields = (
  command: OrchestrationV2Command,
): OrchestrationV2Command => {
  if (command.type !== "message.dispatch") return command;
  const {
    scheduledTaskId: _scheduledTaskId,
    restartContinuationOfRunId: _restartContinuationOfRunId,
    restartBackgroundWorkOnly: _restartBackgroundWorkOnly,
    backgroundContinuationOfRunId: _backgroundContinuationOfRunId,
    backgroundContinuationLaunchItemId: _backgroundContinuationLaunchItemId,
    nukoMixedOriginWake: _nukoMixedOriginWake,
    nukoSenderDevice: _nukoSenderDevice,
    nukoOntoBackup: _nukoOntoBackup,
    nukoHolder: _nukoHolder,
    ...rest
  } = command;
  return rest;
};

export const nukoToolFreeRefused = () =>
  renderOwnerText(
    "This thread read {{owner's}} mail, so it stays closed: it cannot be continued, sent to another model or machine, or forked. Ask the Bot in its own chat instead.",
  );

/**
 * The session settings a marked thread keeps when the normal lookup fails, as when Settings can't be
 * read: no tool at all. Fails closed.
 */
export const nukoToolFreeSessionFlags = (threadId: ThreadId) =>
  nukoToolFreeThreadStays(threadId).pipe(
    Effect.map((stays) =>
      stays
        ? {
            nukoStrictMcpConfig: true as const,
            nukoBlockWorkspaceMcpJson: true as const,
            nukoNoFolderServers: true as const,
            nukoNoTools: true as const,
          }
        : {},
    ),
  );

/** A move to another machine imports the transcript into a thread with tools. Fails closed. */
export const nukoToolFreeThreadStays = (threadId: ThreadId) =>
  Effect.serviceOption(SqlClient.SqlClient).pipe(
    Effect.flatMap((sql) =>
      Option.isNone(sql) ? Effect.succeed(false) : isToolFreeThread(sql.value, threadId),
    ),
    Effect.orElseSucceed(() => true),
  );

/**
 * Lets a tool-free thread take only its routine's own prompt and the server's restart continuation.
 * A follow-up (a message, or one a thread update carries) or a provider switch could move it to a
 * provider that cannot run without tools, and a fork would copy the mail into a thread with them.
 */
export const guardToolFreeDispatch = Effect.fn("Nuko.guardToolFreeDispatch")(function* <A, E, R>(
  dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<A, E, R>,
  DispatchError: new (input: {
    commandId: OrchestrationV2ServerCommand["commandId"];
    commandType: string;
    cause: unknown;
  }) => E,
) {
  const service = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(service)) return dispatch;
  const sql = service.value;
  const refuse = (command: OrchestrationV2ServerCommand, cause: string) =>
    new DispatchError({ commandId: command.commandId, commandType: command.type, cause });
  return (command: OrchestrationV2ServerCommand): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const source =
        command.type === "message.dispatch" ||
        command.type === "thread.model-selection.set" ||
        command.type === "provider.switch" ||
        (command.type === "thread.metadata.update" && command.continuation !== undefined)
          ? command.threadId
          : command.type === "thread.fork"
            ? command.sourceThreadId
            : null;
      if (source !== null) {
        const mark = yield* toolFreeMark(sql, source).pipe(
          Effect.mapError(() =>
            refuse(
              command,
              renderOwnerText("Whether this thread read {{owner's}} mail could not be checked."),
            ),
          ),
        );
        // Its routine's prompt, or the server's own continuation of a run a restart cut short (a
        // client can set neither), and only on the provider it ran on.
        const ownPrompt =
          mark !== null &&
          command.type === "message.dispatch" &&
          (command.scheduledTaskId === mark.task_id ||
            command.restartContinuationOfRunId !== undefined) &&
          (command.modelSelection === undefined ||
            command.modelSelection.instanceId === mark.provider_instance_id);
        if (mark !== null && !ownPrompt) {
          return yield* Effect.fail(refuse(command, nukoToolFreeRefused()));
        }
      }
      return yield* dispatch(command);
    });
});
