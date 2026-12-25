import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoWaitingOnBot } from "@t3tools/contracts/nuko/botChat";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";

const UNFINISHED_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

interface CandidateBotRunRow {
  readonly runId: string;
  readonly threadId: ThreadId;
  readonly requestedAt: string;
  readonly name: string;
  readonly askedHere: number;
}

const compareBinary = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const readWaitingOnBots = Effect.fn("Nuko.readWaitingOnBots")(function* (
  sql: SqlClient.SqlClient,
  asker: ThreadId,
) {
  const candidates = yield* sql<CandidateBotRunRow>`
    SELECT
      run.run_id AS "runId",
      run.thread_id AS "threadId",
      run.requested_at AS "requestedAt",
      bot.title AS name,
      EXISTS (
        SELECT 1 FROM json_each(run.payload_json, '$.nukoAskingRuns') AS asking
        WHERE json_extract(asking.value, '$.botThreadId') = ${asker}
      ) AS "askedHere"
    FROM orchestration_v2_projection_runs AS run
    JOIN orchestration_v2_projection_threads AS bot ON bot.thread_id = run.thread_id
    WHERE run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      AND run.thread_id <> ${asker}
      AND bot.deleted_at IS NULL
      AND json_extract(bot.payload_json, '$.botConfig') IS NOT NULL
  `;
  if (candidates.length === 0) return [] as ReadonlyArray<NukoWaitingOnBot>;

  const earliestByBot = new Map<ThreadId, { readonly name: string; requestedAt: string }>();
  const recordMatch = (row: CandidateBotRunRow) => {
    const existing = earliestByBot.get(row.threadId);
    if (existing === undefined || compareBinary(row.requestedAt, existing.requestedAt) < 0) {
      earliestByBot.set(row.threadId, { name: row.name, requestedAt: row.requestedAt });
    }
  };

  for (const row of candidates) {
    if (row.askedHere === 1) recordMatch(row);
  }

  const unchecked = candidates.filter((row) => {
    if (row.askedHere === 1) return false;
    const existing = earliestByBot.get(row.threadId);
    return existing === undefined || compareBinary(row.requestedAt, existing.requestedAt) < 0;
  });

  if (unchecked.length > 0) {
    const uncheckedRunIds = unchecked.map((row) => row.runId);
    const linkedRows = yield* sql<{ readonly runId: string }>`
      WITH RECURSIVE turn(unfinished_run_id, run_id) AS (
        SELECT run_id, run_id
        FROM orchestration_v2_projection_runs
        WHERE ${sql.in("run_id", uncheckedRunIds)}
        UNION
        SELECT turn.unfinished_run_id, earlier.run_id
        FROM turn
        JOIN orchestration_v2_projection_runs AS later ON later.run_id = turn.run_id
        JOIN orchestration_v2_projection_runs AS earlier ON earlier.run_id = COALESCE(
          json_extract(later.payload_json, '$.restartContinuationOfRunId'),
          json_extract(later.payload_json, '$.usageLimitContinuationOfRunId'),
          json_extract(later.payload_json, '$.manualContinuationOfRunId'),
          json_extract(later.payload_json, '$.backgroundContinuationOfRunId')
        )
        WHERE earlier.status <> 'completed'
          OR json_extract(earlier.payload_json, '$.restartCancelledBackgroundWork') IS NOT NULL
          OR json_extract(later.payload_json, '$.backgroundContinuationOfRunId') = earlier.run_id
      )
      SELECT DISTINCT turn.unfinished_run_id AS "runId"
      FROM turn
      JOIN orchestration_v2_projection_messages AS message ON message.run_id = turn.run_id
      WHERE json_extract(message.payload_json, '$.linkedSender.threadId') = ${asker}
        AND json_extract(message.payload_json, '$.linkedSender.nukoBot') IS NOT NULL
        AND json_extract(message.payload_json, '$.nukoBotGroup') IS NULL
    `;
    if (linkedRows.length > 0) {
      const linkedIds = new Set(linkedRows.map((row) => row.runId));
      for (const row of unchecked) {
        if (linkedIds.has(row.runId)) recordMatch(row);
      }
    }
  }

  return [...earliestByBot.entries()]
    .toSorted(
      ([leftId, left], [rightId, right]) =>
        compareBinary(left.requestedAt, right.requestedAt) || compareBinary(leftId, rightId),
    )
    .map(([threadId, { name }]): NukoWaitingOnBot => ({ threadId, name }));
});

const runSignature = (run: OrchestrationV2Run, asker: ThreadId) =>
  [
    run.nukoAskingRuns?.some((asking) => asking.botThreadId === asker) === true ? "1" : "0",
    run.restartContinuationOfRunId ?? "",
    run.usageLimitContinuationOfRunId ?? "",
    run.manualContinuationOfRunId ?? "",
    run.backgroundContinuationOfRunId ?? "",
    run.restartCancelledBackgroundWork !== undefined ? "1" : "0",
    String(run.requestedAt),
  ].join("\0");

export const nukoWaitingOnBots = <E>(
  sql: SqlClient.SqlClient,
  events: Stream.Stream<OrchestrationV2DomainEvent, E>,
  asker: ThreadId,
) =>
  Stream.unwrap(
    Effect.sync(() => {
      const relevantThreads = new Set<ThreadId>();
      const seenUnfinishedRuns = new Map<string, string>();
      let initialized = false;
      let latestPassedSeq = 0;

      const shouldRefresh = (event: OrchestrationV2DomainEvent): boolean => {
        if (event.type === "thread.metadata-updated" || event.type === "thread.deleted") {
          return event.threadId !== asker && (!initialized || relevantThreads.has(event.threadId));
        }
        if (event.type === "message.updated") {
          if (
            event.payload.role !== "user" ||
            event.payload.threadId === asker ||
            event.payload.linkedSender?.threadId !== asker ||
            event.payload.linkedSender.nukoBot === undefined ||
            event.payload.nukoBotGroup !== undefined
          ) {
            return false;
          }
          relevantThreads.add(event.payload.threadId);
          return true;
        }
        if (event.type !== "run.created" && event.type !== "run.updated") return false;
        const run = event.payload;
        if (run.threadId === asker) return false;
        if (UNFINISHED_RUN_STATUSES.has(run.status)) {
          const sig = runSignature(run, asker);
          if (seenUnfinishedRuns.get(run.id) === sig) return false;
          if (seenUnfinishedRuns.size >= 1000) seenUnfinishedRuns.clear();
          seenUnfinishedRuns.set(run.id, sig);
          relevantThreads.add(run.threadId);
          return true;
        }
        seenUnfinishedRuns.delete(run.id);
        return (
          !initialized ||
          relevantThreads.has(run.threadId) ||
          run.status === "rolled_back" ||
          run.restartCancelledBackgroundWork !== undefined
        );
      };

      const triggers = Stream.merge(
        Stream.make(0),
        events.pipe(
          Stream.filter(shouldRefresh),
          Stream.map(() => {
            latestPassedSeq += 1;
            return latestPassedSeq;
          }),
        ),
      );

      return triggers.pipe(
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.mapEffect((seq) =>
          readWaitingOnBots(sql, asker).pipe(
            Effect.tap((waiting) =>
              Effect.sync(() => {
                initialized = true;
                if (seq === latestPassedSeq) {
                  relevantThreads.clear();
                }
                for (const bot of waiting) {
                  relevantThreads.add(bot.threadId);
                }
              }),
            ),
          ),
        ),
        Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
      );
    }),
  );
