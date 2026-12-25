/** Shared fixtures for durableBotReplies.test.ts and its moved regression tests. */
import {
  EnvironmentId,
  MessageId,
  NodeId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import { ensureUserDeliveryOutboxTable } from "./userDeliveryOutbox.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const botId = ThreadId.make("thread:nico");
export const envId = EnvironmentId.make("env:home-server");
export const providerInstanceId = ProviderInstanceId.make("claude-main");
export const baseMs = Date.parse("2026-12-10T02:49:00.000Z");
export const at = (offsetMs: number) => DateTime.makeUnsafe(baseMs + offsetMs);
export const iso = (offsetMs: number) => DateTime.formatIso(at(offsetMs));

export const makeRun = (
  id: RunId,
  ordinal: number,
  userMessageId: MessageId,
  fields: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run =>
  ({
    id,
    threadId: botId,
    ordinal,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "claude-opus-5-5" },
    providerThreadId: null,
    userMessageId,
    rootNodeId: NodeId.make(`node:${id}`),
    activeAttemptId: RunAttemptId.make(`attempt:${id}`),
    status: "completed",
    requestedAt: at(ordinal * 1_000),
    startedAt: at(ordinal * 1_000 + 100),
    completedAt: at(ordinal * 1_000 + 500),
    checkpointId: null,
    contextHandoffId: null,
    ...fields,
  }) as unknown as OrchestrationV2Run;

export const makeMessage = (
  id: MessageId,
  runId: RunId,
  role: "user" | "assistant",
  text: string,
  offsetMs: number,
  fields: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage =>
  ({
    id,
    threadId: botId,
    runId,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "mobile" : "provider",
    createdAt: at(offsetMs),
    updatedAt: at(offsetMs),
    ...fields,
  }) as unknown as OrchestrationV2ConversationMessage;

export const makeUserItem = (
  msg: OrchestrationV2ConversationMessage,
  ordinal: number,
): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(`item:${msg.id}`),
    type: "user_message",
    messageId: msg.id,
    threadId: botId,
    runId: msg.runId,
    nodeId: null,
    ordinal,
    text: msg.text,
    attachments: [],
    createdBy: msg.createdBy,
    creationSource: msg.creationSource,
    ...(msg.senderThreadId === undefined ? {} : { senderThreadId: msg.senderThreadId }),
    ...(msg.scheduledTaskId === undefined ? {} : { scheduledTaskId: msg.scheduledTaskId }),
    inputIntent: "turn_start",
    status: "completed",
    startedAt: msg.createdAt,
    completedAt: msg.createdAt,
    updatedAt: msg.createdAt,
  }) as unknown as OrchestrationV2TurnItem;

export const makeAssistantItem = (
  msg: OrchestrationV2ConversationMessage,
  ordinal: number,
): OrchestrationV2TurnItem =>
  ({
    id: TurnItemId.make(`item:${msg.id}`),
    type: "assistant_message",
    messageId: msg.id,
    threadId: botId,
    runId: msg.runId,
    nodeId: null,
    ordinal,
    text: msg.text,
    streaming: false,
    status: "completed",
    startedAt: msg.createdAt,
    completedAt: msg.createdAt,
    updatedAt: msg.createdAt,
  }) as unknown as OrchestrationV2TurnItem;

export const makeSendToUserItem = (
  id: TurnItemId,
  runId: RunId,
  message: string,
  offsetMs: number,
  urgent = false,
): OrchestrationV2TurnItem =>
  ({
    id,
    type: "dynamic_tool",
    threadId: botId,
    runId,
    nodeId: null,
    ordinal: 1,
    status: "completed",
    toolName: "mcp__t3-code__send_to_user",
    output: { sentMessage: message, ...(urgent ? { urgent: true } : {}) },
    startedAt: at(offsetMs),
    completedAt: at(offsetMs),
    updatedAt: at(offsetMs),
  }) as unknown as OrchestrationV2TurnItem;

