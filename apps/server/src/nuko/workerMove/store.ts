import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

const initializeWorkerMoves = Semaphore.makeUnsafe(1);
const initializedDatabases = new WeakSet<SqlClient.SqlClient>();
const guardedDatabases = new WeakSet<SqlClient.SqlClient>();
export const hasWorkerMoveGuard = (sql: SqlClient.SqlClient) => guardedDatabases.has(sql);

export const WorkerMoveControl = Context.Reference<boolean>("Nuko.WorkerMoveControl", {
  defaultValue: () => false,
});

function locks() {
  const locksByKey = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  const withLock = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const lock = locksByKey.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
        lock.users++;
        locksByKey.set(key, lock);
        return lock;
      }),
      (lock) => lock.semaphore.withPermit(effect),
      (lock) =>
        Effect.sync(() => {
          if (--lock.users === 0) locksByKey.delete(key);
        }),
    );
  return { withLock, held: (key: string) => locksByKey.has(key) };
}

export const withWorkerMoveLock = locks().withLock;
const botWorkerMoveLock = locks();
const botWorkerKey = (bot: ThreadId, environmentId: string, threadId: ThreadId) =>
  JSON.stringify([bot, environmentId, threadId]);
export const withBotWorkerMoveLock = <A, E, R>(
  bot: ThreadId,
  environmentId: string,
  threadId: ThreadId,
  effect: Effect.Effect<A, E, R>,
) => botWorkerMoveLock.withLock(botWorkerKey(bot, environmentId, threadId), effect);

