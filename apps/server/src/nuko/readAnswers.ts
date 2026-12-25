import { RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const ThreadRead = Schema.Struct({
  structuredContent: Schema.Struct({
    thread: Schema.Struct({ threadId: Schema.String }),
    recentRuns: Schema.Array(
      Schema.Struct({ runId: Schema.String, ordinal: Schema.Number, status: Schema.String }),
    ),
    items: Schema.Array(
      Schema.Struct({
        position: Schema.Number,
        runId: Schema.NullOr(Schema.String),
        type: Schema.String,
        textTruncated: Schema.Boolean,
      }),
    ),
    hasMore: Schema.Boolean,
  }),
});
const ReadInput = Schema.fromJsonString(
  Schema.Struct({
    beforePosition: Schema.optional(Schema.Unknown),
    afterPosition: Schema.optional(Schema.Unknown),
    itemId: Schema.optional(Schema.Unknown),
  }),
);
const decodeInput = Schema.decodeUnknownOption(ReadInput);
const decodeRead = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadRead));

const newestOf = <A>(all: ReadonlyArray<A>, place: (one: A) => number) =>
  all.toSorted((left, right) => place(right) - place(left))[0];

const readsUpToTheEnd = (input: string, hasMore: boolean) =>
  Option.match(decodeInput(input), {
    onNone: () => false,
    onSome: ({ beforePosition, afterPosition, itemId }) =>
      beforePosition == null && itemId == null && (afterPosition == null || !hasMore),
  });

export const nukoReadHoldsTheEnd = (
  { input, output }: { readonly input: string; readonly output: string },
  worker: ThreadId,
  runId: RunId,
) =>
  Option.match(decodeRead(output), {
    onNone: () => false,
    onSome: ({ structuredContent: { thread, recentRuns, items, hasMore } }) => {
      const run = newestOf(recentRuns, ({ ordinal }) => ordinal);
      const last = newestOf(items, ({ position }) => position);
      return (
        thread.threadId === worker &&
        readsUpToTheEnd(input, hasMore) &&
        run?.runId === runId &&
        run.status === "completed" &&
        last?.runId === runId &&
        last.type === "assistant_message" &&
        !last.textTruncated
      );
    },
  });

const LOOK_BACK_MS = 24 * 60 * 60_000;

export const nukoBotReadTheEnd = Effect.fn("Nuko.botReadTheEnd")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  worker: ThreadId,
  runId: RunId,
  nowMs: number,
) {
  const reads = yield* sql<{ readonly input: string | null; readonly output: string | null }>`
    SELECT json_extract(item.payload_json, '$.input') AS input,
      json_extract(item.payload_json, '$.output') AS output
    FROM orchestration_v2_projection_turn_items AS item
    JOIN orchestration_v2_projection_runs AS reader ON reader.run_id = item.run_id
    WHERE item.thread_id = ${botThreadId} AND item.type = 'dynamic_tool'
      AND item.status = 'completed'
      AND item.updated_at >= ${DateTime.formatIso(DateTime.makeUnsafe(nowMs - LOOK_BACK_MS))}
      AND reader.status = 'completed'
      AND json_extract(item.payload_json, '$.toolName') LIKE '%t3_thread_read'
      AND instr(item.payload_json, ${runId}) > 0
    ORDER BY item.updated_at DESC
  `;
  return reads.some(
    ({ input, output }) =>
      input !== null && output !== null && nukoReadHoldsTheEnd({ input, output }, worker, runId),
  );
});

const WakeKey = Schema.fromJsonString(
  Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String]),
);
const decodeWakeKey = Schema.decodeUnknownOption(WakeKey);

export const nukoEndedRunOf = (wakeKey: string, botThreadId: ThreadId): RunId | undefined => {
  const linked = Option.getOrUndefined(decodeWakeKey(wakeKey))?.[3];
  const local = wakeKey.endsWith(`:${botThreadId}`)
    ? wakeKey.slice(0, -`:${botThreadId}`.length)
    : undefined;
  const named = linked ?? local;
  return named?.startsWith("run:") ? RunId.make(named.slice("run:".length)) : undefined;
};
