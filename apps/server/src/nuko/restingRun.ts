import {
  EventId,
  idleCompactionOf,
  nukoIsBot,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

type Projections = ProjectionStore.ProjectionStoreV2["Service"];
type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

const isAutomatic = (
  message: Pick<OrchestrationV2ConversationMessage, "notification" | "delegatedCompletion">,
) => message.notification !== undefined || message.delegatedCompletion !== undefined;

export const nukoRestingSince = Effect.fn("Nuko.restingSince")(
  function* (
    projections: Pick<Projections, "getThreadShell" | "getThreadRecords">,
    thread: OrchestrationV2AppThread,
    command: Dispatch,
  ) {
    const kind = command.notification?.source.kind;
    if (
      (kind !== "command" && kind !== "background_task" && kind !== "monitor") ||
      command.delegatedCompletion !== undefined ||
      command.createdBy !== "agent" ||
      nukoIsBot(thread, true)
    )
      return undefined;
    const shell = yield* projections.getThreadShell(thread.id);
    if (shell === null || shell.activeRunId !== null) return undefined;
    const since = shell.latestRunRestingSince ?? shell.latestRunCompletedAt ?? undefined;
    if (thread.settledOverride === "settled") return thread.settledAt ?? since;
    const mayEndAwaitedWork =
      command.creationSource === "provider" && command.nukoUnawaitedWork !== true;
    if (
      mayEndAwaitedWork ||
      shell.status !== "completed" ||
      shell.pendingRuntimeRequest !== null ||
      backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
    )
      return undefined;
    const { messages } = yield* projections.getThreadRecords(thread.id, ["messages"], {
      messageRoles: ["user"],
    });
    const lastAsked = messages
      .filter((message) => !isAutomatic(message) && idleCompactionOf(message) === undefined)
      .reduce<OrchestrationV2ConversationMessage | undefined>(
        (latest, message) =>
          latest === undefined || DateTime.isGreaterThan(message.createdAt, latest.createdAt)
            ? message
            : latest,
        undefined,
      );
    const anAgentAsked = lastAsked?.createdBy === "agent" && lastAsked.creationSource === "mcp";
    return anAgentAsked ? since : undefined;
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not tell whether a thread was at rest.", { cause }).pipe(
      Effect.as(undefined),
    ),
  ),
);

export const nukoShellRestingSince = (
  run: Pick<OrchestrationV2Run, "id" | "userMessageId" | "nukoRestingSince">,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) =>
  run.nukoRestingSince === undefined ||
  messages.some(
    (message) =>
      message.runId === run.id &&
      message.role === "user" &&
      message.id !== run.userMessageId &&
      message.notification === undefined,
  )
    ? null
    : run.nukoRestingSince;

export const nukoRestingSinceColumn = (sql: SqlClient, alias: string) => {
  const run = sql.literal(alias);
  return sql`CASE WHEN json_extract(${run}.payload_json, '$.nukoRestingSince') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_messages joined
      WHERE joined.run_id = ${run}.run_id AND joined.role = 'user'
        AND joined.message_id <> json_extract(${run}.payload_json, '$.userMessageId')
        AND json_extract(joined.payload_json, '$.notification') IS NULL
    ) THEN json_extract(${run}.payload_json, '$.nukoRestingSince') END`;
};

export const nukoUnsettled = (
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
): OrchestrationV2AppThread => ({
  ...thread,
  settledOverride: null,
  settledAt: null,
  unsettledAt: now,
  updatedAt: now,
});

const runThatNeedsSomeone = (event: OrchestrationV2DomainEvent): RunId | null => {
  switch (event.type) {
    case "run.updated":
      return event.payload.status === "failed" ? event.payload.id : null;
    case "runtime-request.updated":
      return event.payload.status === "pending" && event.payload.kind !== "auth_refresh"
        ? (event.runId ?? null)
        : null;
    case "turn-item.updated":
      return event.payload.status === "waiting" &&
        (event.payload.type === "secret_request" || event.payload.type === "link_request")
        ? event.payload.runId
        : null;
    default:
      return null;
  }
};

export const makeNukoReturnSettled =
  (projections: Pick<Projections, "findThread" | "getThreadRecords">) =>
  (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
    Effect.gen(function* () {
      const returned = new Set<ThreadId>();
      const out: Array<OrchestrationV2DomainEvent> = [];
      for (const event of events) {
        out.push(event);
        const runId = runThatNeedsSomeone(event);
        if (runId === null || returned.has(event.threadId)) continue;
        const thread = yield* projections.findThread(event.threadId);
        if (thread?.settledOverride !== "settled") continue;
        const { runs } = yield* projections.getThreadRecords(event.threadId, ["runs"], {
          runIds: [runId],
        });
        if (!runs.some((run) => run.id === runId && run.nukoRestingSince !== undefined)) continue;
        returned.add(event.threadId);
        out.push({
          id: EventId.make(`${event.id}:nuko-return`),
          type: "thread.unsettled",
          threadId: event.threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: event.occurredAt,
          payload: nukoUnsettled(thread, event.occurredAt),
        });
      }
      return out;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Could not bring back a settled thread that needs someone.", {
          cause,
        }).pipe(Effect.as(events)),
      ),
    );