export const workerMoveStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (initializedDatabases.has(sql)) return sql;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_worker_move_peers (
      thread_id TEXT PRIMARY KEY, move_id TEXT NOT NULL,
      owner_environment TEXT NOT NULL, owner_thread TEXT NOT NULL,
      state TEXT NOT NULL, data TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_worker_moves (
      bot_thread_id TEXT NOT NULL, source_environment TEXT NOT NULL, source_thread TEXT NOT NULL,
      destination_environment TEXT NOT NULL, move_id TEXT NOT NULL, work_id TEXT NOT NULL,
      phase TEXT NOT NULL, result TEXT, next_attempt REAL NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0, start_turn INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (bot_thread_id, source_environment, source_thread)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_worker_move_cancellations (
      move_id TEXT NOT NULL, thread_id TEXT NOT NULL, owner_environment TEXT NOT NULL,
      owner_thread TEXT NOT NULL, PRIMARY KEY (move_id, thread_id, owner_environment, owner_thread)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_worker_move_cleanup (
      move_id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL, destination_environment TEXT NOT NULL,
      next_attempt REAL NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0
    )
  `;
  const columns = new Set(
    (yield* sql<{ name: string }>`PRAGMA table_info(nuko_worker_moves)`).map(({ name }) => name),
  );
  if (!columns.has("next_attempt"))
    yield* sql`ALTER TABLE nuko_worker_moves ADD COLUMN next_attempt REAL NOT NULL DEFAULT 0`;
  if (!columns.has("attempts"))
    yield* sql`ALTER TABLE nuko_worker_moves ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`;
  if (!columns.has("start_turn"))
    yield* sql`ALTER TABLE nuko_worker_moves ADD COLUMN start_turn INTEGER NOT NULL DEFAULT 1`;
  if (!columns.has("activation_attempted"))
    yield* sql`ALTER TABLE nuko_worker_moves ADD COLUMN activation_attempted INTEGER NOT NULL DEFAULT -1`;
  if (!columns.has("source_machine"))
    yield* sql`ALTER TABLE nuko_worker_moves ADD COLUMN source_machine TEXT`;
  initializedDatabases.add(sql);
  return sql;
}).pipe(initializeWorkerMoves.withPermit);

export interface PeerRow {
  readonly thread_id: string;
  readonly move_id: string;
  readonly owner_environment: string;
  readonly owner_thread: string;
  readonly state: "reserved" | "moved" | "staged" | "idle" | "active" | "discarded";
  readonly data: string;
}

export const peerRow = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<PeerRow>`SELECT * FROM nuko_worker_move_peers WHERE thread_id = ${threadId}`.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]),
  );

export const moveAddress = (environmentId: string, threadId: string) =>
  `threadId "${threadId}" with environmentId "${environmentId}"`;

export const movedMessage = (row: Pick<PeerRow, "data">) => `This worker moved. Use ${row.data}.`;

export const SOURCE_LEASE_MS = 180_000;
export const reservationExpired = (row: PeerRow, now: number) =>
  row.state === "reserved" && Number(row.data) <= now;

function startsOrSteers(command: OrchestrationV2ServerCommand) {
  switch (command.type) {
    case "message.dispatch":
    case "queued-message.promote-to-steer":
    case "queue.resume":
    case "queued-run.start":
    case "prepared-run.release":
    case "prepared-run.retry":
    case "runtime-request.release-to-message":
    case "provider.switch":
    case "thread.guest-message.submit":
    case "thread.pull-request-watch.checks-reopen":
      return true;
    case "thread.metadata.update":
      return command.continuation !== undefined;
    default:
      return false;
  }
}

export const guardWorkerMoveDispatch = Effect.fn("Nuko.guardWorkerMoveDispatch")(function* <
  A,
  E,
  R,
>(
  dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<A, E, R>,
  target: (command: OrchestrationV2ServerCommand) => ThreadId,
  DispatchError: new (input: {
    commandId: OrchestrationV2ServerCommand["commandId"];
    commandType: string;
    cause: unknown;
  }) => E,
) {
  const service = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(service)) return dispatch;
  const sql = yield* workerMoveStore.pipe(
    Effect.provideService(SqlClient.SqlClient, service.value),
    Effect.orDie,
  );
  guardedDatabases.add(sql);
  const refuse = (command: OrchestrationV2ServerCommand, cause: string) =>
    new DispatchError({ commandId: command.commandId, commandType: command.type, cause });
  return (command: OrchestrationV2ServerCommand): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      if (yield* WorkerMoveControl) return yield* dispatch(command);
      const threadId = target(command);
      return yield* withWorkerMoveLock(
        threadId,
        Effect.gen(function* () {
          const row = yield* peerRow(sql, threadId).pipe(
            Effect.mapError(() => refuse(command, "Worker move status could not be read.")),
          );
          if (row?.state === "moved" && startsOrSteers(command))
            return yield* Effect.fail(refuse(command, movedMessage(row)));
          const now = yield* Clock.currentTimeMillis;
          if (
            command.type !== "thread.visit" &&
            ((row?.state === "reserved" && !reservationExpired(row, now)) ||
              ((row?.state === "staged" || row?.state === "discarded") &&
                command.type !== "thread.archive" &&
                command.type !== "thread.delete"))
          )
            return yield* Effect.fail(
              refuse(
                command,
                row.state === "reserved"
                  ? "This worker is held for a move. Ask its Bot to run t3_bot_worker_move with action release, or retry after the three-minute hold expires."
                  : "This destination has not accepted work. You can archive or delete this thread.",
              ),
            );
          if (row?.state === "idle" && command.type === "message.dispatch") {
            const existingRun =
              yield* sql`SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} LIMIT 1`.pipe(
                NodeSqliteClient.readOnly,
                Effect.mapError(() =>
                  refuse(command, "Could not read the continued worker's history."),
                ),
              );
            if (existingRun.length === 0)
              return yield* dispatch({
                ...command,
                text: `${row.data}\n\nNew request:\n${command.text}`,
              });
          }
          return yield* dispatch(command);
        }),
      );
    });
});

const suppressMovedWorkerWake = (
  sql: SqlClient.SqlClient,
  bot: ThreadId,
  environmentId: string,
  threadId: ThreadId,
) =>
  sql`SELECT 1 FROM nuko_worker_moves WHERE bot_thread_id = ${bot}
    AND source_environment = ${environmentId} AND source_thread = ${threadId}
    AND phase IN ('committed', 'returning', 'activation_unknown', 'done')
    UNION ALL SELECT 1 FROM nuko_worker_moves WHERE bot_thread_id = ${bot}
      AND destination_environment = ${environmentId}
      AND 'nuko-worker-move:' || move_id = ${threadId}
      AND phase IN ('committed', 'returning', 'activation_unknown')`.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.length > 0),
  );

export const guardLinkedWorkerWake =
  (sql: SqlClient.SqlClient, bot: ThreadId, environmentId: string, threadId: ThreadId) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() =>
      botWorkerMoveLock.held(botWorkerKey(bot, environmentId, threadId))
        ? Effect.void
        : suppressMovedWorkerWake(sql, bot, environmentId, threadId).pipe(
            Effect.flatMap((suppressed) => (suppressed ? Effect.void : Effect.asVoid(effect))),
          ),
    );
