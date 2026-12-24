import {
  NUKO_OWNER_RELAY_PREFIX,
  nukoPrivateUntilJoined,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { loadActiveControlRulesReadOnly } from "./memory/controlRules.ts";
import { nukoAskedPrivately } from "./privateTurn.ts";

const MAX_CONTINUATION_HOPS = 20;
const encodeRunIds = (runIds: ReadonlyArray<RunId>): string => JSON.stringify(runIds);

/**
 * `readNukoChatRunIds` for runs saved before a run carried `nukoVisibility`: it follows the links of
 * restarts, resumes, ended background work and delegated tasks back to a message of the owner's.
 */
const readChatRunIdsFromBefore = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  wantedRunIds: ReadonlyArray<RunId>,
) {
  if (wantedRunIds.length === 0) return [] as ReadonlyArray<RunId>;
  const encodedRunIds = encodeRunIds(wantedRunIds);
  const delegatedParent = sql`(
    SELECT json_extract(wake.payload_json, '$.delegatedCompletion.parentRunId')
    FROM orchestration_v2_projection_messages AS wake
    WHERE wake.thread_id = ${threadId}
      AND wake.message_id = json_extract(r.payload_json, '$.userMessageId')
  )`;
  const rows = yield* sql<{ readonly run_id: RunId }>`
    WITH RECURSIVE continuation_ancestors(target_run_id, ancestor_run_id, depth) AS (
      SELECT value, value, 0
      FROM json_each(${encodedRunIds})
      UNION ALL
      SELECT
        ca.target_run_id,
        COALESCE(
          CASE
            WHEN json_extract(r.payload_json, '$.restartContinuationOfRunId') IS NOT NULL
              AND COALESCE(json_extract(r.payload_json, '$.restartBackgroundWorkOnly'), 0) != 1
              AND NOT EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_messages AS starter
                WHERE starter.thread_id = ${threadId}
                  AND starter.message_id = json_extract(r.payload_json, '$.userMessageId')
                  AND starter.message_id LIKE 'message:restart-continuation:%'
                  AND COALESCE(json_extract(starter.payload_json, '$.text'), '') NOT LIKE 'Continue where you left off.%'
                  AND COALESCE(json_extract(starter.payload_json, '$.text'), '') NOT LIKE '%' || char(10, 10) || 'Continue where you left off.%'
                  AND (
                    json_extract(starter.payload_json, '$.notification.summary') IN (
                      'T3 Code restarted and stopped background work',
                      'The agent runtime exited and stopped background work'
                    )
                    OR COALESCE(json_extract(starter.payload_json, '$.text'), '') LIKE 'Note: the T3 server restarted, and this background work was cancelled before it finished.%'
                    OR COALESCE(json_extract(starter.payload_json, '$.text'), '') LIKE 'Note: the agent runtime process exited, and this background work was cancelled before it finished.%'
                  )
              )
            THEN json_extract(r.payload_json, '$.restartContinuationOfRunId')
            ELSE NULL
          END,
          json_extract(r.payload_json, '$.usageLimitContinuationOfRunId'),
          json_extract(r.payload_json, '$.manualContinuationOfRunId'),
          CASE
            WHEN json_extract(r.payload_json, '$.backgroundContinuationOfRunId') IS NOT NULL
              AND EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_messages AS wake
                WHERE wake.thread_id = ${threadId}
                  AND wake.message_id = json_extract(r.payload_json, '$.userMessageId')
                  AND COALESCE(json_extract(wake.payload_json, '$.notification.outcome'), 'updated') != 'updated'
              )
            THEN json_extract(r.payload_json, '$.backgroundContinuationOfRunId')
            ELSE NULL
          END,
          ${delegatedParent}
        ),
        ca.depth + 1
      FROM continuation_ancestors AS ca
      JOIN orchestration_v2_projection_runs AS r
        ON r.thread_id = ${threadId} AND r.run_id = ca.ancestor_run_id
      WHERE ca.depth < ${MAX_CONTINUATION_HOPS}
        AND COALESCE(
          CASE
            WHEN json_extract(r.payload_json, '$.restartContinuationOfRunId') IS NOT NULL
              AND COALESCE(json_extract(r.payload_json, '$.restartBackgroundWorkOnly'), 0) != 1
              AND NOT EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_messages AS starter
                WHERE starter.thread_id = ${threadId}
                  AND starter.message_id = json_extract(r.payload_json, '$.userMessageId')
                  AND starter.message_id LIKE 'message:restart-continuation:%'
                  AND COALESCE(json_extract(starter.payload_json, '$.text'), '') NOT LIKE 'Continue where you left off.%'
                  AND COALESCE(json_extract(starter.payload_json, '$.text'), '') NOT LIKE '%' || char(10, 10) || 'Continue where you left off.%'
                  AND (
                    json_extract(starter.payload_json, '$.notification.summary') IN (
                      'T3 Code restarted and stopped background work',
                      'The agent runtime exited and stopped background work'
                    )
                    OR COALESCE(json_extract(starter.payload_json, '$.text'), '') LIKE 'Note: the T3 server restarted, and this background work was cancelled before it finished.%'
                    OR COALESCE(json_extract(starter.payload_json, '$.text'), '') LIKE 'Note: the agent runtime process exited, and this background work was cancelled before it finished.%'
                  )
              )
            THEN json_extract(r.payload_json, '$.restartContinuationOfRunId')
            ELSE NULL
          END,
          json_extract(r.payload_json, '$.usageLimitContinuationOfRunId'),
          json_extract(r.payload_json, '$.manualContinuationOfRunId'),
          CASE
            WHEN json_extract(r.payload_json, '$.backgroundContinuationOfRunId') IS NOT NULL
              AND EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_messages AS wake
                WHERE wake.thread_id = ${threadId}
                  AND wake.message_id = json_extract(r.payload_json, '$.userMessageId')
                  AND COALESCE(json_extract(wake.payload_json, '$.notification.outcome'), 'updated') != 'updated'
              )
            THEN json_extract(r.payload_json, '$.backgroundContinuationOfRunId')
            ELSE NULL
          END,
          ${delegatedParent}
        ) IS NOT NULL
    )
    SELECT DISTINCT ca.target_run_id AS run_id
    FROM continuation_ancestors AS ca
    JOIN orchestration_v2_projection_messages AS message
      ON message.thread_id = ${threadId} AND message.run_id = ca.ancestor_run_id
    WHERE message.role = 'user'
      AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
      AND json_extract(message.payload_json, '$.idleCompaction') IS NULL
      AND message.message_id NOT LIKE 'pre-compact-flush:%'
      AND message.message_id NOT LIKE 'idle-compact:%'
      AND (
        (
          json_extract(message.payload_json, '$.createdBy') = 'user'
          AND json_extract(message.payload_json, '$.senderThreadId') IS NULL
          AND (
            json_extract(message.payload_json, '$.linkedSender') IS NULL
            OR message.message_id LIKE 'thread:import:%:continue'
          )
        ) OR (
          message.message_id GLOB ${NUKO_OWNER_RELAY_PREFIX + "*"}
          AND json_extract(message.payload_json, '$.createdBy') = 'agent'
          AND json_extract(message.payload_json, '$.creationSource') = 'server'
        )
      )
    UNION
    SELECT DISTINCT ca.target_run_id AS run_id
    FROM continuation_ancestors AS ca
    JOIN orchestration_v2_projection_turn_items AS ti
      ON ti.thread_id = ${threadId} AND ti.run_id = ca.ancestor_run_id
    WHERE ti.type = 'user_input_request'
      AND json_extract(ti.payload_json, '$.questionAnswer') IS NOT NULL
      AND COALESCE(json_extract(ti.payload_json, '$.responseMode'), '') != 'message'
  `;
  return rows.map((row) => row.run_id);
});

