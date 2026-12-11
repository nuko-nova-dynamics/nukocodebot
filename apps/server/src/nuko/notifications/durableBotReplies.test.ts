import { assert, it } from "@effect/vitest";
import {
  applyNukoBotChainUpdate,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type NukoBotChainUpdate,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { readNukoChatRunIds } from "../nukoChatRunIds.ts";
import {
  nukoShouldAutoResendUnstartedBotRun,
  nukoShouldHoldQueuedBotRunOnRestart,
  nukoShouldHoldRequeuedSteerOnRestart,
} from "../restartQueuedMessages.ts";
import { buildNukoPushDelivery } from "../push/events.ts";
import { classifyApnsPushResponse } from "../push/service.ts";
import { nukoBotConfigPatch } from "../botChain.ts";
import {
  nukoIsBackgroundSourceHumanOwned,
  nukoLoadRunHumanReplies,
  nukoMessaged,
  nukoRunContinuationChain,
} from "./messagedKind.ts";
import {
  ensureUserDeliveryOutboxTable,
  hasAllOutboxSendDeliveries,
  makeNukoPushOutboxDeliverer,
  makeNukoUserDeliveryProcessor,
  nukoOutboxPushCollapseId,
  nukoStageUserDeliveries,
  pruneConfirmedUserDeliveries,
  stageQuestionUserDelivery,
  turnReplyDeliveryId,
} from "./userDeliveryOutbox.ts";

const botId = ThreadId.make("thread:nico");
const envId = EnvironmentId.make("env:hermes-home");
const providerInstanceId = ProviderInstanceId.make("claude-main");
const baseMs = Date.parse("2026-12-10T02:49:00.000Z");
const at = (offsetMs: number) => DateTime.makeUnsafe(baseMs + offsetMs);
const iso = (offsetMs: number) => DateTime.formatIso(at(offsetMs));

const makeRun = (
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

const makeMessage = (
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

const makeUserItem = (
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

const makeAssistantItem = (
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

const makeSendToUserItem = (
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

const seedProjectionTables = Effect.fnUntraced(function* (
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
      ${JSON.stringify(threadPayload)}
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
        ${JSON.stringify(run)}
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
        ${JSON.stringify(msg)}
      )
    `;
  }
});

const makeMemoryProjectionStore = (input: {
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

it.layer(Layer.fresh(SqlitePersistence.layerMemory))(
  "durable Bot replies across server restarts",
  (it) => {
    it.effect(
      "preserves Julio attribution on a restart-continued Bot turn and delivers its final reply exactly once",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs + 300_000);
          const sql = yield* SqlClient.SqlClient;
          const run1 = RunId.make("run:1");
          const run2 = RunId.make("run:2");
          const julioMsg = makeMessage(
            MessageId.make("msg:julio-1"),
            run1,
            "user",
            "What's wrong? Check the proxy.",
            0,
          );
          const resumeMsg = makeMessage(
            MessageId.make(`message:restart-continuation:${run1}`),
            run2,
            "user",
            "Continue where you left off. Your last turn was cut short.",
            240_000,
            { createdBy: "agent", creationSource: "server" },
          );
          const finalReply = makeMessage(
            MessageId.make("msg:nico-reply"),
            run2,
            "assistant",
            "Proxy port 8080 was down; restarted it and verified health.",
            300_000,
          );
          const r1 = makeRun(run1, 1, julioMsg.id, { status: "cancelled" });
          const r2Running = makeRun(run2, 2, resumeMsg.id, {
            status: "running",
            completedAt: null,
            restartContinuationOfRunId: run1,
          });
          const r2Completed = makeRun(run2, 2, resumeMsg.id, {
            status: "completed",
            completedAt: at(300_000),
            restartContinuationOfRunId: run1,
          });

          yield* seedProjectionTables(sql, {
            runs: [r1, r2Running],
            messages: [julioMsg, resumeMsg, finalReply],
          });

          // 1. Server snapshot `nukoChatRunIds` includes the restart continuation run so clients render its final reply.
          const chatRuns = yield* readNukoChatRunIds(sql, botId, [run1, run2]);
          assert.includeMembers([...chatRuns], [run1, run2]);

          // 2. Completing run2 atomically stages a `turn_reply` outbox row before projection flips to completed.
          const storedEvent = {
            sequence: 1,
            event: {
              id: EventId.make("ev:run2-complete"),
              type: "run.updated",
              threadId: botId,
              runId: run2,
              providerInstanceId,
              occurredAt: at(300_000),
              payload: r2Completed,
            },
          } as unknown as OrchestrationV2StoredEvent;
          yield* nukoStageUserDeliveries(sql, [storedEvent]);

          // Update projection run status as EventSink does right after staging.
          yield* sql`
            UPDATE orchestration_v2_projection_runs
            SET status = 'completed', payload_json = ${JSON.stringify(r2Completed)}
            WHERE run_id = ${run2}
          `;

          const staged = yield* sql<{
            readonly deliveryId: string;
            readonly threadDeliveredAt: string | null;
            readonly pushDeliveredAt: string | null;
          }>`
            SELECT delivery_id AS "deliveryId",
                   thread_delivered_at AS "threadDeliveredAt",
                   push_delivered_at AS "pushDeliveredAt"
            FROM nuko_user_delivery_outbox
            WHERE delivery_id = ${turnReplyDeliveryId(botId, run2)}
          `;
          assert.lengthOf(staged, 1);
          assert.isNull(staged[0]!.threadDeliveredAt);
          assert.isNull(staged[0]!.pushDeliveredAt);

          const store = makeMemoryProjectionStore({
            runs: [r1, r2Completed],
            messages: [julioMsg, resumeMsg, finalReply],
            turnItems: [
              makeUserItem(julioMsg, 1),
              makeUserItem(resumeMsg, 1),
              makeAssistantItem(finalReply, 2),
            ],
            botConfig: { enabled: true, muteChildren: false },
          });

          // 3. Human reply loader & messaged attribution inherit Julio's original message across restart.
          const replies = yield* nukoLoadRunHumanReplies(store as never, botId, run2, resumeMsg);
          assert.lengthOf(replies, 1);
          assert.strictEqual(
            replies[0]!.text,
            "Proxy port 8080 was down; restarted it and verified health.",
          );
          const messaged = yield* nukoMessaged(store as never, botId, run2, resumeMsg);
          assert.strictEqual(messaged.nukoBotChain.messagedPriority, "reply");
          assert.strictEqual(
            messaged.nukoBotChain.messagePreview,
            "Proxy port 8080 was down; restarted it and verified health.",
          );

          // 4. Thread delivery processor stamps messagedAt + chatLine and confirms thread_delivered_at.
          const dispatches: Array<{ readonly commandId: string; readonly botMessagedAt?: string }> =
            [];
          const seenCommandIds = new Set<string>();
          const engine = {
            dispatch: (command: {
              readonly commandId: string;
              readonly botMessagedAt?: string;
              readonly nukoBotChain?: NukoBotChainUpdate;
            }) =>
              Effect.sync(() => {
                if (seenCommandIds.has(command.commandId)) return;
                seenCommandIds.add(command.commandId);
                dispatches.push(command);
                if (command.botMessagedAt !== undefined) {
                  store.botConfig = { ...store.botConfig, messagedAt: command.botMessagedAt };
                }
                if (command.nukoBotChain !== undefined) {
                  store.botConfig = applyNukoBotChainUpdate(
                    store.botConfig as never,
                    command.nukoBotChain,
                  ) as unknown as Record<string, unknown>;
                }
              }),
          };

          const processor = makeNukoUserDeliveryProcessor({
            sql,
            engine: engine as never,
            projections: store as never,
          });
          yield* processor.flush();
          assert.strictEqual(store.botConfig.messagedAt, iso(300_000));
          assert.strictEqual(store.botConfig.messagedPriority, "reply");
          assert.strictEqual(
            (store.botConfig.chatLine as { readonly text?: string } | undefined)?.text,
            "Proxy port 8080 was down; restarted it and verified health.",
          );

          // 5. Push deliverer pushes the reply exactly once and does not duplicate on subsequent flushes/restarts.
          const pushed: Array<{ readonly token: string; readonly body: string }> = [];
          const deliverer = makeNukoPushOutboxDeliverer({
            sql,
            environmentId: envId,
            projections: store as never,
            buildDelivery: buildNukoPushDelivery,
            listTargets: () => Effect.succeed([{ token: "iphone-token-1", registeredAt: baseMs }]),
            sendToTarget: (target, delivery) =>
              Effect.sync(() => {
                const body =
                  delivery.kind === "alert" ? delivery.payload.aps.alert.body : "<background>";
                pushed.push({ token: target.token, body });
                return { status: "sent" as const };
              }),
          });
          yield* deliverer.flush();
          yield* deliverer.flush();
          yield* processor.flush();

          assert.deepStrictEqual(pushed, [
            {
              token: "iphone-token-1",
              body: "Proxy port 8080 was down; restarted it and verified health.",
            },
          ]);
          assert.strictEqual(dispatches.length, 2);
        }),
    );

    it.effect(
      "re-delivers an unconfirmed outbox item after simulated server restart with zero duplicates across devices",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs + 60_000);
          const sql = yield* SqlClient.SqlClient;
          const run1 = RunId.make("run:outbox-1");
          const julioMsg = makeMessage(MessageId.make("msg:j"), run1, "user", "Deploy status?", 0);
          const replyMsg = makeMessage(
            MessageId.make("msg:r"),
            run1,
            "assistant",
            "Deployed v9 cleanly.",
            60_000,
          );
          const r1Running = makeRun(run1, 1, julioMsg.id, { status: "running", completedAt: null });
          const r1Completed = makeRun(run1, 1, julioMsg.id, {
            status: "completed",
            completedAt: at(60_000),
          });
          yield* seedProjectionTables(sql, {
            runs: [r1Running],
            messages: [julioMsg, replyMsg],
          });
          yield* nukoStageUserDeliveries(sql, [
            {
              sequence: 1,
              event: {
                id: EventId.make("ev:r1"),
                type: "run.updated",
                threadId: botId,
                runId: run1,
                providerInstanceId,
                occurredAt: at(60_000),
                payload: r1Completed,
              },
            } as unknown as OrchestrationV2StoredEvent,
          ]);
          const store = makeMemoryProjectionStore({
            runs: [r1Completed],
            messages: [julioMsg, replyMsg],
            turnItems: [makeUserItem(julioMsg, 1), makeAssistantItem(replyMsg, 2)],
            botConfig: { enabled: true, muteChildren: false },
          });

          // Simulate thread delivery failing once (e.g. server shutting down mid-dispatch), then succeeding after restart.
          let failDispatch = true;
          const engine = {
            dispatch: (command: {
              readonly botMessagedAt?: string;
              readonly nukoBotChain?: NukoBotChainUpdate;
            }) =>
              Effect.suspend(() => {
                if (failDispatch) return Effect.fail("server shutting down");
                if (command.botMessagedAt !== undefined) {
                  store.botConfig = { ...store.botConfig, messagedAt: command.botMessagedAt };
                }
                if (command.nukoBotChain !== undefined) {
                  store.botConfig = applyNukoBotChainUpdate(
                    store.botConfig as never,
                    command.nukoBotChain,
                  ) as unknown as Record<string, unknown>;
                }
                return Effect.void;
              }),
          };

          const firstBootProcessor = makeNukoUserDeliveryProcessor({
            sql,
            engine: engine as never,
            projections: store as never,
          });
          yield* firstBootProcessor.flush();
          assert.isUndefined(store.botConfig.messagedAt);

          // Server restarts 10 minutes later (past the old 5-minute in-memory push window).
          failDispatch = false;
          yield* TestClock.setTime(baseMs + 660_000);
          const secondBootProcessor = makeNukoUserDeliveryProcessor({
            sql,
            engine: engine as never,
            projections: store as never,
          });
          yield* secondBootProcessor.flush();
          assert.strictEqual(store.botConfig.messagedAt, iso(60_000));

          // Push attempt 1: device A succeeds, device B fails transiently before another server restart.
          const sentTokens: Array<string> = [];
          let failTokenB = true;
          const targets = [
            { token: "device-a", registeredAt: baseMs },
            { token: "device-b", registeredAt: baseMs },
          ];
          const boot1Deliverer = makeNukoPushOutboxDeliverer({
            sql,
            environmentId: envId,
            projections: store as never,
            buildDelivery: buildNukoPushDelivery,
            listTargets: () => Effect.succeed(targets),
            sendToTarget: (target) =>
              Effect.sync(() => {
                if (target.token === "device-b" && failTokenB) {
                  return { status: "retry" as const, retryDelayMs: 5_000, error: "503" };
                }
                sentTokens.push(target.token);
                return { status: "sent" as const };
              }),
          });
          yield* boot1Deliverer.flush();
          assert.deepStrictEqual(sentTokens, ["device-a"]);

          // Server restarts again after retry backoff expires; only device B is sent, never device A again.
          failTokenB = false;
          yield* TestClock.setTime(baseMs + 670_000);
          const boot2Deliverer = makeNukoPushOutboxDeliverer({
            sql,
            environmentId: envId,
            projections: store as never,
            buildDelivery: buildNukoPushDelivery,
            listTargets: () => Effect.succeed(targets),
            sendToTarget: (target) =>
              Effect.sync(() => {
                sentTokens.push(target.token);
                return { status: "sent" as const };
              }),
          });
          yield* boot2Deliverer.flush();
          yield* boot2Deliverer.flush();
          assert.deepStrictEqual(sentTokens, ["device-a", "device-b"]);
        }),
    );

    it.effect(
      "delivers mid-turn send_to_user and staged question cards across restart without duplicate pushes",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs + 20_000);
          const sql = yield* SqlClient.SqlClient;
          const privateRun = RunId.make("run:wake-1");
          const wakeMsg = makeMessage(
            MessageId.make("wake:1"),
            privateRun,
            "user",
            "Worker finished.",
            0,
            { createdBy: "system", creationSource: "server" },
          );
          const sendItem = makeSendToUserItem(
            TurnItemId.make("item:send-1"),
            privateRun,
            "Build failed on main.",
            15_000,
            true,
          );
          const rRunning = makeRun(privateRun, 1, wakeMsg.id, {
            status: "running",
            completedAt: null,
          });
          const rCompleted = makeRun(privateRun, 1, wakeMsg.id, {
            status: "completed",
            completedAt: at(20_000),
          });
          yield* seedProjectionTables(sql, {
            runs: [rRunning],
            messages: [wakeMsg],
          });

          // Stage send_to_user mid-turn, then complete the private run, and stage a question card.
          yield* nukoStageUserDeliveries(sql, [
            {
              sequence: 1,
              event: {
                id: EventId.make("ev:send-1"),
                type: "turn-item.updated",
                threadId: botId,
                runId: privateRun,
                providerInstanceId,
                occurredAt: at(15_000),
                payload: sendItem,
              },
            } as unknown as OrchestrationV2StoredEvent,
            {
              sequence: 2,
              event: {
                id: EventId.make("ev:run-done"),
                type: "run.updated",
                threadId: botId,
                runId: privateRun,
                providerInstanceId,
                occurredAt: at(20_000),
                payload: rCompleted,
              },
            } as unknown as OrchestrationV2StoredEvent,
          ]);
          yield* stageQuestionUserDelivery(sql, {
            botThreadId: botId,
            questionId: "q-1",
            createdAt: iso(18_000),
          });

          const store = makeMemoryProjectionStore({
            runs: [rCompleted],
            messages: [wakeMsg],
            turnItems: [makeUserItem(wakeMsg, 1), sendItem],
            botConfig: { enabled: true, muteChildren: false },
          });
          const engine = {
            dispatch: (command: {
              readonly botMessagedAt?: string;
              readonly nukoBotChain?: NukoBotChainUpdate;
            }) =>
              Effect.sync(() => {
                if (command.botMessagedAt !== undefined) {
                  store.botConfig = { ...store.botConfig, messagedAt: command.botMessagedAt };
                }
                if (command.nukoBotChain !== undefined) {
                  store.botConfig = applyNukoBotChainUpdate(
                    store.botConfig as never,
                    command.nukoBotChain,
                  ) as unknown as Record<string, unknown>;
                }
              }),
          };

          const processor = makeNukoUserDeliveryProcessor({
            sql,
            engine: engine as never,
            projections: store as never,
          });
          yield* processor.flush();

          const alerts: Array<string> = [];
          const deliverer = makeNukoPushOutboxDeliverer({
            sql,
            environmentId: envId,
            projections: store as never,
            buildDelivery: buildNukoPushDelivery,
            chat: {
              findQuestion: (id: string) =>
                Effect.succeed(
                  id === "q-1"
                    ? {
                        questionId: "q-1",
                        botThreadId: botId,
                        createdAt: iso(18_000),
                        question: "Roll back release?",
                        options: [{ label: "Yes" }, { label: "No" }],
                        multiSelect: false,
                        draft: null,
                        status: "open" as const,
                        listOnly: false,
                      }
                    : null,
                ),
            } as never,
            listTargets: () => Effect.succeed([{ token: "iphone-1", registeredAt: baseMs }]),
            sendToTarget: (_target, delivery) =>
              Effect.sync(() => {
                if (delivery.kind === "alert") alerts.push(delivery.payload.aps.alert.body);
                return { status: "sent" as const };
              }),
          });
          yield* deliverer.flush();
          yield* deliverer.flush();

          // Exactly one push for send_to_user (no duplicate from turn_reply) and one for the question card.
          assert.deepStrictEqual(alerts, ["Build failed on main.", "Roll back release?"]);
        }),
    );

    it.effect(
      "retries instead of confirming when question lookup or push target lookup fails transiently",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs + 30_000);
          const sql = yield* SqlClient.SqlClient;
          yield* seedProjectionTables(sql, { runs: [], messages: [] });
          yield* stageQuestionUserDelivery(sql, {
            botThreadId: botId,
            questionId: "q-transient",
            createdAt: iso(10_000),
          });
          const store = makeMemoryProjectionStore({
            runs: [],
            messages: [],
            turnItems: [],
            botConfig: { enabled: true, muteChildren: false },
          });

          let failQuestion = true;
          let failTargets = true;
          const sent: Array<string> = [];
          const deliverer = makeNukoPushOutboxDeliverer({
            sql,
            environmentId: envId,
            projections: store as never,
            buildDelivery: buildNukoPushDelivery,
            chat: {
              findQuestion: (id: string) =>
                failQuestion
                  ? Effect.fail("sqlite busy")
                  : Effect.succeed({
                      questionId: id,
                      botThreadId: botId,
                      createdAt: iso(10_000),
                      question: "Approve deploy?",
                      options: [{ label: "Yes" }, { label: "No" }],
                      multiSelect: false,
                      draft: null,
                      status: "open" as const,
                      listOnly: false,
                    }),
            } as never,
            listTargets: () =>
              failTargets
                ? Effect.fail("sqlite busy")
                : Effect.succeed([{ token: "iphone-1", registeredAt: baseMs }]),
            sendToTarget: (_target, delivery) =>
              Effect.sync(() => {
                if (delivery.kind === "alert") sent.push(delivery.payload.aps.alert.body);
                return { status: "sent" as const };
              }),
          });

          // Failure 1: question lookup fails -> row remains unconfirmed and schedules retry.
          yield* deliverer.flush();
          let rows = yield* sql<{
            readonly pushDeliveredAt: string | null;
            readonly attempts: number;
          }>`
            SELECT push_delivered_at AS "pushDeliveredAt", attempts
            FROM nuko_user_delivery_outbox
            WHERE source_id = 'q-transient'
          `;
          assert.isNull(rows[0]!.pushDeliveredAt);
          assert.strictEqual(rows[0]!.attempts, 1);

          // Failure 2: question lookup succeeds, target lookup fails -> still unconfirmed.
          failQuestion = false;
          yield* TestClock.setTime(baseMs + 35_000);
          yield* deliverer.flush();
          rows = yield* sql<{
            readonly pushDeliveredAt: string | null;
            readonly attempts: number;
          }>`
            SELECT push_delivered_at AS "pushDeliveredAt", attempts
            FROM nuko_user_delivery_outbox
            WHERE source_id = 'q-transient'
          `;
          assert.isNull(rows[0]!.pushDeliveredAt);
          assert.strictEqual(rows[0]!.attempts, 2);

          // Recovery: both lookups succeed -> push delivered once and confirmed.
          failTargets = false;
          yield* TestClock.setTime(baseMs + 45_000);
          yield* deliverer.flush();
          assert.deepStrictEqual(sent, ["Approve deploy?"]);
          rows = yield* sql<{
            readonly pushDeliveredAt: string | null;
            readonly attempts: number;
          }>`
            SELECT push_delivered_at AS "pushDeliveredAt", attempts
            FROM nuko_user_delivery_outbox
            WHERE source_id = 'q-transient'
          `;
          assert.isNotNull(rows[0]!.pushDeliveredAt);
        }),
    );

    it("keeps Bot user messages unheld across restart while preserving user-stop holds and coding-thread holds", () => {
      const botThread = {
        botConfig: { enabled: true, muteChildren: false },
        lineage: { parentThreadId: null, relationshipToParent: null },
      };
      const codingThread = {
        botConfig: null,
        lineage: { parentThreadId: null, relationshipToParent: null },
      };
      assert.isTrue(nukoShouldAutoResendUnstartedBotRun(botThread, true));
      assert.isFalse(nukoShouldAutoResendUnstartedBotRun(botThread, false));
      assert.isFalse(nukoShouldAutoResendUnstartedBotRun(codingThread, true));

      assert.isFalse(nukoShouldHoldQueuedBotRunOnRestart(botThread, true, false, false));
      assert.isTrue(nukoShouldHoldQueuedBotRunOnRestart(botThread, true, true, false));
      assert.isTrue(nukoShouldHoldQueuedBotRunOnRestart(botThread, true, false, true));
      assert.isTrue(nukoShouldHoldQueuedBotRunOnRestart(codingThread, true, false, false));

      assert.isFalse(nukoShouldHoldRequeuedSteerOnRestart(botThread, "cancelled", true));
      assert.isTrue(nukoShouldHoldRequeuedSteerOnRestart(botThread, "cancelled", false));
      assert.isTrue(nukoShouldHoldRequeuedSteerOnRestart(codingThread, "cancelled", true));
    });

    it.effect("rolls back the enclosing event transaction when outbox staging fails", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const runId = RunId.make("run:tx-abort");
        const msg = makeMessage(MessageId.make("msg:tx-abort"), runId, "user", "Check status", 0, {
          createdBy: "user",
          creationSource: "web",
        });
        const running = makeRun(runId, 1, msg.id, { status: "running", completedAt: null });
        const completed = makeRun(runId, 1, msg.id, {
          status: "completed",
          completedAt: at(10_000),
        });
        yield* seedProjectionTables(sql, { runs: [running], messages: [msg] });
        yield* sql`
            CREATE TRIGGER abort_stage_outbox
            BEFORE INSERT ON nuko_user_delivery_outbox
            BEGIN
              SELECT RAISE(ABORT, 'simulated staging failure');
            END
          `;
        try {
          const exit = yield* Effect.exit(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`
                    UPDATE orchestration_v2_projection_runs
                    SET status = 'completed'
                    WHERE run_id = ${runId}
                  `;
                // Reset back to running before calling staging so the eligibility check matches.
                yield* sql`
                    UPDATE orchestration_v2_projection_runs
                    SET status = 'running'
                    WHERE run_id = ${runId}
                  `;
                yield* nukoStageUserDeliveries(sql, [
                  {
                    sequence: 1,
                    event: {
                      id: EventId.make("ev:tx-abort"),
                      type: "run.updated",
                      threadId: botId,
                      runId,
                      providerInstanceId,
                      occurredAt: at(10_000),
                      payload: completed,
                    },
                  } as unknown as OrchestrationV2StoredEvent,
                ]);
                yield* sql`
                    UPDATE orchestration_v2_projection_runs
                    SET status = 'completed'
                    WHERE run_id = ${runId}
                  `;
              }),
            ),
          );
          assert.isTrue(Exit.isFailure(exit));
          const runs = yield* sql<{ readonly status: string }>`
              SELECT status FROM orchestration_v2_projection_runs WHERE run_id = ${runId}
            `;
          assert.strictEqual(runs[0]?.status, "running");
        } finally {
          yield* sql`DROP TRIGGER IF EXISTS abort_stage_outbox`;
        }
      }),
    );

    it.effect(
      "retries instead of confirming when continuation ancestry lookup fails transiently",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs + 60_000);
          const sql = yield* SqlClient.SqlClient;
          const run1 = RunId.make("run:anc-1");
          const run2 = RunId.make("run:anc-2");
          const julioMsg = makeMessage(
            MessageId.make("msg:anc-julio"),
            run1,
            "user",
            "Check logs.",
            0,
            {
              createdBy: "user",
              creationSource: "web",
            },
          );
          const resumeMsg = makeMessage(
            MessageId.make(`message:restart-continuation:${run1}`),
            run2,
            "user",
            "Continue where you left off.",
            10_000,
            { createdBy: "agent", creationSource: "server" },
          );
          const replyMsg = makeMessage(
            MessageId.make("msg:anc-reply"),
            run2,
            "assistant",
            "Logs look clean.",
            20_000,
          );
          const r1 = makeRun(run1, 1, julioMsg.id, {
            status: "interrupted",
            completedAt: at(5_000),
          });
          const r2Running = makeRun(run2, 2, resumeMsg.id, {
            status: "running",
            completedAt: null,
            restartContinuationOfRunId: run1,
          });
          const r2Completed = makeRun(run2, 2, resumeMsg.id, {
            status: "completed",
            completedAt: at(25_000),
            restartContinuationOfRunId: run1,
          });
          yield* seedProjectionTables(sql, {
            runs: [r1, r2Running],
            messages: [julioMsg, resumeMsg, replyMsg],
          });
          yield* nukoStageUserDeliveries(sql, [
            {
              sequence: 1,
              event: {
                id: EventId.make("ev:anc-done"),
                type: "run.updated",
                threadId: botId,
                runId: run2,
                providerInstanceId,
                occurredAt: at(25_000),
                payload: r2Completed,
              },
            } as unknown as OrchestrationV2StoredEvent,
          ]);

          const baseStore = makeMemoryProjectionStore({
            runs: [r1, r2Completed],
            messages: [julioMsg, resumeMsg, replyMsg],
            turnItems: [makeUserItem(julioMsg, 1), makeAssistantItem(replyMsg, 2)],
            botConfig: { enabled: true, muteChildren: false },
          });
          let failRunLookup = true;
          const flakyStore = {
            ...baseStore,
            getThreadRecords: (
              threadId: ThreadId,
              fields: ReadonlyArray<string>,
              filter?: Record<string, unknown>,
            ) =>
              failRunLookup && fields.includes("runs")
                ? Effect.fail("sqlite busy")
                : baseStore.getThreadRecords(threadId, fields, filter as never),
          };
          const dispatched: Array<string> = [];
          const engine = {
            dispatch: (command: { readonly commandId: string }) =>
              Effect.sync(() => {
                dispatched.push(command.commandId);
              }),
          };

          const processor = makeNukoUserDeliveryProcessor({
            sql,
            engine: engine as never,
            projections: flakyStore as never,
          });
          yield* processor.flush();

          const deliveryId = turnReplyDeliveryId(botId, run2);
          let rows = yield* sql<{
            readonly threadDeliveredAt: string | null;
            readonly pushDeliveredAt: string | null;
            readonly attempts: number;
          }>`
            SELECT
              thread_delivered_at AS "threadDeliveredAt",
              push_delivered_at AS "pushDeliveredAt",
              attempts
            FROM nuko_user_delivery_outbox
            WHERE delivery_id = ${deliveryId}
          `;
          assert.isNull(rows[0]!.threadDeliveredAt);
          assert.isNull(rows[0]!.pushDeliveredAt);
          assert.strictEqual(rows[0]!.attempts, 1);
          assert.deepStrictEqual(dispatched, []);

          // Once the lookup recovers, the retry delivers and confirms thread delivery.
          failRunLookup = false;
          yield* TestClock.setTime(baseMs + 70_000);
          yield* processor.flush();
          rows = yield* sql<{
            readonly threadDeliveredAt: string | null;
            readonly pushDeliveredAt: string | null;
            readonly attempts: number;
          }>`
            SELECT
              thread_delivered_at AS "threadDeliveredAt",
              push_delivered_at AS "pushDeliveredAt",
              attempts
            FROM nuko_user_delivery_outbox
            WHERE delivery_id = ${deliveryId}
          `;
          assert.isNotNull(rows[0]!.threadDeliveredAt);
          assert.isNull(rows[0]!.pushDeliveredAt);
          assert.isTrue(dispatched.some((id) => id.startsWith("nuko-user-delivery-messaged:")));
          assert.isTrue(dispatched.some((id) => id.startsWith("nuko-user-delivery-chatline:")));
        }),
    );

    it.effect(
      "attaches a deterministic APNs collapseId and deliveryId across crash retries and retries all 429 reasons",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs + 30_000);
          const sql = yield* SqlClient.SqlClient;
          yield* seedProjectionTables(sql, { runs: [], messages: [] });
          yield* stageQuestionUserDelivery(sql, {
            botThreadId: botId,
            questionId: "q-collapse",
            createdAt: iso(10_000),
          });
          const store = makeMemoryProjectionStore({
            runs: [],
            messages: [],
            turnItems: [],
            botConfig: { enabled: true, muteChildren: false },
          });
          const sentCollapseIds: Array<string | undefined> = [];
          const sentBodyDeliveryIds: Array<string | undefined> = [];
          const deliverer = makeNukoPushOutboxDeliverer({
            sql,
            environmentId: envId,
            projections: store as never,
            buildDelivery: buildNukoPushDelivery,
            chat: {
              findQuestion: () =>
                Effect.succeed({
                  questionId: "q-collapse",
                  botThreadId: botId,
                  createdAt: iso(10_000),
                  question: "Ship release?",
                  options: [{ label: "Yes" }],
                  multiSelect: false,
                  draft: null,
                  status: "open" as const,
                  listOnly: false,
                }),
            } as never,
            listTargets: () => Effect.succeed([{ token: "iphone-1", registeredAt: baseMs }]),
            sendToTarget: (_target, delivery) =>
              Effect.sync(() => {
                sentCollapseIds.push(delivery.collapseId);
                sentBodyDeliveryIds.push(
                  delivery.kind === "alert" ? delivery.payload.body.deliveryId : undefined,
                );
                return { status: "sent" as const };
              }),
          });
          yield* deliverer.flush();
          // Simulate crash after APNs 200 before confirmation persisted: reset row to unconfirmed.
          yield* sql`
            UPDATE nuko_user_delivery_outbox
            SET push_delivered_at = NULL, pushed_tokens_json = '[]', next_retry_at = 0
            WHERE source_id = 'q-collapse'
          `;
          yield* deliverer.flush();

          assert.strictEqual(sentCollapseIds.length, 2);
          assert.isDefined(sentCollapseIds[0]);
          assert.strictEqual(sentCollapseIds[0], sentCollapseIds[1]);
          assert.isAtMost(Buffer.byteLength(sentCollapseIds[0]!, "utf8"), 64);
          assert.strictEqual(sentCollapseIds[0], sentBodyDeliveryIds[0]);
          assert.strictEqual(sentBodyDeliveryIds[0], sentBodyDeliveryIds[1]);
          assert.strictEqual(
            sentCollapseIds[0],
            nukoOutboxPushCollapseId(`question:${botId}:q-collapse`),
          );

          assert.strictEqual(
            classifyApnsPushResponse({ status: 429, reason: "TooManyProviderTokenUpdates" }).status,
            "retry",
          );
          assert.strictEqual(
            classifyApnsPushResponse({ status: 429, reason: "TooManyRequests" }).status,
            "retry",
          );
          assert.strictEqual(
            classifyApnsPushResponse({ status: 503, reason: "ServiceUnavailable" }).status,
            "retry",
          );
          assert.strictEqual(
            classifyApnsPushResponse({ status: 200, reason: null }).status,
            "sent",
          );
          assert.strictEqual(
            classifyApnsPushResponse({ status: 410, reason: "Unregistered" }).status,
            "invalid_token",
          );
        }),
    );

    it.effect(
      "delivers urgent heartbeat send_to_user as an alert when urgent alerts are enabled and tracks sends for settlement dedup",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs + 30_000);
          const sql = yield* SqlClient.SqlClient;
          const hbRun = RunId.make("run:hb-urgent");
          const hbWake = makeMessage(
            MessageId.make("nuko-list-only:heartbeat:1"),
            hbRun,
            "user",
            "Heartbeat check.",
            0,
            { createdBy: "agent", creationSource: "server" },
          );
          const urgentItem = makeSendToUserItem(
            TurnItemId.make("item:hb-urgent"),
            hbRun,
            "Database disk at 98%.",
            10_000,
            true,
          );
          const rRunning = makeRun(hbRun, 1, hbWake.id, { status: "running", completedAt: null });
          yield* seedProjectionTables(sql, { runs: [rRunning], messages: [hbWake] });
          yield* nukoStageUserDeliveries(sql, [
            {
              sequence: 1,
              event: {
                id: EventId.make("ev:hb-send"),
                type: "turn-item.updated",
                threadId: botId,
                runId: hbRun,
                providerInstanceId,
                occurredAt: at(10_000),
                payload: urgentItem,
              },
            } as unknown as OrchestrationV2StoredEvent,
          ]);

          // Settlement dedup check: staged send_to_user items are already owned by the outbox.
          assert.isTrue(yield* hasAllOutboxSendDeliveries(sql, botId, [urgentItem.id]));
          assert.isFalse(
            yield* hasAllOutboxSendDeliveries(sql, botId, [
              urgentItem.id,
              TurnItemId.make("item:untracked"),
            ]),
          );

          const store = makeMemoryProjectionStore({
            runs: [rRunning],
            messages: [hbWake],
            turnItems: [makeUserItem(hbWake, 1), urgentItem],
            botConfig: { enabled: true, muteChildren: false, notifications: { urgent: true } },
          });
          const engine = {
            dispatch: (command: {
              readonly botMessagedAt?: string;
              readonly nukoBotChain?: NukoBotChainUpdate;
            }) =>
              Effect.sync(() => {
                if (command.botMessagedAt !== undefined) {
                  store.botConfig = { ...store.botConfig, messagedAt: command.botMessagedAt };
                }
                if (command.nukoBotChain !== undefined) {
                  store.botConfig = applyNukoBotChainUpdate(
                    store.botConfig as never,
                    command.nukoBotChain,
                  ) as unknown as Record<string, unknown>;
                }
              }),
          };
          const processor = makeNukoUserDeliveryProcessor({
            sql,
            engine: engine as never,
            projections: store as never,
          });
          yield* processor.flush();

          const kinds: Array<"alert" | "background"> = [];
          const deliverer = makeNukoPushOutboxDeliverer({
            sql,
            environmentId: envId,
            projections: store as never,
            buildDelivery: buildNukoPushDelivery,
            listTargets: () => Effect.succeed([{ token: "iphone-1", registeredAt: baseMs }]),
            sendToTarget: (_target, delivery) =>
              Effect.sync(() => {
                kinds.push(delivery.kind);
                return { status: "sent" as const };
              }),
          });
          yield* deliverer.flush();
          assert.deepStrictEqual(kinds, ["alert"]);

          // When urgent alerts are turned off, the same heartbeat urgent send becomes list-only (background).
          store.botConfig = { ...store.botConfig, notifications: { urgent: false } };
          yield* sql`
            UPDATE nuko_user_delivery_outbox
            SET push_delivered_at = NULL, pushed_tokens_json = '[]', next_retry_at = 0
            WHERE source_id = 'item:hb-urgent'
          `;
          yield* deliverer.flush();
          assert.deepStrictEqual(kinds, ["alert", "background"]);
        }),
    );

    it.effect(
      "prevents stale messagedAt updates from rolling back newer metadata and expires/prunes stale push-pending outbox rows",
      () =>
        Effect.gen(function* () {
          const thread = {
            botConfig: {
              enabled: true,
              muteChildren: false,
              messagedAt: iso(60_000),
              messagePreview: "Newer reply",
              messagedPriority: "reply" as const,
            },
            lineage: { parentThreadId: null, relationshipToParent: null },
          };
          const patch = nukoBotConfigPatch(thread as never, {
            type: "thread.metadata.update",
            commandId: "cmd:stale" as never,
            threadId: botId,
            botMessagedAt: iso(10_000),
            nukoBotChain: {
              messagePreview: "Stale older reply",
              messagedPriority: null,
              messagedListOnly: true,
            },
          });
          assert.strictEqual(patch.botConfig?.messagedAt, iso(60_000));
          assert.strictEqual(patch.botConfig?.messagePreview, "Newer reply");
          assert.strictEqual(patch.botConfig?.messagedPriority, "reply");
          assert.isUndefined(patch.botConfig?.messagedListOnly);

          const sql = yield* SqlClient.SqlClient;
          yield* seedProjectionTables(sql, { runs: [], messages: [] });
          yield* stageQuestionUserDelivery(sql, {
            botThreadId: botId,
            questionId: "q-expire-unconfigured",
            createdAt: iso(0),
          });
          // Simulate APNs-unconfigured server where thread_delivered_at is set and push_delivered_at stays NULL.
          const after25h = baseMs + 25 * 60 * 60 * 1_000;
          yield* pruneConfirmedUserDeliveries(sql, after25h);
          let rows = yield* sql<{
            readonly pushDeliveredAt: string | null;
            readonly lastError: string | null;
          }>`
            SELECT push_delivered_at AS "pushDeliveredAt", last_error AS "lastError"
            FROM nuko_user_delivery_outbox
            WHERE source_id = 'q-expire-unconfigured'
          `;
          assert.isNotNull(rows[0]?.pushDeliveredAt);
          assert.strictEqual(rows[0]?.lastError, "expired");

          // After retention window elapses, the expired row is pruned.
          const after8d = after25h + 8 * 24 * 60 * 60 * 1_000;
          yield* pruneConfirmedUserDeliveries(sql, after8d);
          rows = yield* sql<{
            readonly pushDeliveredAt: string | null;
            readonly lastError: string | null;
          }>`
            SELECT push_delivered_at AS "pushDeliveredAt", last_error AS "lastError"
            FROM nuko_user_delivery_outbox
            WHERE source_id = 'q-expire-unconfigured'
          `;
          assert.strictEqual(rows.length, 0);
        }),
    );

    it.effect(
      "delivers final replies of background subagent continuations from human turns while keeping routine subagent wakes private",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const runHuman = RunId.make("run:bg-vis:human");
          const runHumanWake = RunId.make("run:bg-vis:human-wake");
          const runRoutine = RunId.make("run:bg-vis:routine");
          const runRoutineWake = RunId.make("run:bg-vis:routine-wake");
          const julioMsg = makeMessage(
            MessageId.make("msg:bg-vis:julio"),
            runHuman,
            "user",
            "Review JWC emails",
            0,
            { createdBy: "user", creationSource: "web" },
          );
          const humanWakeMsg = makeMessage(
            MessageId.make("msg:bg-vis:human-wake"),
            runHumanWake,
            "user",
            "Background task completed.",
            60_000,
            { createdBy: "agent", creationSource: "provider" },
          );
          const humanWakeReply = makeMessage(
            MessageId.make("msg:bg-vis:human-wake-reply"),
            runHumanWake,
            "assistant",
            "Here is the finished handout link.",
            120_000,
          );
          const routineMsg = makeMessage(
            MessageId.make("routine-wake:sentry:1"),
            runRoutine,
            "user",
            "Routine JWC Sentry watch needs attention",
            180_000,
            { createdBy: "agent", creationSource: "server" },
          );
          const routineWakeMsg = makeMessage(
            MessageId.make("msg:bg-vis:routine-wake"),
            runRoutineWake,
            "user",
            "Background task completed.",
            240_000,
            { createdBy: "agent", creationSource: "provider" },
          );
          const routineWakeReply = makeMessage(
            MessageId.make("msg:bg-vis:routine-wake-reply"),
            runRoutineWake,
            "assistant",
            "Private routine subagent note.",
            300_000,
          );

          const rHuman = makeRun(runHuman, 1, julioMsg.id, { status: "completed" });
          const rHumanWake = makeRun(runHumanWake, 2, humanWakeMsg.id, {
            status: "completed",
            completedAt: at(120_000),
            backgroundContinuationOfRunId: runHuman,
          });
          const rRoutine = makeRun(runRoutine, 3, routineMsg.id, { status: "completed" });
          const rRoutineWake = makeRun(runRoutineWake, 4, routineWakeMsg.id, {
            status: "completed",
            completedAt: at(300_000),
            backgroundContinuationOfRunId: runRoutine,
          });

          yield* seedProjectionTables(sql, {
            runs: [rHuman, rHumanWake, rRoutine, rRoutineWake],
            messages: [
              julioMsg,
              humanWakeMsg,
              humanWakeReply,
              routineMsg,
              routineWakeMsg,
              routineWakeReply,
            ],
          });

          const chatRuns = yield* readNukoChatRunIds(sql, botId, [
            runHuman,
            runHumanWake,
            runRoutine,
            runRoutineWake,
          ]);
          assert.sameMembers([...chatRuns], [runHuman, runHumanWake]);

          const store = makeMemoryProjectionStore({
            runs: [rHuman, rHumanWake, rRoutine, rRoutineWake],
            messages: [
              julioMsg,
              humanWakeMsg,
              humanWakeReply,
              routineMsg,
              routineWakeMsg,
              routineWakeReply,
            ],
            turnItems: [
              makeUserItem(julioMsg, 1),
              {
                id: TurnItemId.make("turn-item:bg-vis:human-notice"),
                threadId: botId,
                runId: runHumanWake,
                ordinal: 1,
                type: "notification",
                status: "completed",
                source: { kind: "subagent" },
                outcome: "completed",
                summary: 'Subagent "Email sweep" finished',
                startedAt: at(60_000),
                completedAt: at(60_000),
                updatedAt: at(60_000),
              } as unknown as OrchestrationV2TurnItem,
              makeAssistantItem(humanWakeReply, 2),
              makeUserItem(routineMsg, 1),
              {
                id: TurnItemId.make("turn-item:bg-vis:routine-notice"),
                threadId: botId,
                runId: runRoutineWake,
                ordinal: 1,
                type: "notification",
                status: "completed",
                source: { kind: "subagent" },
                outcome: "completed",
                summary: 'Subagent "Sentry check" finished',
                startedAt: at(240_000),
                completedAt: at(240_000),
                updatedAt: at(240_000),
              } as unknown as OrchestrationV2TurnItem,
              makeAssistantItem(routineWakeReply, 2),
            ],
            botConfig: { enabled: true, muteChildren: false },
          });

          const humanReplies = yield* nukoLoadRunHumanReplies(
            store as never,
            botId,
            runHumanWake,
            humanWakeMsg,
          );
          assert.lengthOf(humanReplies, 1);
          assert.strictEqual(humanReplies[0]!.text, "Here is the finished handout link.");

          const humanMessaged = yield* nukoMessaged(
            store as never,
            botId,
            runHumanWake,
            humanWakeMsg,
          );
          assert.strictEqual(humanMessaged.nukoBotChain.messagedPriority, "reply");
          assert.strictEqual(
            humanMessaged.nukoBotChain.messagePreview,
            "Here is the finished handout link.",
          );

          const routineReplies = yield* nukoLoadRunHumanReplies(
            store as never,
            botId,
            runRoutineWake,
            routineWakeMsg,
          );
          assert.lengthOf(routineReplies, 0);
        }),
    );

    it.effect(
      "captures background launch ownership before later steers and keeps private-wake policy off background links",
      () =>
        Effect.gen(function* () {
          const runRoutine = RunId.make("run:bg-steer:routine");
          const runRoutineWakeBeforeSteer = RunId.make("run:bg-steer:routine-wake-before");
          const runRoutineWakeAfterSteer = RunId.make("run:bg-steer:routine-wake-after");
          const runHuman = RunId.make("run:bg-steer:human");
          const runDream = RunId.make("run:bg-steer:dream");
          const runDreamWake = RunId.make("run:bg-steer:dream-wake");

          const routineStarter = makeMessage(
            MessageId.make("routine-wake:sentry:2"),
            runRoutine,
            "user",
            "Routine Sentry check",
            0,
            { createdBy: "agent", creationSource: "server" },
          );
          const ownerSteer = makeMessage(
            MessageId.make("msg:bg-steer:owner-steer"),
            runRoutine,
            "user",
            "Also check my contract email",
            60_000,
          );
          const routineWakeBeforeMsg = makeMessage(
            MessageId.make("msg:bg-steer:wake-before"),
            runRoutineWakeBeforeSteer,
            "user",
            "Background task completed.",
            120_000,
            { createdBy: "agent", creationSource: "provider" },
          );
          const routineWakeBeforeReply = makeMessage(
            MessageId.make("msg:bg-steer:wake-before-reply"),
            runRoutineWakeBeforeSteer,
            "assistant",
            "Private Sentry crash log details.",
            121_000,
          );
          const routineWakeAfterMsg = makeMessage(
            MessageId.make("msg:bg-steer:wake-after"),
            runRoutineWakeAfterSteer,
            "user",
            "Background task completed.",
            180_000,
            { createdBy: "agent", creationSource: "provider" },
          );
          const routineWakeAfterReply = makeMessage(
            MessageId.make("msg:bg-steer:wake-after-reply"),
            runRoutineWakeAfterSteer,
            "assistant",
            "Contract email findings ready.",
            181_000,
          );

          const humanStarter = makeMessage(
            MessageId.make("msg:bg-steer:human-start"),
            runHuman,
            "user",
            "Check the email inbox",
            200_000,
          );
          const peerSteer = makeMessage(
            MessageId.make("msg:bg-steer:peer-steer"),
            runHuman,
            "user",
            "Peer Bot follow-up",
            240_000,
            { senderThreadId: ThreadId.make("thread:peer-bot") },
          );

          const dreamStarter = makeMessage(
            MessageId.make("nuko-list-only:routine-wake:dream:1"),
            runDream,
            "user",
            "Nightly dream",
            300_000,
            { createdBy: "agent", creationSource: "server" },
          );
          const dreamWakeMsg = makeMessage(
            MessageId.make("msg:bg-steer:dream-wake"),
            runDreamWake,
            "user",
            "Background task completed.",
            360_000,
            { createdBy: "agent", creationSource: "provider" },
          );

          const routineTaskBeforeId = TurnItemId.make("turn-item:bg-steer:routine-task-before");
          const routineTaskAfterId = TurnItemId.make("turn-item:bg-steer:routine-task-after");
          const humanTaskBeforePeerId = TurnItemId.make("turn-item:bg-steer:human-task-before");
          const humanTaskAfterPeerId = TurnItemId.make("turn-item:bg-steer:human-task-after");
          const makeCommandItem = (
            id: TurnItemId,
            runId: RunId,
            ordinal: number,
          ): OrchestrationV2TurnItem =>
            ({
              id,
              threadId: botId,
              runId,
              ordinal,
              type: "command_execution",
              status: "completed",
              command: "check.sh",
              startedAt: at(ordinal * 1_000),
              completedAt: at(ordinal * 1_000),
              updatedAt: at(ordinal * 1_000),
            }) as unknown as OrchestrationV2TurnItem;

          const rRoutine = makeRun(runRoutine, 1, routineStarter.id, { status: "completed" });
          const rRoutineWakeBefore = makeRun(
            runRoutineWakeBeforeSteer,
            2,
            routineWakeBeforeMsg.id,
            {
              status: "completed",
              completedAt: at(121_000),
              backgroundContinuationOfRunId: runRoutine,
              backgroundContinuationLaunchItemId: routineTaskBeforeId,
            },
          );
          const rRoutineWakeAfter = makeRun(runRoutineWakeAfterSteer, 3, routineWakeAfterMsg.id, {
            status: "completed",
            completedAt: at(181_000),
            backgroundContinuationOfRunId: runRoutine,
            backgroundContinuationLaunchItemId: routineTaskAfterId,
          });
          const rHuman = makeRun(runHuman, 4, humanStarter.id, { status: "completed" });
          const rDream = makeRun(runDream, 5, dreamStarter.id, { status: "completed" });
          const rDreamWake = makeRun(runDreamWake, 6, dreamWakeMsg.id, {
            status: "completed",
            backgroundContinuationOfRunId: runDream,
          });

          const store = makeMemoryProjectionStore({
            runs: [rRoutine, rRoutineWakeBefore, rRoutineWakeAfter, rHuman, rDream, rDreamWake],
            messages: [
              routineStarter,
              ownerSteer,
              routineWakeBeforeMsg,
              routineWakeBeforeReply,
              routineWakeAfterMsg,
              routineWakeAfterReply,
              humanStarter,
              peerSteer,
              dreamStarter,
              dreamWakeMsg,
            ],
            turnItems: [
              makeUserItem(routineStarter, 1),
              makeCommandItem(routineTaskBeforeId, runRoutine, 2),
              makeUserItem(ownerSteer, 3),
              makeCommandItem(routineTaskAfterId, runRoutine, 4),
              makeAssistantItem(routineWakeBeforeReply, 2),
              makeAssistantItem(routineWakeAfterReply, 2),
              makeUserItem(humanStarter, 1),
              makeCommandItem(humanTaskBeforePeerId, runHuman, 2),
              makeUserItem(peerSteer, 3),
              makeCommandItem(humanTaskAfterPeerId, runHuman, 4),
              makeUserItem(dreamStarter, 1),
            ],
            botConfig: { enabled: true, muteChildren: false },
          });

          // S1: task launched by routine BEFORE owner steered stays private (even if itemId is absent).
          assert.isFalse(
            yield* nukoIsBackgroundSourceHumanOwned(store, botId, {
              runId: runRoutine,
              itemId: routineTaskBeforeId,
            }),
          );
          assert.isFalse(
            yield* nukoIsBackgroundSourceHumanOwned(store, botId, {
              runId: runRoutine,
            }),
          );
          // Task launched AFTER owner steered belongs to the owner.
          assert.isTrue(
            yield* nukoIsBackgroundSourceHumanOwned(store, botId, {
              runId: runRoutine,
              itemId: routineTaskAfterId,
            }),
          );
          // Human-launched task before peer steer stays human; task after peer steer is peer-owned.
          assert.isTrue(
            yield* nukoIsBackgroundSourceHumanOwned(store, botId, {
              runId: runHuman,
              itemId: humanTaskBeforePeerId,
            }),
          );
          assert.isFalse(
            yield* nukoIsBackgroundSourceHumanOwned(store, botId, {
              runId: runHuman,
              itemId: humanTaskAfterPeerId,
            }),
          );

          // Delivery attribution respects launch item boundary on background continuations.
          assert.lengthOf(
            yield* nukoLoadRunHumanReplies(
              store as never,
              botId,
              runRoutineWakeBeforeSteer,
              routineWakeBeforeMsg,
            ),
            0,
          );
          const beforeMessaged = yield* nukoMessaged(
            store as never,
            botId,
            runRoutineWakeBeforeSteer,
            routineWakeBeforeMsg,
          );
          assert.strictEqual(beforeMessaged.nukoBotChain.messagedPriority, null);
          assert.strictEqual(beforeMessaged.nukoBotChain.messagePreview, null);

          const afterReplies = yield* nukoLoadRunHumanReplies(
            store as never,
            botId,
            runRoutineWakeAfterSteer,
            routineWakeAfterMsg,
          );
          assert.lengthOf(afterReplies, 1);
          assert.strictEqual(afterReplies[0]!.text, "Contract email findings ready.");

          // S5: private-wake policy chain (`nukoRunContinuationChain`) ignores background links.
          const dreamPolicyChain = yield* nukoRunContinuationChain(
            store as never,
            botId,
            runDreamWake,
          );
          assert.deepEqual(
            dreamPolicyChain.map((run) => run.id),
            [runDreamWake],
          );

          // S10: owner steer or sync card answer on a list-only routine must NOT leave the
          // resulting human-owned background wake suppressed as messagedListOnly.
          const runListOnly = RunId.make("run:bg-s10:list-only");
          const runListOnlySteerWake = RunId.make("run:bg-s10:steer-wake");
          const runListOnlyCard = RunId.make("run:bg-s10:card");
          const runListOnlyCardWake = RunId.make("run:bg-s10:card-wake");
          const listOnlyStarter = makeMessage(
            MessageId.make("nuko-list-only:routine-wake:heartbeat:1"),
            runListOnly,
            "user",
            "Heartbeat check",
            400_000,
            { createdBy: "agent", creationSource: "server" },
          );
          const listOnlyOwnerSteer = makeMessage(
            MessageId.make("msg:bg-s10:owner-steer"),
            runListOnly,
            "user",
            "Run the contract audit too",
            410_000,
          );
          const listOnlySteerWakeMsg = makeMessage(
            MessageId.make("msg:bg-s10:steer-wake"),
            runListOnlySteerWake,
            "user",
            "Background task completed.",
            420_000,
            { createdBy: "agent", creationSource: "provider" },
          );
          const listOnlySteerWakeReply = makeMessage(
            MessageId.make("msg:bg-s10:steer-wake-reply"),
            runListOnlySteerWake,
            "assistant",
            "Contract audit handout ready.",
            421_000,
          );
          const listOnlyCardStarter = makeMessage(
            MessageId.make("nuko-list-only:routine-wake:heartbeat:2"),
            runListOnlyCard,
            "user",
            "Heartbeat check 2",
            430_000,
            { createdBy: "agent", creationSource: "server" },
          );
          const listOnlyCardWakeMsg = makeMessage(
            MessageId.make("msg:bg-s10:card-wake"),
            runListOnlyCardWake,
            "user",
            "Background task completed.",
            440_000,
            { createdBy: "agent", creationSource: "provider" },
          );
          const listOnlyCardWakeReply = makeMessage(
            MessageId.make("msg:bg-s10:card-wake-reply"),
            runListOnlyCardWake,
            "assistant",
            "Card-triggered background check done.",
            441_000,
          );
          const listOnlySteerTaskId = TurnItemId.make("turn-item:bg-s10:steer-task");
          const listOnlyCardTaskId = TurnItemId.make("turn-item:bg-s10:card-task");
          const s10Store = makeMemoryProjectionStore({
            runs: [
              makeRun(runListOnly, 7, listOnlyStarter.id, { status: "completed" }),
              makeRun(runListOnlySteerWake, 8, listOnlySteerWakeMsg.id, {
                status: "completed",
                completedAt: at(421_000),
                backgroundContinuationOfRunId: runListOnly,
                backgroundContinuationLaunchItemId: listOnlySteerTaskId,
                nukoBotChatOwned: true,
              }),
              makeRun(runListOnlyCard, 9, listOnlyCardStarter.id, { status: "completed" }),
              makeRun(runListOnlyCardWake, 10, listOnlyCardWakeMsg.id, {
                status: "completed",
                completedAt: at(441_000),
                backgroundContinuationOfRunId: runListOnlyCard,
                backgroundContinuationLaunchItemId: listOnlyCardTaskId,
                nukoBotChatOwned: true,
              }),
            ],
            messages: [
              listOnlyStarter,
              listOnlyOwnerSteer,
              listOnlySteerWakeMsg,
              listOnlySteerWakeReply,
              listOnlyCardStarter,
              listOnlyCardWakeMsg,
              listOnlyCardWakeReply,
            ],
            turnItems: [
              makeUserItem(listOnlyStarter, 1),
              makeUserItem(listOnlyOwnerSteer, 2),
              makeCommandItem(listOnlySteerTaskId, runListOnly, 3),
              makeAssistantItem(listOnlySteerWakeReply, 2),
              makeUserItem(listOnlyCardStarter, 1),
              {
                id: TurnItemId.make("turn-item:bg-s10:sync-card"),
                threadId: botId,
                runId: runListOnlyCard,
                ordinal: 2,
                type: "user_input_request",
                status: "completed",
                requestId: "req:bg-s10:card",
                questionAnswer: { approve: "Yes" },
                startedAt: at(431_000),
                completedAt: at(431_000),
                updatedAt: at(431_000),
              } as unknown as OrchestrationV2TurnItem,
              makeCommandItem(listOnlyCardTaskId, runListOnlyCard, 3),
              makeAssistantItem(listOnlyCardWakeReply, 2),
            ],
            botConfig: { enabled: true, muteChildren: false },
          });

          const steerWakeMessaged = yield* nukoMessaged(
            s10Store as never,
            botId,
            runListOnlySteerWake,
            listOnlySteerWakeMsg,
          );
          assert.strictEqual(steerWakeMessaged.nukoBotChain.messagedListOnly, null);
          assert.strictEqual(steerWakeMessaged.nukoBotChain.messagedPriority, "reply");
          assert.strictEqual(
            steerWakeMessaged.nukoBotChain.messagePreview,
            "Contract audit handout ready.",
          );

          assert.isTrue(
            yield* nukoIsBackgroundSourceHumanOwned(s10Store, botId, {
              runId: runListOnlyCard,
              itemId: listOnlyCardTaskId,
            }),
          );
          const cardWakeMessaged = yield* nukoMessaged(
            s10Store as never,
            botId,
            runListOnlyCardWake,
            listOnlyCardWakeMsg,
          );
          assert.strictEqual(cardWakeMessaged.nukoBotChain.messagedListOnly, null);
          assert.strictEqual(cardWakeMessaged.nukoBotChain.messagedPriority, "reply");
          assert.strictEqual(
            cardWakeMessaged.nukoBotChain.messagePreview,
            "Card-triggered background check done.",
          );
        }),
    );
  },
);
