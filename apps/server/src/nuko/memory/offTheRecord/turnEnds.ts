import {
  CommandId,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { EffectOutboxV2Shape } from "../../../orchestration-v2/EffectOutbox.ts";
import { aTurnCompleted } from "./decided.ts";
import { dropHeld, isHeld } from "./held.ts";
import { learners } from "./learners.ts";
import { couldDecideOffTheRecord } from "./offered.ts";
import { messagesTheTurnSaw } from "./seen.ts";
import { runsOfTheTurn } from "./turnRuns.ts";
import { botDecidesOffTheRecord } from "./switch.ts";
import { leaveUndecided } from "./undecided.ts";
import { wasNotRead } from "./unread.ts";

const decodeSaid = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, runId: Schema.String }))),
);

const WHO_COULD_DECIDE = `
  json_extract(thread.payload_json, '$.botConfig') IS NOT NULL AS "isBot",
  COALESCE(
    json_extract(thread.payload_json, '$.groupedUnderThreadId'),
    json_extract(thread.payload_json, '$.lineage.parentThreadId')
  ) IS NOT NULL AS "isUnderABot"`;

interface EndedTurn {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly isBot: number;
  readonly isUnderABot: number;
  readonly said: string;
}

const turnsWithOwnersWords = (
  sql: SqlClient.SqlClient,
  runIds: ReadonlyArray<RunId>,
  readNow: ReadonlyArray<string>,
) =>
  sql<EndedTurn>`
    SELECT * FROM (
      SELECT run.run_id AS "runId", run.thread_id AS "threadId",
        ${sql.literal(WHO_COULD_DECIDE)},
        (
          SELECT json_group_array(json_object('id', m.message_id, 'runId', m.run_id))
          FROM orchestration_v2_projection_messages m
          WHERE m.run_id IN ${runsOfTheTurn(sql, sql.literal("run.run_id"))} AND m.role = 'user'
            AND json_extract(m.payload_json, '$.createdBy') = 'user'
            AND NOT ${sql.literal(aTurnCompleted("m"))}
            AND (NOT ${sql.literal(wasNotRead("m"))} OR ${sql.in("m.message_id", readNow)})
        ) AS said
      FROM orchestration_v2_projection_runs run
      JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
      WHERE ${sql.in("run.run_id", runIds)} AND run.status <> 'completed'
        AND thread.deleted_at IS NULL
    ) WHERE said <> '[]'
  `;

const learnTurn = (runId: RunId, threadId: ThreadId, readLate?: MessageId) => ({
  id: `effect:nuko-learn-turn:${readLate ?? runId}`,
  commandId: CommandId.make(`command:nuko-learn-turn:${readLate ?? runId}`),
  threadId,
  request: {
    type: "nuko.learn-turn" as const,
    runId,
    ...(readLate === undefined ? {} : { readLate }),
  },
});

const settleTurns = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  outbox: Pick<EffectOutboxV2Shape, "enqueue">,
  runIds: ReadonlyArray<RunId>,
  readNow: ReadonlyArray<string>,
) {
  for (const { runId, threadId, isBot, isUnderABot, said } of yield* turnsWithOwnersWords(
    sql,
    runIds,
    readNow,
  )) {
    if (isBot !== 1 && isUnderABot !== 1) continue;
    const messages = yield* decodeSaid(said);
    const hadTheTool = couldDecideOffTheRecord(threadId);
    const ofStoppedTurns = messages.filter((message) => message.runId !== runId);
    const seen = yield* messagesTheTurnSaw(
      sql,
      runId,
      hadTheTool ? ofStoppedTurns.map(({ id }) => id) : [],
    );
    const undecided = hadTheTool ? ofStoppedTurns.filter(({ id }) => !seen.has(id)) : messages;
    const undecidedIds = undecided.map(({ id }) => id);
    yield* leaveUndecided(sql, undecidedIds, !hadTheTool);
    undecidedIds.forEach(dropHeld);
    if (undecided.length > 0)
      yield* Effect.logWarning("The Bot could not decide about these messages; they stay out.", {
        threadId,
        runId,
        hadTheTool,
        messages: undecided.length,
      });
    if (undecided.length === messages.length || isBot !== 1) continue;
    const nothingToDo = learners().engines().length === 0 && !messages.some(({ id }) => isHeld(id));
    if (nothingToDo) continue;
    yield* outbox.enqueue([learnTurn(runId, threadId)]);
  }
});

const learnWhatWasReadLate = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  outbox: Pick<EffectOutboxV2Shape, "enqueue">,
  read: ReadonlyArray<{ readonly runId: RunId; readonly messageId: MessageId }>,
) {
  const ended = yield* sql<Omit<EndedTurn, "said">>`
    SELECT run.run_id AS "runId", run.thread_id AS "threadId", ${sql.literal(WHO_COULD_DECIDE)}
    FROM orchestration_v2_projection_runs run
    JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
    WHERE ${sql.in("run.run_id", [...new Set(read.map(({ runId }) => runId))])}
      AND run.status = 'completed' AND thread.deleted_at IS NULL
  `;
  for (const { runId, threadId, isBot, isUnderABot } of ended) {
    if (isBot !== 1 && isUnderABot !== 1) continue;
    const ids = read.flatMap((one) => (one.runId === runId ? [one.messageId] : []));
    if (!couldDecideOffTheRecord(threadId)) yield* leaveUndecided(sql, ids, true);
    else if (isBot === 1) yield* outbox.enqueue(ids.map((id) => learnTurn(runId, threadId, id)));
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
  const read = events.flatMap(({ event }) =>
    event.type === "turn-item.updated" &&
    event.payload.type === "user_message" &&
    event.payload.status === "completed" &&
    event.payload.createdBy === "user" &&
    event.payload.runId !== null &&
    (event.payload.inputIntent === "steer" ||
      event.payload.inputIntent === "promoted_queued_to_steer")
      ? [{ runId: event.payload.runId, messageId: event.payload.messageId }]
      : [],
  );
  if (completed.length === 0 && read.length === 0) return;
  const readNow = read.map(({ messageId }) => messageId);
  const late = read.filter(({ runId }) => !completed.includes(runId));
  const staged = yield* Effect.exit(
    sql.withTransaction(
      Effect.gen(function* () {
        if (completed.length > 0) yield* settleTurns(sql, outbox, completed, readNow);
        if (late.length > 0) yield* learnWhatWasReadLate(sql, outbox, late);
      }),
    ),
  );
  if (Exit.isSuccess(staged)) return;
  const sqliteEndedTheWholeWrite = Cause.hasDies(staged.cause);
  if (sqliteEndedTheWholeWrite) return yield* Effect.failCause(staged.cause);
  yield* Effect.logWarning("Could not record what a turn may teach.", { cause: staged.cause });
});