export const readNukoChatRunIds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  wantedRunIds: ReadonlyArray<RunId>,
) {
  if (wantedRunIds.length === 0) return [] as ReadonlyArray<RunId>;
  const rows = yield* sql<{ readonly runId: RunId; readonly visibility: string | null }>`
    SELECT run_id AS "runId", json_extract(payload_json, '$.nukoVisibility') AS visibility
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${encodeRunIds(wantedRunIds)}))
  `;
  const decided = new Map(
    rows.flatMap(({ runId, visibility }) => (visibility === null ? [] : [[runId, visibility]])),
  );
  const before = new Set(
    yield* readChatRunIdsFromBefore(
      sql,
      threadId,
      wantedRunIds.filter((runId) => !decided.has(runId)),
    ),
  );
  return wantedRunIds.filter((runId) =>
    decided.has(runId) ? decided.get(runId) !== "private" : before.has(runId),
  );
});

export const readNukoFinalAnswerOnlyRunIds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  chatRunIds: ReadonlyArray<RunId>,
) {
  if (chatRunIds.length === 0) return [] as ReadonlyArray<RunId>;
  const rows = yield* sql<{ readonly runId: RunId; readonly wasPrivate: number }>`
    SELECT run_id AS "runId",
      json_extract(payload_json, '$.nukoVisibility') IS NOT 'owner_final_only'
        AND json_extract(payload_json, '$.nukoOwnerJoinedItemId') IS NOT NULL AS "wasPrivate"
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${encodeRunIds(chatRunIds)}))
      AND (
        json_extract(payload_json, '$.nukoVisibility') = 'owner_final_only'
        OR json_extract(payload_json, '$.nukoOwnerJoinedItemId') IS NOT NULL
        OR (
          json_extract(payload_json, '$.nukoVisibility') IS NULL
          AND json_extract(payload_json, '$.nukoMixedOriginWake') = 1
        )
      )
  `;
  return rows.flatMap(({ runId, wasPrivate }) =>
    wasPrivate === 1 ? [runId, nukoPrivateUntilJoined(runId)] : [runId],
  );
});

