import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { isValidTaskGrant, type LineageTaskGrant, mergeTaskGrants } from "./lineage.ts";

const WAKE = "bot-wake:";

const memberOf = (key: string): string | undefined => {
  try {
    const [, threadId] = JSON.parse(key) as ReadonlyArray<unknown>;
    return typeof threadId === "string" ? threadId : undefined;
  } catch {
    return undefined;
  }
};

const grantIn = (json: string | null | undefined): LineageTaskGrant | undefined => {
  const grant: unknown = JSON.parse(json ?? "null");
  return isValidTaskGrant(grant) ? grant : undefined;
};

interface WorkerUpdate {
  readonly worker: string | undefined;
  readonly writtenAt: string | null;
}

const updatesBehind = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  message: OrchestrationV2ConversationMessage,
): Effect.fn.Return<ReadonlyArray<WorkerUpdate>, SqlError.SqlError> {
  if (
    message.createdBy !== "agent" ||
    message.scheduledTaskId !== undefined ||
    message.nukoBotGroup !== undefined ||
    message.context?.guest !== undefined
  )
    return [];
  if (message.creationSource === "mcp") {
    if (message.nukoBotTurn !== undefined || message.linkedSender?.nukoBot !== undefined) return [];
    const sender = message.linkedSender?.threadId ?? message.senderThreadId;
    const writtenAt = DateTime.formatIso(message.createdAt);
    return sender === undefined ? [] : [{ worker: sender, writtenAt }];
  }
  if (message.creationSource !== "server") return [];
  if (message.delegatedCompletion !== undefined) {
    const { taskIds } = message.delegatedCompletion;
    if (taskIds.length === 0) return [];
    const tasks = yield* sql<{
      readonly child_thread_id: string | null;
      readonly completed_at: string | null;
    }>`
      SELECT child_thread_id, json_extract(payload_json, '$.completedAt') AS completed_at
      FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${botThreadId} AND ${sql.in("subagent_id", taskIds)}
    `;
    const children = tasks.flatMap(({ child_thread_id: worker, completed_at: writtenAt }) =>
      worker === null ? [] : [{ worker, writtenAt }],
    );
    return children.length === taskIds.length ? children : [];
  }
  if (!message.id.startsWith(WAKE)) return [];
  const wakes = yield* sql<{ readonly subject: string | null; readonly queued_at: number }>`
    SELECT COALESCE(subject_key, worker_key) AS subject, queued_at FROM nuko_bot_wakes
    WHERE bot_thread_id = ${botThreadId} AND batch_id = ${message.id.slice(WAKE.length)}
  `;
  return wakes.map(({ subject, queued_at }) => ({
    worker: subject === null ? undefined : memberOf(subject),
    writtenAt: DateTime.formatIso(DateTime.makeUnsafe(queued_at)),
  }));
});

const workersBehind = (...input: Parameters<typeof updatesBehind>) =>
  updatesBehind(...input).pipe(Effect.map((updates) => updates.map(({ worker }) => worker)));

export const workersBehindMessages = Effect.fn("NukoConstitution.workersBehindMessages")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) {
  const agents = messages.filter((message) => !nukoIsOwnerMessage(message));
  return (yield* Effect.forEach(agents, (message) =>
    workersBehind(sql, botThreadId, message),
  )).flatMap((workers) => (workers.every((worker) => worker !== undefined) ? workers : []));
});

const jobOf = (grant: LineageTaskGrant) => `${grant.originBotThreadId}\0${grant.originRunId}`;

const orderOfJobs = (grants: ReadonlyArray<LineageTaskGrant>): LineageTaskGrant | undefined => {
  const held = grants.filter(({ mergeWithheld }) => mergeWithheld);
  if (held.length > 0)
    return held.reduce<LineageTaskGrant | undefined>(
      (hold, grant) => mergeTaskGrants(hold, grant),
      undefined,
    );
  const newest = grants.toSorted((left, right) => right.grantedAtMs - left.grantedAtMs)[0];
  return newest === undefined || new Set(grants.map(jobOf)).size === 1
    ? newest
    : { ...newest, allowedBaseBranches: [] };
};

const asWeakAsTheWeakest = (
  order: LineageTaskGrant | undefined,
  grants: ReadonlyArray<LineageTaskGrant>,
): LineageTaskGrant | undefined => {
  const isAnyByWords = grants.some(({ wordsSinceMs }) => wordsSinceMs !== undefined);
  return order === undefined || !isAnyByWords
    ? order
    : {
        ...order,
        wordsSinceMs: Math.min(
          ...grants.map(({ wordsSinceMs, grantedAtMs }) => wordsSinceMs ?? grantedAtMs),
        ),
      };
};

export const orderBehindMessages = Effect.fn("NukoConstitution.orderBehindMessages")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) {
  const grants: Array<LineageTaskGrant> = [];
  for (const message of messages) {
    if (nukoIsOwnerMessage(message)) continue;
    const updates = yield* updatesBehind(sql, botThreadId, message);
    if (updates.length === 0) return undefined;
    for (const { worker, writtenAt } of updates) {
      if (worker === undefined) return undefined;
      const rows = yield* sql<{
        readonly merge_grant_json: string | null;
        readonly job_grant_json: string | null;
        readonly is_later_job: number;
        readonly is_from_this_job: number | null;
      }>`
        SELECT merge_grant_json, job_grant_json, job_by_owner IS NOT NULL AS is_later_job,
          job_since <= ${writtenAt} AS is_from_this_job
        FROM nuko_open_work
        WHERE bot_thread_id = ${botThreadId} AND thread_id = ${worker}
          AND COALESCE(job_by_owner, by_owner) = 1
          AND (job_by_owner IS NULL OR origin_since <= ${writtenAt})
      `;
      const latest = grantIn(rows[0]?.merge_grant_json);
      const isLaterJob = rows[0]?.is_later_job === 1 && latest?.mergeWithheld === false;
      const grant = isLaterJob ? grantIn(rows[0]?.job_grant_json) : latest;
      if (rows.length !== 1 || grant === undefined) return undefined;
      const isFromEarlierJob = isLaterJob && rows[0]?.is_from_this_job !== 1;
      grants.push(isFromEarlierJob ? { ...grant, allowedBaseBranches: [] } : grant);
    }
  }
  return asWeakAsTheWeakest(orderOfJobs(grants), grants);
});

export const ownerOrderedWorkBehind = Effect.fn("NukoConstitution.ownerOrderedWorkBehind")(
  function* (
    sql: SqlClient.SqlClient,
    botThreadId: ThreadId,
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
    card: { readonly worker: string | null; readonly askedAt: string },
  ) {
    const workers =
      card.worker === null
        ? (yield* Effect.forEach(messages, (message) => workersBehind(sql, botThreadId, message)))
            .flat()
            .filter((worker) => worker !== undefined)
        : [card.worker];
    if (workers.length === 0) return false;
    const ordered = yield* sql`
      SELECT 1 FROM nuko_open_work
      WHERE bot_thread_id = ${botThreadId} AND ${sql.in("thread_id", workers)}
        AND COALESCE(job_by_owner, by_owner) = 1 AND origin_since <= ${card.askedAt}
      LIMIT 1
    `;
    return ordered.length > 0;
  },
);
