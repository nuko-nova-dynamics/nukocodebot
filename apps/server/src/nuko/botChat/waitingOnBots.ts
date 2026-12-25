import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoWaitingOnBot } from "@t3tools/contracts/nuko/botChat";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";

const readWaitingOnBots = Effect.fn("Nuko.readWaitingOnBots")((
  sql: SqlClient.SqlClient,
  asker: ThreadId,
) => {
  const askedHere = sql`EXISTS (
    SELECT 1 FROM json_each(run.payload_json, '$.nukoAskingRuns') AS asking
    WHERE json_extract(asking.value, '$.botThreadId') = ${asker}
  )`;
  const unfinished = sql`('queued', 'preparing', 'starting', 'running', 'waiting')`;
  const wholeTurns = sql`turn(unfinished_run_id, run_id) AS (
    SELECT run_id, run_id FROM orchestration_v2_projection_runs WHERE status IN ${unfinished}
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
  )`;
  const askedFromALinkedMachine = sql`EXISTS (
    SELECT 1 FROM turn
    JOIN orchestration_v2_projection_messages AS message ON message.run_id = turn.run_id
    WHERE turn.unfinished_run_id = run.run_id
      AND json_extract(message.payload_json, '$.linkedSender.threadId') = ${asker}
      AND json_extract(message.payload_json, '$.linkedSender.nukoBot') IS NOT NULL
      AND json_extract(message.payload_json, '$.nukoBotGroup') IS NULL
  )`;
  return sql<NukoWaitingOnBot>`
    WITH RECURSIVE ${wholeTurns}
    SELECT bot.thread_id AS "threadId", bot.title AS name
    FROM orchestration_v2_projection_runs AS run
    JOIN orchestration_v2_projection_threads AS bot ON bot.thread_id = run.thread_id
    WHERE run.status IN ${unfinished}
      AND bot.thread_id <> ${asker}
      AND bot.deleted_at IS NULL
      AND json_extract(bot.payload_json, '$.botConfig') IS NOT NULL
      AND (${askedHere} OR ${askedFromALinkedMachine})
    GROUP BY bot.thread_id
    ORDER BY MIN(run.requested_at), bot.thread_id
  `;
});

const changesWhoWaits = (event: OrchestrationV2DomainEvent) =>
  event.type === "run.created" ||
  event.type === "run.updated" ||
  (event.type === "message.updated" && event.payload.role === "user");

export const nukoWaitingOnBots = <E>(
  sql: SqlClient.SqlClient,
  events: Stream.Stream<OrchestrationV2DomainEvent, E>,
  asker: ThreadId,
) =>
  Stream.merge(Stream.make(null), events.pipe(Stream.filter(changesWhoWaits))).pipe(
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.mapEffect(() => readWaitingOnBots(sql, asker)),
    Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
  );