export const seedProjectionTables = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
    readonly botConfig?: Record<string, unknown>;
  },
) {
  yield* ensureUserDeliveryOutboxTable(sql);
  yield* sql`DELETE FROM nuko_user_delivery_outbox`;
  yield* sql`DELETE FROM orchestration_v2_projection_messages`;
  yield* sql`DELETE FROM orchestration_v2_projection_runs`;
  yield* sql`DELETE FROM orchestration_v2_projection_threads`;
  const threadPayload = {
    id: botId,
    title: "Nico",
    botConfig: { enabled: true, muteChildren: false, ...input.botConfig },
  };
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      ${botId}, 'proj:1', 'Nico', 'claudeAgent', 'full-access', 'default',
      NULL, ${iso(0)}, ${iso(0)}, NULL, NULL,
      ${encodeJson(threadPayload)}
    )
  `;
  for (const run of input.runs) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
      ) VALUES (
        ${run.id}, ${botId}, ${run.ordinal}, 'claudeAgent', NULL, ${run.status},
        ${DateTime.formatIso(run.requestedAt)},
        ${run.completedAt === null ? null : DateTime.formatIso(run.completedAt)},
        ${encodeJson(run)}
      )
    `;
  }
  for (const msg of input.messages) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (
        ${msg.id}, ${botId}, ${msg.runId}, NULL, ${msg.role}, 0,
        ${DateTime.formatIso(msg.createdAt)}, ${DateTime.formatIso(msg.updatedAt)},
        ${encodeJson(msg)}
      )
    `;
  }
});

export const makeMemoryProjectionStore = (input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  botConfig: Record<string, unknown>;
  lastVisitedAt?: DateTime.Utc | null;
}) => {
  const byRunId = new Map(input.runs.map((r) => [r.id, r]));
  const byMessageId = new Map(input.messages.map((m) => [m.id, m]));
  const store = {
    botConfig: input.botConfig,
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed(
        threadId !== botId
          ? null
          : ({
              id: botId,
              title: "Nico",
              lineage: { parentThreadId: null, relationshipToParent: null },
              pendingRuntimeRequest: null,
              archivedAt: null,
              deletedAt: null,
              lastVisitedAt: input.lastVisitedAt ?? null,
              botConfig: store.botConfig,
            } as unknown as OrchestrationV2ThreadShell),
      ),
    getRunMessage: (_threadId: ThreadId, runId: RunId) =>
      Effect.sync(() => {
        const run = byRunId.get(runId);
        return run === undefined ? undefined : byMessageId.get(run.userMessageId);
      }),
    getThreadRecords: (
      _threadId: ThreadId,
      _fields: ReadonlyArray<string>,
      filter?: {
        readonly runIds?: ReadonlyArray<RunId>;
        readonly messageIds?: ReadonlyArray<MessageId>;
        readonly messageRunIds?: ReadonlyArray<RunId>;
        readonly messageRoles?: ReadonlyArray<string>;
        readonly turnItemRunId?: RunId;
        readonly turnItemTypes?: ReadonlyArray<string>;
        readonly turnItemStatuses?: ReadonlyArray<string>;
      },
    ) =>
      Effect.sync(() => ({
        runs: input.runs.filter(
          (run) => filter?.runIds === undefined || filter.runIds.includes(run.id),
        ),
        messages: input.messages.filter(
          (msg) =>
            (filter?.messageIds === undefined || filter.messageIds.includes(msg.id)) &&
            (filter?.messageRunIds === undefined ||
              (msg.runId !== null && filter.messageRunIds.includes(msg.runId))) &&
            (filter?.messageRoles === undefined || filter.messageRoles.includes(msg.role)),
        ),
        turnItems: input.turnItems.filter(
          (item) =>
            (filter?.turnItemRunId === undefined || item.runId === filter.turnItemRunId) &&
            (filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(item.type)) &&
            (filter?.turnItemStatuses === undefined ||
              filter.turnItemStatuses.includes(item.status)),
        ),
      })),
  };
  return store;
};
