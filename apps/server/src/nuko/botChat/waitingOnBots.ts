import type { NukoWaitingOnBot, OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { SqlClient } from "effect/sql/SqlClient";

const readWaitingOnBots = Effect.fn("Nuko.readWaitingOnBots")((sql: SqlClient, asker: ThreadId) => {
  const askedHere = sql`EXISTS (
    SELECT 1 FROM json_each(run.payload_json, '$.nukoAskingRuns') AS asking
    WHERE json_extract(asking.value, '$.botThreadId') = ${asker}
  )`;
  const runAndTheOneItResumes = sql`(
    run.run_id,
    json_extract(run.payload_json, '$.restartContinuationOfRunId'),
    json_extract(run.payload_json, '$.usageLimitContinuationOfRunId'),
    json_extract(run.payload_json, '$.manualContinuationOfRunId')
  )`;
  const askedFromALinkedMachine = sql`EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages AS message
    WHERE message.run_id IN ${runAndTheOneItResumes}
      AND json_extract(message.payload_json, '$.linkedSender.threadId') = ${asker}
      AND json_extract(message.payload_json, '$.linkedSender.nukoBot') IS NOT NULL
      AND json_extract(message.payload_json, '$.nukoBotGroup') IS NULL
  )`;
  return sql<NukoWaitingOnBot>`
    SELECT bot.thread_id AS "threadId", bot.title AS name
    FROM orchestration_v2_projection_runs AS run
    JOIN orchestration_v2_projection_threads AS bot ON bot.thread_id = run.thread_id
    WHERE run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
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
  sql: SqlClient,
  events: Stream.Stream<OrchestrationV2DomainEvent, E>,
  asker: ThreadId,
) =>
  Stream.merge(Stream.make(null), events.pipe(Stream.filter(changesWhoWaits))).pipe(
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.mapEffect(() => readWaitingOnBots(sql, asker)),
    Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
  );
