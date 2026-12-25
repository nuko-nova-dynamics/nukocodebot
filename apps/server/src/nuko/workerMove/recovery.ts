import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const PREPARING_STALE_MS = 120_000;

export interface MoveJournal {
  readonly bot_thread_id: ThreadId;
  readonly source_environment: EnvironmentId;
  readonly source_thread: ThreadId;
  readonly move_id: string;
  readonly work_id: string;
  readonly destination_environment: EnvironmentId;
  readonly phase:
    | "preparing"
    | "committed"
    | "returning"
    | "activation_unknown"
    | "failed"
    | "done";
  readonly result: string | null;
  readonly attempts: number;
  readonly start_turn: number;
  readonly activation_attempted: number;
  readonly source_machine: string | null;
}

export const sweepWorkerMoves = Effect.fn("Nuko.sweepWorkerMoves")(function* <E, R>(
  sql: SqlClient.SqlClient,
  recover: (entry: MoveJournal) => Effect.Effect<unknown, E, R>,
) {
  yield* sweepDue(
    sql,
    sql<MoveJournal>`SELECT * FROM nuko_worker_moves WHERE phase IN ('preparing', 'committed', 'returning')`,
    recover,
    (
      entry,
      retryAt,
    ) => sql`UPDATE nuko_worker_moves SET attempts = attempts + 1, next_attempt = ${retryAt}
      WHERE move_id = ${entry.move_id} AND phase IN ('preparing', 'committed', 'returning')`,
  );
});

export interface MoveCleanup {
  readonly move_id: string;
  readonly bot_thread_id: ThreadId;
  readonly destination_environment: EnvironmentId;
  readonly attempts: number;
}

export const sweepWorkerMoveCleanup = Effect.fn("Nuko.sweepWorkerMoveCleanup")(function* <E, R>(
  sql: SqlClient.SqlClient,
  abort: (entry: MoveCleanup) => Effect.Effect<unknown, E, R>,
) {
  yield* sweepDue(
    sql,
    sql<MoveCleanup>`SELECT * FROM nuko_worker_move_cleanup WHERE 1 = 1`,
    (entry) =>
      abort(entry).pipe(
        Effect.andThen(sql`DELETE FROM nuko_worker_move_cleanup WHERE move_id = ${entry.move_id}`),
      ),
    (entry, retryAt) => sql`UPDATE nuko_worker_move_cleanup SET attempts = attempts + 1,
      next_attempt = ${retryAt} WHERE move_id = ${entry.move_id}`,
  );
});

const sweepDue = Effect.fn("Nuko.sweepDueWorkerMoves")(function* <
  Row extends { readonly attempts: number },
  E,
  R,
  SaveError,
>(
  sql: SqlClient.SqlClient,
  select: ReturnType<typeof sql<Row>>,
  recover: (entry: Row) => Effect.Effect<unknown, E, R>,
  saveRetry: (entry: Row, retryAt: number) => Effect.Effect<unknown, SaveError>,
) {
  const now = yield* Clock.currentTimeMillis;
  const due =
    yield* sql<Row>`${select} AND next_attempt <= ${now} ORDER BY next_attempt LIMIT 16`.pipe(
      NodeSqliteClient.readOnly,
    );
  yield* Effect.forEach(
    due,
    (entry) =>
      recover(entry).pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            const retryAt =
              (yield* Clock.currentTimeMillis) +
              Math.min(300_000, 15_000 * 2 ** Math.min(entry.attempts, 5));
            yield* saveRetry(entry, retryAt);
          }),
        ),
      ),
    { concurrency: 4, discard: true },
  );
});

export const workerMoveRecoveryLoop = <E, R>(sweep: Effect.Effect<unknown, E, R>) =>
  Effect.forever(
    sweep.pipe(Effect.ignoreCause({ log: true }), Effect.andThen(Effect.sleep("15 seconds"))),
  );
