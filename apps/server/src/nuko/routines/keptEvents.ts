import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { neverStarted } from "../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { NUKO_WITHHELD_NAME } from "../../scheduledTasks/webhookTemplate.ts";
import { nukoClip } from "../botChat/clip.ts";
import { maskSecretsIn } from "../memory/secrets.ts";
import { contentHash, webhookDataIn } from "./checklist.ts";
import { ACCEPTED } from "./acceptedEvents.ts";
import type { RoutineOwnerRow } from "./routineStore.ts";
import {
  activeOccurrences,
  insertOccurrence,
  lastStartedAt,
  type Occurrence,
} from "./routineStore.ts";
import { webhookEveryMs } from "./routineTriggers.ts";
import * as ReadOutcome from "../readOutcome.ts";
import type { makeRestartContinuationEnd } from "../restartContinuation.ts";

interface KeptEvent {
  readonly occurrence_id: string;
  readonly text: string;
  readonly received_at: string;
}

export const isRunForWaitingEvents = (commandId: string) =>
  commandId.includes(":webhook:delivery:nuko-kept:");

const LAUNCH_DIED_WITH_ITS_SERVER_MS = 10 * 60_000;
const FAILED_LAUNCH_RETRY_MS = 15 * 60_000;
const EVENTS_NAMED_IN_A_WAKE = 3;
const EVENT_NAME_MAX_CHARS = 300;
const EVENT_QUERY_MAX_CHARS = 100;
const usesCredential = (template: string) =>
  [...template.matchAll(/\{\{([^{}]*)\}\}/gu)].some(([, expression = ""]) =>
    expression.split(".").some((name) => NUKO_WITHHELD_NAME.test(name.trim())),
  );
const EVENTS_KEPT_PER_ROUTINE = 200;
const EVENTS_TEXT_MAX_CHARS = PROVIDER_SEND_TURN_MAX_INPUT_CHARS / 2;

const neverReachedAWorker = (sql: SqlClient.SqlClient) => sql`(
  run_id IS NULL OR run_id IN (
    SELECT occurrence_id FROM nuko_routine_runs WHERE state = 'abandoned'
      AND thread_id NOT IN (SELECT thread_id FROM orchestration_v2_projection_threads)
  )
)`;

const waitingEvents = (sql: SqlClient.SqlClient, taskId: ScheduledTaskId) =>
  sql<KeptEvent>`
  SELECT * FROM nuko_routine_kept_events WHERE task_id = ${taskId} AND ${neverReachedAWorker(sql)}
  ORDER BY received_at, rowid
`.pipe(NodeSqliteClient.readOnly);

export const keepEvent = Effect.fn("RoutineKeptEvents.keep")(function* (
  sql: SqlClient.SqlClient,
  event: {
    readonly occurrenceId: string;
    readonly taskId: ScheduledTaskId;
    readonly text: string;
    readonly receivedAt: string;
  },
) {
  yield* sql.withTransaction(
    sql`
      INSERT INTO nuko_routine_kept_events (occurrence_id, task_id, text, received_at)
      VALUES (${event.occurrenceId}, ${event.taskId}, ${event.text}, ${event.receivedAt})
      ON CONFLICT (occurrence_id) DO UPDATE SET run_id = NULL WHERE run_id = ${ACCEPTED}
    `.pipe(
      Effect.andThen(
        insertOccurrence(sql, {
          occurrenceId: event.occurrenceId,
          taskId: event.taskId,
          threadId: null,
          messageId: null,
          state: "skipped",
          startedAt: event.receivedAt,
          skipReason: "Its event waits for the next run.",
        }),
      ),
    ),
  );
  const dropped = yield* sql`
    DELETE FROM nuko_routine_kept_events WHERE occurrence_id IN (
      SELECT occurrence_id FROM nuko_routine_kept_events
      WHERE task_id = ${event.taskId} AND ${neverReachedAWorker(sql)}
      ORDER BY received_at DESC, rowid DESC LIMIT -1 OFFSET ${EVENTS_KEPT_PER_ROUTINE}
    ) RETURNING occurrence_id
  `;
  if (dropped.length > 0)
    yield* Effect.logWarning("A routine's oldest waiting events were dropped.", {
      taskId: event.taskId,
      dropped: dropped.length,
    });
});

export const decideOccurrence = <A, E>(
  sql: SqlClient.SqlClient,
  occurrenceId: string,
  decided: Effect.Effect<A, E>,
) =>
  sql.withTransaction(
    sql`DELETE FROM nuko_routine_runs WHERE occurrence_id = ${occurrenceId} AND state = 'skipped'`.pipe(
      Effect.andThen(decided),
    ),
  );

