import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const ACCEPTED = "accepted";

export const watcherReadsEventsAgain = (sql: SqlClient.SqlClient, taskId: ScheduledTaskId) =>
  sql`SELECT 1 FROM nuko_watchers WHERE task_id = ${taskId}`.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.orElseSucceed(() => false),
  );

export const saveAcceptedEvent = Effect.fn("RoutineAcceptedEvents.save")(
  function* (
    sql: SqlClient.SqlClient,
    event: {
      readonly taskId: ScheduledTaskId;
      readonly deliveryId: string;
      readonly text: string;
      readonly acceptedAt: string;
    },
  ) {
    if (yield* watcherReadsEventsAgain(sql, event.taskId)) return;
    yield* sql`
      INSERT INTO nuko_routine_kept_events (occurrence_id, task_id, text, received_at, run_id)
      SELECT ${`scheduled-task:${event.taskId}:webhook:${event.deliveryId}`}, task_id,
        ${event.text}, ${event.acceptedAt}, ${ACCEPTED}
      FROM nuko_routines WHERE task_id = ${event.taskId}
    `;
  },
  Effect.ignoreCause({ log: true }),
);

export const dropRefusedEvent = (sql: SqlClient.SqlClient, deliveryId: string) =>
  sql`
    DELETE FROM nuko_routine_kept_events
    WHERE run_id = ${ACCEPTED} AND instr(occurrence_id, ${`:webhook:${deliveryId}`}) > 0
  `.pipe(Effect.ignoreCause({ log: true }));

export const keepEventsAcceptedBefore = (sql: SqlClient.SqlClient, serverStartedAt: string) => sql`
  UPDATE nuko_routine_kept_events SET run_id = NULL
  WHERE run_id = ${ACCEPTED} AND received_at < ${serverStartedAt}
`;
