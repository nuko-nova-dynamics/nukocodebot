import {
  ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlClient } from "effect/sql/SqlClient";

type Holder = NonNullable<OrchestrationV2Run["nukoHolder"]>;
type Holding = Pick<ProviderContinuationRequest, "threadId" | "providerThreadId" | "delivery">;
type Ended = { readonly at: string; readonly ordinal: number };

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeSelection = Schema.decodeEffect(Schema.fromJsonString(ModelSelection));

export const nukoHolderOf = Effect.fn("Nuko.holderOf")(function* (
  sql: SqlClient,
  { threadId, providerThreadId, delivery }: Holding,
) {
  if (delivery === "message_text") return {};
  const [last] = yield* sql<{ readonly selection: string }>`
    SELECT json_extract(payload_json, '$.modelSelection') AS selection
    FROM orchestration_v2_projection_runs
      INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
    WHERE thread_id = ${threadId} AND provider_thread_id = ${providerThreadId}
      AND json_extract(payload_json, '$.startedAt') IS NOT NULL
    ORDER BY ordinal DESC LIMIT 1
  `;
  if (last === undefined) return {};
  return {
    nukoHolder: { providerThreadId, modelSelection: yield* decodeSelection(last.selection) },
  };
});

export const nukoHeldElsewhere = (
  thread: Pick<OrchestrationV2AppThread, "modelSelection">,
  holder: Holder | undefined,
) => (holder?.modelSelection.instanceId === thread.modelSelection.instanceId ? undefined : holder);

const isOwners = (message: OrchestrationV2ConversationMessage | undefined) =>
  message?.createdBy === "user" && message.scheduledTaskId === undefined;

export const nukoNextRun = (
  ready: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) => {
  const next = ready[0];
  if (next?.nukoHolder === undefined) return next;
  return ready.find((run) => isOwners(messages.find(({ id }) => id === run.userMessageId))) ?? next;
};

export const nukoOtherAgentNote = Effect.fn("Nuko.otherAgentNote")(function* (
  sql: SqlClient,
  run: OrchestrationV2Run,
  commandMessageIds: ReadonlySet<string>,
) {
  if (run.nukoHolder !== undefined || commandMessageIds.has(run.userMessageId)) return "";
  const ended = sql`
    orchestration_v2_projection_runs
      INDEXED BY orchestration_v2_projection_runs_last_executed_idx
    WHERE thread_id = ${run.threadId} AND (completed_at IS NULL) = 0 AND status <> 'queued'
      AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
  `;
  const newest = sql`ORDER BY completed_at DESC, ordinal DESC, run_id DESC LIMIT 1`;
  const [read] = yield* sql<Ended>`
    SELECT completed_at AS at, ordinal FROM ${ended}
      AND provider_thread_id = ${run.providerThreadId} AND status = 'completed'
      AND json_extract(payload_json, '$.nukoHolder') IS NULL
      AND json_extract(payload_json, '$.manualContinuationOfRunId') IS NULL
      AND json_extract(payload_json, '$.userMessageId') NOT IN (
        SELECT value FROM json_each(${encodeIds([...commandMessageIds])})
      )
    ${newest}
  `;
  const { at, ordinal } = read ?? { at: "", ordinal: -1 };
  const [report] = yield* sql<Ended>`
    SELECT completed_at AS at, ordinal FROM ${ended}
      AND completed_at >= ${at} AND (completed_at, ordinal) > (${at}, ${ordinal})
      AND provider_thread_id = ${run.providerThreadId}
      AND json_extract(payload_json, '$.nukoHolder') IS NOT NULL
      AND json_extract(payload_json, '$.startedAt') IS NOT NULL
    ${newest}
  `;
  if (report === undefined) return "";
  const missed = yield* sql`
    SELECT 1 FROM ${ended}
      AND completed_at >= ${at} AND (completed_at, ordinal) > (${at}, ${ordinal})
      AND (completed_at, ordinal) < (${report.at}, ${report.ordinal})
      AND provider_instance_id <> ${run.providerInstanceId}
      AND json_extract(payload_json, '$.startedAt') IS NOT NULL
    LIMIT 1
  `;
  return missed.length === 0
    ? ""
    : "Note: another agent worked in this thread since your last message. Read the thread with t3_thread_read before you continue.";
});