export const takeWaitingEvents = Effect.fn("RoutineKeptEvents.take")(function* (
  sql: SqlClient.SqlClient,
  taskId: ScheduledTaskId,
  runId: string,
) {
  let chars = 0;
  const taken = (yield* waitingEvents(sql, taskId)).filter((event, index) => {
    chars += event.text.length;
    return index === 0 || chars <= EVENTS_TEXT_MAX_CHARS;
  });
  if (taken.length === 0) return;
  yield* sql`
    UPDATE nuko_routine_kept_events SET run_id = ${runId}
    WHERE ${sql.in(
      "occurrence_id",
      taken.map((event) => event.occurrence_id),
    )}
  `;
});

const decodeHeaders = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const headersNamedIn = (template: string, headersJson: string | null) => {
  const names = [...template.matchAll(/\{\{\s*headers\.([^{}]*)\}\}/gu)].map(([, name = ""]) =>
    name.trim().toLowerCase(),
  );
  const headers = Option.getOrElse(
    decodeHeaders(headersJson),
    (): Readonly<Record<string, string>> => ({}),
  );
  return [...new Set(names)].sort().map((name) => `${name}: ${headers[name] ?? ""}`);
};

export const recordRunEvents = Effect.fn("RoutineKeptEvents.recordRun")(function* (
  sql: SqlClient.SqlClient,
  run: { readonly id: string; readonly taskId: ScheduledTaskId; readonly startedAt: string },
) {
  const events = yield* sql<{
    readonly occurrence_id: string;
    readonly received_at: string;
    readonly query: string | null;
    readonly body: string | null;
    readonly body_bytes: number | null;
    readonly body_truncated: number | null;
    readonly headers_json: string | null;
    readonly prompt: string | null;
    readonly template: string | null;
  }>`
    WITH kept AS (
      SELECT occurrence_id, received_at, text FROM nuko_routine_kept_events
      WHERE run_id = ${run.id}
    ), event AS (
      SELECT * FROM kept
      UNION ALL SELECT ${run.id}, ${run.startedAt}, NULL WHERE NOT EXISTS (SELECT 1 FROM kept)
    )
    SELECT event.occurrence_id, event.received_at, log.query, log.body, log.body_bytes,
      log.body_truncated, log.headers_json, COALESCE(event.text, log.rendered_prompt) AS prompt,
      (SELECT prompt FROM scheduled_tasks WHERE task_id = ${run.taskId}) AS template
    FROM event LEFT JOIN scheduled_task_webhook_deliveries log
      ON log.task_id = ${run.taskId}
        AND event.occurrence_id = 'scheduled-task:' || log.task_id || ':webhook:' || log.delivery_id
    ORDER BY event.received_at, event.occurrence_id
  `;
  const content = events.map((event) =>
    event.body === null || event.body_truncated === 1
      ? event.occurrence_id
      : [
          `${event.query}\n${event.body_bytes}\n${event.body}`,
          ...headersNamedIn(event.template ?? "", event.headers_json),
        ].join("\n"),
  );
  const named = events.slice(0, EVENTS_NAMED_IN_A_WAKE).map((event) => {
    const chosen = webhookDataIn(usesCredential(event.template ?? "") ? "" : (event.prompt ?? ""))
      .replaceAll('\\"', '"')
      .replace(/"([\w.-]+)"\s*:/gu, "$1:");
    const query = nukoClip(maskSecretsIn(event.query ?? "").text, EVENT_QUERY_MAX_CHARS);
    const data = [query && `?${query}`, maskSecretsIn(chosen).text]
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/gu, " ")
      .replace(/[\p{Sc}@]|(?<=^|\s)\/(?=\S)|t3-context(?=:)/giu, "$&\u2060");
    return `> Received ${event.received_at}: ${nukoClip(data, EVENT_NAME_MAX_CHARS)}`;
  });
  const more = events.length - named.length;
  yield* sql`
    UPDATE nuko_routine_runs
    SET event_sig = ${contentHash(content.join("\n"))},
        event_text = ${[...named, ...(more > 0 ? [`> And ${more} more.`] : [])].join("\n")}
    WHERE occurrence_id = ${run.id}
  `;
});

export const takenEventsText = Effect.fn("RoutineKeptEvents.text")(function* (
  sql: SqlClient.SqlClient,
  runId: string,
) {
  const events = yield* sql<KeptEvent>`
    SELECT * FROM nuko_routine_kept_events WHERE run_id = ${runId} ORDER BY received_at, rowid
  `.pipe(NodeSqliteClient.readOnly);
  if (events.length <= 1) return events[0]?.text ?? null;
  return [
    `[${events.length} events, from Nuko]`,
    "These events arrived while this routine could not run, so this one run handles all of them, oldest first. Each one below is the routine's prompt, filled in with that event.",
    ...events.map(
      (event, index) =>
        `Event ${index + 1} of ${events.length}, received ${event.received_at}:\n${event.text}`,
    ),
  ].join("\n\n");
});

