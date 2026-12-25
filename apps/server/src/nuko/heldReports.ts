import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

type Holder = NonNullable<OrchestrationV2Run["nukoHolder"]>;
type Holding = Pick<ProviderContinuationRequest, "threadId" | "providerThreadId" | "delivery">;

const decodeSelection = Schema.decodeEffect(Schema.fromJsonString(ModelSelection));

export const nukoHolderOf = Effect.fn("Nuko.holderOf")(function* (
  sql: SqlClient.SqlClient,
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

export const nukoLastReadOrdinal = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  { id }: Pick<OrchestrationV2ProviderThread, "id">,
) => {
  const own = runs.filter((run) => run.providerThreadId === id && run.startedAt !== null);
  return own.some((run) => run.nukoHolder !== undefined)
    ? own.findLast((run) => run.nukoHolder === undefined)?.ordinal
    : undefined;
};
