import { EventId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  idleCompactionOf,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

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
    const source = command.notification?.source;
    if (
      (source?.kind !== "command" &&
        source?.kind !== "background_task" &&
        source?.kind !== "monitor") ||
      command.delegatedCompletion !== undefined ||
      command.createdBy !== "agent" ||
      nukoIsBot(thread, true)
    )
      return undefined;
    const shell = yield* projections.getThreadShell(thread.id);
    if (shell === null) return undefined;
    const since = shell.latestRunRestingSince ?? shell.latestRunCompletedAt ?? undefined;
    if (thread.settledOverride === "settled") return since ?? thread.settledAt ?? undefined;
    const isPullRequestNews = source.kind === "monitor" && source.pullRequest !== undefined;
    const atRest =
      shell.activeRunId === null
        ? shell.status === "completed"
        : shell.latestRunRestingSince != null;
    const watches = derivePendingBackgroundWork({
      latestRun: null,
      providerThreads: [],
      turnItems: [],
      pullRequests: shell.pullRequests,
    });
    const gaveNoReason =
      source.kind === "background_task" &&
      command.creationSource === "provider" &&
      command.notification?.outcome === "updated";
    if (
      !atRest ||
      (!isPullRequestNews && command.nukoUnawaitedWork !== true && !gaveNoReason) ||
      shell.pendingRuntimeRequest !== null ||
      backgroundWorkHoldsCompletion([...(shell.pendingBackgroundTasks ?? []), ...watches])
    )
      return undefined;
    const { messages, runs } = yield* projections.getThreadRecords(
      thread.id,
      ["messages", "runs"],
      { messageRoles: ["user"], runStatuses: ["starting", "running"] },
    );
    const compactions = new Set(
      messages.filter((message) => idleCompactionOf(message) !== undefined).map(({ id }) => id),
    );
    const duringQuietTurn =
      shell.activeRunId !== null || runs.some((run) => compactions.has(run.userMessageId));
    if (gaveNoReason && command.nukoUnawaitedWork !== true && !duringQuietTurn) return undefined;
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
  { nukoRestingSince: since }: Pick<OrchestrationV2Run, "nukoRestingSince">,
  {
    messages,
    runs,
    runtimeRequests,
  }: {
    readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
    readonly runtimeRequests: ReadonlyArray<
      Pick<OrchestrationV2RuntimeRequest, "kind" | "createdAt">
    >;
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "status" | "completedAt">>;
  },
) =>
  since === undefined ||
  runs.some(
    (run) =>
      run.status === "failed" &&
      (run.completedAt === null || DateTime.isGreaterThan(run.completedAt, since)),
  ) ||
  runtimeRequests.some(
    (request) =>
      request.kind !== "auth_refresh" && DateTime.isGreaterThan(request.createdAt, since),
  ) ||
  messages.some(
    (message) =>
      message.role === "user" &&
      message.notification === undefined &&
      message.idleCompaction === undefined &&
      DateTime.isGreaterThan(message.createdAt, since),
  )
    ? null
    : since;

export const nukoRestingSinceColumn = (sql: SqlClient.SqlClient, alias: string) => {
  const run = sql.literal(alias);
  const since = sql`json_extract(${run}.payload_json, '$.nukoRestingSince')`;
  return sql`CASE WHEN ${since} IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs failure
      WHERE failure.thread_id = ${run}.thread_id AND failure.status = 'failed'
        AND (failure.completed_at IS NULL OR failure.completed_at > ${since})
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runtime_requests request
      WHERE request.thread_id = ${run}.thread_id AND request.kind <> 'auth_refresh'
        AND request.created_at > ${since}
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_messages asked
      WHERE asked.thread_id = ${run}.thread_id AND asked.role = 'user'
        AND asked.created_at > ${since}
        AND json_extract(asked.payload_json, '$.notification') IS NULL
        AND json_extract(asked.payload_json, '$.idleCompaction') IS NULL
    ) THEN ${since} END`;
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
        const startsAwaitedWork =
          event.type === "provider-thread.updated" &&
          backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? []);
        if ((runId === null && !startsAwaitedWork) || returned.has(event.threadId)) continue;
        const thread = yield* projections.findThread(event.threadId);
        if (thread?.settledOverride !== "settled") continue;
        const { runs } = yield* projections.getThreadRecords(
          event.threadId,
          ["runs"],
          runId === null ? { runStatuses: ["running"] } : { runIds: [runId] },
        );
        if (!runs.some((run) => run.nukoRestingSince !== undefined)) continue;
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
