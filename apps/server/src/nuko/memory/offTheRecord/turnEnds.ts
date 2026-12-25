import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { EffectOutboxV2Shape } from "../../../orchestration-v2/EffectOutbox.ts";
import { keepOffTheRecord } from "../controlRules.ts";
import { ENDED_EARLY } from "./decided.ts";
import { learners } from "./learners.ts";
import { couldDecideOffTheRecord } from "./offered.ts";
import { messagesTheTurnSaw } from "./seen.ts";
import { botDecidesOffTheRecord } from "./switch.ts";

const decodeSaid = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ id: Schema.String, at: Schema.String, runId: Schema.String })),
  ),
);

interface EndedTurn {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly isBot: number;
  readonly said: string;
}

export const runsOfTheTurn = (
  sql: SqlClient.SqlClient,
  runId: ReturnType<SqlClient.SqlClient["literal"]>,
) => sql`(
  SELECT earlier.run_id
  FROM orchestration_v2_projection_runs this
  CROSS JOIN orchestration_v2_projection_runs earlier
  WHERE this.run_id = ${runId} AND earlier.thread_id = this.thread_id
    AND earlier.ordinal <= this.ordinal
    AND earlier.ordinal > COALESCE((
      SELECT done.ordinal FROM orchestration_v2_projection_runs done
      WHERE done.thread_id = this.thread_id AND done.ordinal < this.ordinal
        AND +done.status = 'completed'
      ORDER BY done.ordinal DESC LIMIT 1
    ), 0)
    AND (earlier.run_id = this.run_id OR earlier.status IN ${sql.literal(ENDED_EARLY)})
)`;

const turnsWithOwnersWords = (sql: SqlClient.SqlClient, runIds: ReadonlyArray<RunId>) =>
  sql<EndedTurn>`
    SELECT * FROM (
      SELECT run.run_id AS "runId", run.thread_id AS "threadId",
        json_extract(thread.payload_json, '$.botConfig') IS NOT NULL AS "isBot",
        (
          SELECT json_group_array(json_object(
            'id', m.message_id, 'at', m.created_at, 'runId', m.run_id
          ))
          FROM orchestration_v2_projection_messages m
          WHERE m.run_id IN ${runsOfTheTurn(sql, sql.literal("run.run_id"))} AND m.role = 'user'
            AND json_extract(m.payload_json, '$.createdBy') = 'user'
        ) AS said
      FROM orchestration_v2_projection_runs run
      JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
      WHERE ${sql.in("run.run_id", runIds)} AND run.status <> 'completed'
        AND thread.deleted_at IS NULL
    ) WHERE said <> '[]'
  `;

const settleTurns = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  outbox: Pick<EffectOutboxV2Shape, "enqueue">,
  runIds: ReadonlyArray<RunId>,
) {
  for (const { runId, threadId, isBot, said } of yield* turnsWithOwnersWords(sql, runIds)) {
    const messages = yield* decodeSaid(said);
    const hadTheTool = couldDecideOffTheRecord(threadId);
    const ofStoppedTurns = messages.filter((message) => message.runId !== runId);
    const seen = yield* messagesTheTurnSaw(
      sql,
      runId,
      hadTheTool ? ofStoppedTurns.map(({ id }) => id) : [],
    );
    const undecided = hadTheTool ? ofStoppedTurns.filter(({ id }) => !seen.has(id)) : messages;
    for (const { id, at } of undecided)
      yield* keepOffTheRecord({ threadId, id, sentAtMs: Date.parse(at) }, sql);
    if (undecided.length > 0)
      yield* Effect.logWarning("The Bot could not decide about these messages; they stay out.", {
        threadId,
        runId,
        hadTheTool,
        messages: undecided.length,
      });
    if (undecided.length === messages.length || isBot !== 1) continue;
    if (learners().engines().length === 0) continue;
    yield* outbox.enqueue([
      {
        id: `effect:nuko-learn-turn:${runId}`,
        commandId: CommandId.make(`command:nuko-learn-turn:${runId}`),
        threadId,
        request: { type: "nuko.learn-turn", runId },
      },
    ]);
  }
});

export const nukoStageTurnEnds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  outbox: Pick<EffectOutboxV2Shape, "enqueue">,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  if (!botDecidesOffTheRecord()) return;
  const completed = events.flatMap(({ event }) =>
    event.type === "run.updated" &&
    event.payload.status === "completed" &&
    event.payload.completedAt !== null
      ? [event.payload.id]
      : [],
  );
  if (completed.length === 0) return;
  const staged = yield* Effect.exit(sql.withTransaction(settleTurns(sql, outbox, completed)));
  if (Exit.isSuccess(staged)) return;
  const sqliteEndedTheWholeWrite = Cause.hasDies(staged.cause);
  if (sqliteEndedTheWholeWrite) return yield* Effect.failCause(staged.cause);
  yield* Effect.logWarning("Could not record what a turn may teach.", { cause: staged.cause });
});
