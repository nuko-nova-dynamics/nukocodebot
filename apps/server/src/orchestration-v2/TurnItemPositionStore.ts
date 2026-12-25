import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class TurnItemPositionStoreError extends Schema.TaggedError<TurnItemPositionStoreError>()(
  "TurnItemPositionStoreError",
  {
    threadId: ThreadId,
    turnItemId: TurnItemId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isTurnItemPositionStoreError = Schema.is(TurnItemPositionStoreError);

export interface TurnItemPositionStoreV2Shape {
  readonly allocate: (input: {
    readonly threadId: ThreadId;
    readonly turnItemId: TurnItemId;
    readonly runId: RunId | null;
    readonly runOrdinal?: number;
    // `run_start` takes the run's unused first slot, ahead of its items, and appends once it is taken.
    // `newest_run` puts an item with no run after the items of the newest run that left the queue.
    readonly placement?: "append" | "run_start" | "newest_run";
    // Keep an existing position even when it lies outside the run's range.
    readonly keepExisting?: boolean;
    readonly moveToEnd?: boolean;
  }) => Effect.Effect<number, TurnItemPositionStoreError>;
  readonly moveBefore: (input: {
    readonly threadId: ThreadId;
    readonly turnItemId: TurnItemId;
    readonly beforeTurnItemId: TurnItemId;
    readonly runId: RunId | null;
    readonly runOrdinal?: number;
  }) => Effect.Effect<
    {
      readonly ordinal: number;
      /** Set only when the moved item lay after `beforeTurnItemId` and vacated its old slot first. */
      readonly parkedOrdinal?: number;
      /** Items shifted up by 1, ordered highest new ordinal first for conflict-free replay. */
      readonly shifted: ReadonlyArray<{
        readonly turnItemId: TurnItemId;
        readonly ordinal: number;
      }>;
    },
    TurnItemPositionStoreError
  >;
  readonly normalize: (
    item: OrchestrationV2TurnItem,
    runOrdinal?: number,
    moveToEnd?: boolean,
  ) => Effect.Effect<OrchestrationV2TurnItem, TurnItemPositionStoreError>;
}

export class TurnItemPositionStoreV2 extends Context.Service<
  TurnItemPositionStoreV2,
  TurnItemPositionStoreV2Shape
>()("t3/orchestration-v2/TurnItemPositionStore/TurnItemPositionStoreV2") {}

// Standalone allocations and complete provider mutations use the same SQL.
// Keep the range lookup inside SQLite so no writer waits on Node to choose an ordinal.
export function preparePosition(
  sql: SqlClient.SqlClient,
  {
    threadId,
    turnItemId,
    runId,
    runOrdinal,
    placement,
    keepExisting,
    moveToEnd,
  }: Parameters<TurnItemPositionStoreV2Shape["allocate"]>[0],
) {
  const run =
    runOrdinal !== undefined
      ? sql`${runOrdinal}`
      : placement === "newest_run"
        ? sql`(SELECT MAX(ordinal) FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND status <> 'queued')`
        : sql`(SELECT ordinal FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND run_id = ${runId})`;
  const bounds = sql`WITH bounds AS (SELECT ${run} * 1000000 AS base)`;
  const position = sql<{
    readonly ordinal: number;
  }>`SELECT ordinal FROM orchestration_v2_turn_item_positions
    WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}`;
  const lo = sql`(SELECT COALESCE(base,0) FROM bounds)`;
  const range = sql`thread_id = ${threadId} AND ordinal BETWEEN ${lo} AND ${lo}+999999`;
  const last = sql`(SELECT MAX(ordinal) FROM orchestration_v2_turn_item_positions WHERE ${range})`;
  const next = sql`COALESCE(${last},${lo})+1`;
  const allocate =
    placement === "run_start"
      ? sql`CASE WHEN EXISTS(SELECT 1 FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId} AND ordinal = ${lo}) THEN ${next} ELSE ${lo} END`
      : next;
  const writes = [];
  if (moveToEnd || (!keepExisting && (runId !== null || runOrdinal !== undefined))) {
    // A steer that missed its turn moves into the next run's range.
    writes.push(sql`${bounds} UPDATE orchestration_v2_turn_item_positions
      SET ordinal = (${allocate})
      WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId} AND ${
        moveToEnd
          ? sql`ordinal IS NOT ${last}`
          : sql`ordinal NOT BETWEEN (SELECT base FROM bounds) AND (SELECT base+999999 FROM bounds)`
      }`);
  }
  writes.push(sql`${bounds} INSERT INTO orchestration_v2_turn_item_positions(thread_id,turn_item_id,ordinal)
    SELECT ${threadId},${turnItemId},(${allocate}) WHERE NOT EXISTS (${position})`);
  return { writes, position, ordinal: sql`(${position})` };
}

export const layer: Layer.Layer<TurnItemPositionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  TurnItemPositionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const allocate: TurnItemPositionStoreV2Shape["allocate"] =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(
        function* (input) {
          const { threadId, turnItemId } = input;
          const { writes, position } = preparePosition(sql, input);
          const results = yield* sql.batch([...writes, position] as const);
          const ordinal = (results.at(-1)?.[0] as { readonly ordinal: number } | undefined)
            ?.ordinal;
          if (ordinal === undefined) {
            return yield* new TurnItemPositionStoreError({
              threadId,
              turnItemId,
              cause: "Position allocation returned no row.",
            });
          }
          return ordinal;
        },
        (effect, { threadId, turnItemId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isTurnItemPositionStoreError(cause)
                ? cause
                : new TurnItemPositionStoreError({ threadId, turnItemId, cause }),
            ),
          ),
      );

    const moveBefore: TurnItemPositionStoreV2Shape["moveBefore"] =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(
        function* ({
          threadId,
          turnItemId,
          beforeTurnItemId,
          runId,
          runOrdinal: suppliedRunOrdinal,
        }) {
          const runRows =
            runId === null || suppliedRunOrdinal !== undefined
              ? []
              : yield* sql<{ readonly ordinal: number }>`
                SELECT ordinal
                FROM orchestration_v2_projection_runs
                WHERE thread_id = ${threadId} AND run_id = ${runId}
                LIMIT 1
              `;
          const runOrdinal = suppliedRunOrdinal ?? runRows[0]?.ordinal ?? null;
          const lowerBound = runOrdinal === null ? 0 : runOrdinal * 1_000_000;
          const upperBound = runOrdinal === null ? 999_999 : lowerBound + 999_999;

          const beforeRows = yield* sql<{ readonly ordinal: number }>`
            SELECT ordinal
            FROM orchestration_v2_turn_item_positions
            WHERE thread_id = ${threadId} AND turn_item_id = ${beforeTurnItemId}
            LIMIT 1
          `;
          const beforeOrdinal = beforeRows[0]?.ordinal;
          if (
            beforeOrdinal === undefined ||
            beforeTurnItemId === turnItemId ||
            beforeOrdinal < lowerBound ||
            beforeOrdinal > upperBound
          ) {
            const ordinal = yield* allocate({
              threadId,
              turnItemId,
              runId,
              ...(suppliedRunOrdinal === undefined ? {} : { runOrdinal: suppliedRunOrdinal }),
              moveToEnd: true,
            });
            return { ordinal, shifted: [] };
          }

          const existing = yield* sql<{ readonly ordinal: number }>`
            SELECT ordinal
            FROM orchestration_v2_turn_item_positions
            WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}
            LIMIT 1
          `;
          const current = existing[0]?.ordinal;
          if (current !== undefined && current >= lowerBound && current < beforeOrdinal) {
            const between = yield* sql<{ readonly occupied: number }>`
              SELECT 1 AS occupied
              FROM orchestration_v2_turn_item_positions
              WHERE thread_id = ${threadId}
                AND ordinal > ${current}
                AND ordinal < ${beforeOrdinal}
              LIMIT 1
            `;
            if (between.length === 0) {
              return { ordinal: current, shifted: [] };
            }
          }

          const moveBackwardInRun =
            current !== undefined && current > beforeOrdinal && current <= upperBound;
          const toShift = moveBackwardInRun
            ? yield* sql<{ readonly turnItemId: TurnItemId; readonly ordinal: number }>`
                SELECT turn_item_id AS "turnItemId", ordinal
                FROM orchestration_v2_turn_item_positions
                WHERE thread_id = ${threadId}
                  AND ordinal >= ${beforeOrdinal}
                  AND ordinal < ${current}
                ORDER BY ordinal DESC
              `
            : yield* sql<{ readonly turnItemId: TurnItemId; readonly ordinal: number }>`
                SELECT turn_item_id AS "turnItemId", ordinal
                FROM orchestration_v2_turn_item_positions
                WHERE thread_id = ${threadId}
                  AND ordinal >= ${beforeOrdinal}
                  AND ordinal <= ${upperBound}
                  AND turn_item_id <> ${turnItemId}
                ORDER BY ordinal DESC
              `;

          let parkedOrdinal: number | undefined;
          if (moveBackwardInRun) {
            const maxRows = yield* sql<{ readonly maxOrdinal: number }>`
              SELECT MAX(ordinal) AS "maxOrdinal"
              FROM orchestration_v2_turn_item_positions
              WHERE thread_id = ${threadId}
                AND ordinal >= ${lowerBound}
                AND ordinal <= ${upperBound}
            `;
            const candidate = (maxRows[0]?.maxOrdinal ?? current) + 1;
            if (candidate > upperBound) {
              return { ordinal: current, shifted: [] };
            }
            parkedOrdinal = candidate;
            yield* sql`
              UPDATE orchestration_v2_turn_item_positions
              SET ordinal = ${parkedOrdinal}
              WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}
            `;
          } else if ((toShift[0]?.ordinal ?? beforeOrdinal) >= upperBound) {
            const ordinal = yield* allocate({
              threadId,
              turnItemId,
              runId,
              ...(suppliedRunOrdinal === undefined ? {} : { runOrdinal: suppliedRunOrdinal }),
              moveToEnd: true,
            });
            return { ordinal, shifted: [] };
          }

          const shifted: Array<{ readonly turnItemId: TurnItemId; readonly ordinal: number }> = [];
          for (const row of toShift) {
            const nextOrdinal = row.ordinal + 1;
            yield* sql`
              UPDATE orchestration_v2_turn_item_positions
              SET ordinal = ${nextOrdinal}
              WHERE thread_id = ${threadId} AND turn_item_id = ${row.turnItemId}
            `;
            shifted.push({ turnItemId: row.turnItemId, ordinal: nextOrdinal });
          }

          if (current !== undefined) {
            yield* sql`
              UPDATE orchestration_v2_turn_item_positions
              SET ordinal = ${beforeOrdinal}
              WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}
            `;
          } else {
            yield* sql`
              INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
              VALUES (${threadId}, ${turnItemId}, ${beforeOrdinal})
            `;
          }

          return {
            ordinal: beforeOrdinal,
            ...(parkedOrdinal === undefined ? {} : { parkedOrdinal }),
            shifted,
          };
        },
        (effect, { threadId, turnItemId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isTurnItemPositionStoreError(cause)
                ? cause
                : new TurnItemPositionStoreError({ threadId, turnItemId, cause }),
            ),
          ),
      );

    return TurnItemPositionStoreV2.of({
      allocate,
      moveBefore,
      // Per-event normalization shares the enclosing orchestration span.
      normalize: Effect.fnUntraced(function* (item, runOrdinal, moveToEnd = false) {
        return yield* allocate({
          threadId: item.threadId,
          turnItemId: item.id,
          runId: item.runId,
          // Queued steers keep their submission order until their run starts (see Orchestrator).
          keepExisting: item.status === "pending",
          moveToEnd,
          ...(runOrdinal === undefined ? {} : { runOrdinal }),
          // A request that belongs to no run, its reply, and a failed delivery of that reply are
          // news. Clients would take a position ahead of the first run for history they have not
          // loaded, and drop it.
          ...(item.runId === null &&
          (item.nodeId === null
            ? item.type === "dynamic_tool" // nuko: a message the server posted, such as the brief
            : item.type === "approval_request" ||
              item.type === "user_input_request" ||
              item.type === "user_message" ||
              item.type === "error")
            ? { placement: "newest_run" as const }
            : {}),
        }).pipe(Effect.map((ordinal) => (item.ordinal === ordinal ? item : { ...item, ordinal })));
      }),
    });
  }),
);
