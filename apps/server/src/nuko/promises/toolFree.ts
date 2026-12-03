import type { OrchestrationV2ServerCommand, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Threads whose transcript holds Julio's mail, such as a morning-brief run. A row outlives the
 * routine that made it, because the mail stays in the transcript: every session on the thread
 * gets no tool, and nothing continues or copies it into a session that could have some.
 */
const ensureTable = (sql: SqlClient.SqlClient) =>
  sql`
    CREATE TABLE IF NOT EXISTS nuko_tool_free_threads (
      thread_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      marked_at TEXT NOT NULL
    )
  `.pipe(Effect.asVoid);

export const markToolFreeThread = Effect.fn("Nuko.markToolFreeThread")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  /** The routine whose prompt alone may still start the thread, as on a restart. */
  taskId: string,
) {
  yield* ensureTable(sql);
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT OR IGNORE INTO nuko_tool_free_threads (thread_id, task_id, marked_at)
    VALUES (${threadId}, ${taskId}, ${at})
  `;
});

/** The thread's routine task when it read Julio's mail; null for any other thread. */
const toolFreeTask = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  ensureTable(sql).pipe(
    Effect.andThen(
      sql<{ task_id: string }>`
        SELECT task_id FROM nuko_tool_free_threads WHERE thread_id = ${threadId} LIMIT 1
      `,
    ),
    Effect.map((rows) => rows[0]?.task_id ?? null),
  );

export const isToolFreeThread = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  toolFreeTask(sql, threadId).pipe(Effect.map((task) => task !== null));

export const NUKO_TOOL_FREE_REFUSED =
  "This thread read Julio's mail, so it stays closed: it cannot be continued, sent to another model or machine, or forked. Ask the Bot in its own chat instead.";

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
 * Lets a tool-free thread take only its routine's own prompt and the server's restart continuation. A follow-up
 * could switch it to a provider that cannot run without tools, and a fork would copy the mail into
 * a thread with them.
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
        command.type === "message.dispatch"
          ? command.threadId
          : command.type === "thread.fork"
            ? command.sourceThreadId
            : null;
      if (source !== null) {
        const task = yield* toolFreeTask(sql, source).pipe(
          Effect.mapError(() =>
            refuse(command, "Whether this thread read Julio's mail could not be checked."),
          ),
        );
        // Its routine's prompt, or the server's own continuation of a run a restart cut short.
        const ownPrompt =
          command.type === "message.dispatch" &&
          (command.scheduledTaskId === task ||
            (command.restartContinuationOfRunId !== undefined &&
              command.creationSource === "server"));
        if (task !== null && !ownPrompt) {
          return yield* Effect.fail(refuse(command, NUKO_TOOL_FREE_REFUSED));
        }
      }
      return yield* dispatch(command);
    });
});