export const nukoChatOwnedSources = Effect.fnUntraced(function* <
  S extends { readonly runId: RunId },
>(
  sql: SqlClient.SqlClient,
  thread: {
    readonly id: ThreadId;
    readonly botConfig?: { readonly enabled: boolean } | null | undefined;
  },
  sources: ReadonlyArray<S>,
) {
  const runIds = [...new Set(sources.map((source) => source.runId))];
  if (runIds.length < 2 || thread.botConfig?.enabled !== true) {
    return { sources, mixedOriginWake: false };
  }
  const shown = yield* readNukoChatRunIds(sql, thread.id, runIds).pipe(
    Effect.orElseSucceed((): ReadonlyArray<RunId> => []),
  );
  const nowMs = yield* Clock.currentTimeMillis;
  const rules = yield* loadActiveControlRulesReadOnly(sql, thread.id, { nowMs });
  const askedPrivately = yield* Effect.filter(shown, (runId) =>
    nukoAskedPrivately(sql, thread.id, runId, rules, nowMs),
  ).pipe(Effect.orElseSucceed((): ReadonlyArray<RunId> => []));
  const others = yield* sql<{ readonly runId: RunId }>`
    SELECT run_id AS "runId" FROM orchestration_v2_projection_runs
    WHERE thread_id = ${thread.id} AND ${sql.in("run_id", runIds)}
      AND (status = 'running' OR json_extract(payload_json, '$.nukoOwnerWaits') = 1)
    ORDER BY status = 'running'
  `.pipe(Effect.orElseSucceed(() => []));
  const named = askedPrivately[0] ?? shown[0] ?? others[0]?.runId;
  return named === undefined
    ? { sources, mixedOriginWake: false }
    : { sources: sources.filter((source) => source.runId === named), mixedOriginWake: true };
});
