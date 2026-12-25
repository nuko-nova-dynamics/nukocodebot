import type * as SqlClient from "effect/sql/SqlClient";

import { continuesRunOf, ENDED_EARLY, messageIsDecided } from "./decided.ts";
import { botDecidesOffTheRecord } from "./switch.ts";
import { answeringTurnNeverSaw } from "./undecided.ts";
import { wasNotRead } from "./unread.ts";

type Fragment = ReturnType<SqlClient.SqlClient["literal"]>;

const stoppedBefore = (sql: SqlClient.SqlClient, runId: Fragment) =>
  botDecidesOffTheRecord()
    ? sql`
  UNION
  SELECT earlier.run_id
  FROM orchestration_v2_projection_runs this
  CROSS JOIN orchestration_v2_projection_runs earlier
  WHERE this.run_id = ${runId} AND earlier.thread_id = this.thread_id
    AND earlier.ordinal < this.ordinal
    AND earlier.ordinal > COALESCE((
      SELECT done.ordinal FROM orchestration_v2_projection_runs done
      WHERE done.thread_id = this.thread_id AND done.ordinal < this.ordinal
        AND +done.status = 'completed'
      ORDER BY done.ordinal DESC LIMIT 1
    ), 0)
    AND earlier.status IN ${sql.literal(ENDED_EARLY)}`
    : sql``;

export const runsOfTheTurn = (sql: SqlClient.SqlClient, runId: Fragment) => {
  const continues = sql.literal(continuesRunOf("later.payload_json"));
  return sql`(
  WITH RECURSIVE linked(run_id) AS (
    SELECT ${runId}
    UNION
    SELECT ${continues} FROM linked
    CROSS JOIN orchestration_v2_projection_runs later ON later.run_id = linked.run_id
    WHERE ${continues} IS NOT NULL
  )
  SELECT run_id FROM linked${stoppedBefore(sql, runId)}
)`;
};

export const runsThatAnswer = (sql: SqlClient.SqlClient, runIds: ReadonlyArray<string>) => {
  const continues = sql.literal(continuesRunOf("next.payload_json"));
  return sql`(
  WITH RECURSIVE linked(run_id) AS (
    SELECT run_id FROM orchestration_v2_projection_runs WHERE ${sql.in("run_id", runIds)}
    UNION
    SELECT next.run_id FROM linked CROSS JOIN orchestration_v2_projection_runs next
    WHERE json_valid(next.payload_json) AND ${continues} IS NOT NULL
      AND ${continues} = +linked.run_id
  )
  SELECT run_id FROM linked
  UNION
  SELECT answering.run_id
  FROM orchestration_v2_projection_runs own
  CROSS JOIN orchestration_v2_projection_runs answering
    ON answering.thread_id = own.thread_id AND answering.ordinal > own.ordinal
    AND answering.ordinal <= (
      SELECT done.ordinal FROM orchestration_v2_projection_runs done
      WHERE done.thread_id = own.thread_id AND done.ordinal > own.ordinal
        AND +done.status = 'completed'
      ORDER BY done.ordinal LIMIT 1
    )
  WHERE ${sql.in("own.run_id", runIds)} AND own.status IN ${sql.literal(ENDED_EARLY)}
)`;
};

export const keepsItsAnswerOut = (sql: SqlClient.SqlClient, message: string) =>
  botDecidesOffTheRecord()
    ? sql`(
  NOT ${messageIsDecided(sql, message)} AND NOT ${sql.literal(answeringTurnNeverSaw(message))}
  AND NOT ${sql.literal(wasNotRead(message))}
)`
    : sql.literal("0");

export const theTurnThatAnswered = (sql: SqlClient.SqlClient, own: string, message: string) =>
  botDecidesOffTheRecord()
    ? sql.literal(`${own}.status IN ${ENDED_EARLY} AND NOT ${answeringTurnNeverSaw(message)}
        AND NOT ${wasNotRead(message)}
        AND answering.run_id = (
          SELECT done.run_id FROM orchestration_v2_projection_runs done
          WHERE done.thread_id = ${own}.thread_id AND done.ordinal > ${own}.ordinal
            AND +done.status = 'completed'
          ORDER BY done.ordinal LIMIT 1
        )`)
    : sql.literal("1 = 0");