export const forgetHandledEvents = (sql: SqlClient.SqlClient) => sql`
  DELETE FROM nuko_routine_kept_events
  WHERE task_id NOT IN (SELECT task_id FROM scheduled_tasks WHERE json_extract(schedule_json, '$.type') = 'webhook')
    OR (run_id != ${ACCEPTED} AND NOT ${neverReachedAWorker(sql)}
      AND run_id NOT IN (SELECT occurrence_id FROM nuko_routine_runs WHERE state = 'launching'))
`;

export const routinesWithWaitingEvents = (sql: SqlClient.SqlClient) =>
  sql<{ task_id: ScheduledTaskId }>`
    SELECT DISTINCT task_id FROM nuko_routine_kept_events WHERE ${neverReachedAWorker(sql)}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.map((row) => row.task_id)),
  );

export const stillRunning = Effect.fn("RoutineKeptEvents.stillRunning")(function* (
  threads: Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "getThreadRecords" | "getThreadShell"
  >,
  goesOn: {
    readonly continuationEnd: Effect.Success<typeof makeRestartContinuationEnd>;
    readonly reportTurns: {
      readonly settled?: (threadId: ThreadId) => Effect.Effect<void> | undefined;
    };
  },
  occurrence: Occurrence,
  nowMs: number,
) {
  const { threadId } = occurrence;
  const launching = occurrence.state === "launching";
  const justStarted = nowMs - Date.parse(occurrence.startedAt) < LAUNCH_DIED_WITH_ITS_SERVER_MS;
  if (threadId === null || (launching && justStarted)) return justStarted;
  const reportIsComing = () => goesOn.reportTurns.settled?.(threadId) !== undefined;
  const reportWasComing = reportIsComing();
  const records = yield* threads
    .getThreadRecords(threadId, ["runs"])
    .pipe(Effect.orElseSucceed(() => null));
  const worker = yield* ReadOutcome.fromNullable(threads.getThreadShell(threadId));
  if (worker._tag === "unreadable") return true;
  if (worker._tag === "absent" || worker.value.deletedAt !== null) return false;
  if (records === null) return true;
  const { runs } = records;
  const run = runs.find((candidate) => candidate.userMessageId === occurrence.messageId);
  if (run === undefined) return !launching;
  if (!ThreadManagementService.isTerminalRunStatus(run.status)) return true;
  if (worker.value.archivedAt !== null) return false;
  if (
    reportWasComing ||
    reportIsComing() ||
    worker.value.activeRunId != null ||
    (worker.value.pendingBackgroundTasks ?? []).some(({ awaited }) => awaited === true) ||
    runs.some(({ status }) => !ThreadManagementService.isTerminalRunStatus(status))
  )
    return true;
  const { id, status } = runs.reduce(
    (latest, next) => (!neverStarted(next) && runRanAfter(next, latest) ? next : latest),
    run,
  );
  const outcome =
    status === "completed" || status === "interrupted" || status === "cancelled"
      ? status
      : "failed";
  return (yield* goesOn.continuationEnd(threadId, id, outcome)).state === "waiting";
});

export const waitingEventsMayRun = Effect.fn("RoutineKeptEvents.mayRun")(function* (
  sql: SqlClient.SqlClient,
  threads: Parameters<typeof stillRunning>[0],
  goesOn: Parameters<typeof stillRunning>[1],
  owner: RoutineOwnerRow,
) {
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  if ((yield* waitingEvents(sql, owner.taskId)).length === 0) return false;
  for (const occurrence of yield* activeOccurrences(sql, owner.taskId))
    if (yield* stillRunning(threads, goesOn, occurrence, nowMs)) return false;
  const last = yield* lastStartedAt(sql, owner.taskId);
  if (last !== null && nowMs - Date.parse(last) < webhookEveryMs(owner.approvedTrigger))
    return false;
  const since = DateTime.formatIso(DateTime.makeUnsafe(nowMs - FAILED_LAUNCH_RETRY_MS));
  const failed = yield* sql`
    SELECT 1 FROM nuko_routine_runs WHERE task_id = ${owner.taskId} AND state = 'abandoned'
      AND failure_sig IS NOT NULL AND started_at > ${since}
  `.pipe(NodeSqliteClient.readOnly);
  return failed.length === 0;
});
