import { assert, it } from "@effect/vitest";
import { EventId, MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { applyNukoBotChainUpdate, type NukoBotChainUpdate } from "@t3tools/contracts/nuko";
import { nukoBotMessageListOnly } from "@t3tools/contracts/nuko/notifications";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  nukoShouldAutoResendUnstartedBotRun,
  nukoShouldHoldQueuedBotRunOnRestart,
  nukoShouldHoldRequeuedSteerOnRestart,
} from "../restartQueuedMessages.ts";
import { buildNukoPushDelivery } from "../push/events.ts";
import { classifyApnsPushResponse } from "../push/service.ts";
import { nukoBotConfigPatch } from "../botChain.ts";
import {
  hasAllOutboxSendDeliveries,
  makeNukoPushOutboxDeliverer,
  makeNukoUserDeliveryProcessor,
  nukoOutboxPushCollapseId,
  nukoStageUserDeliveries,
  pruneConfirmedUserDeliveries,
  stageQuestionUserDelivery,
  turnReplyDeliveryId,
} from "./userDeliveryOutbox.ts";
import {
  botId,
  envId,
  providerInstanceId,
  baseMs,
  at,
  iso,
  makeRun,
  makeMessage,
  makeUserItem,
  makeAssistantItem,
  makeSendToUserItem,
  seedProjectionTables,
  makeMemoryProjectionStore,
} from "./durableBotReplies.testkit.ts";

it.layer(Layer.fresh(SqlitePersistence.layerMemory))(
  "durable Bot replies across server restarts",
  (it) => {
    it.effect(
      "re-delivers an unconfirmed outbox item after simulated server restart with zero duplicates across devices",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs + 60_000);
          const sql = yield* SqlClient.SqlClient;
          const run1 = RunId.make("run:outbox-1");
          const ownerMsg = makeMessage(MessageId.make("msg:j"), run1, "user", "Deploy status?", 0);
          const replyMsg = makeMessage(
            MessageId.make("msg:r"),
            run1,
            "assistant",
            "Deployed v9 cleanly.",
            60_000,
          );
          const r1Running = makeRun(run1, 1, ownerMsg.id, { status: "running", completedAt: null });
          const r1Completed = makeRun(run1, 1, ownerMsg.id, {
            status: "completed",
            completedAt: at(60_000),
          });
          yield* seedProjectionTables(sql, {
            runs: [r1Running],
            messages: [ownerMsg, replyMsg],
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
            messages: [ownerMsg, replyMsg],
            turnItems: [makeUserItem(ownerMsg, 1), makeAssistantItem(replyMsg, 2)],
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
          const ownerMsg = makeMessage(
            MessageId.make("msg:anc-owner"),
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
          const r1 = makeRun(run1, 1, ownerMsg.id, {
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
            messages: [ownerMsg, resumeMsg, replyMsg],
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
            messages: [ownerMsg, resumeMsg, replyMsg],
            turnItems: [makeUserItem(ownerMsg, 1), makeAssistantItem(replyMsg, 2)],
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
      "puts what a Bot finds in a private turn on the owner's list, and alerts only for an ordinary send",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs + 30_000);
          const sql = yield* SqlClient.SqlClient;
          const run = RunId.make("run:watch-finding");
          const wake = makeMessage(MessageId.make("msg:watch"), run, "user", "Watch update.", 0, {
            createdBy: "agent",
            creationSource: "server",
          });
          const running = makeRun(run, 1, wake.id, { status: "running", completedAt: null });
          const deliver = Effect.fnUntraced(function* (output: { readonly listOnly?: true }) {
            const text = "The backup disk is 81% full.";
            const item = {
              ...makeSendToUserItem(TurnItemId.make("item:finding"), run, text, 10_000),
              output: { sentMessage: text, ...output },
            } as ReturnType<typeof makeSendToUserItem>;
            yield* seedProjectionTables(sql, { runs: [running], messages: [wake] });
            yield* nukoStageUserDeliveries(sql, [
              {
                sequence: 1,
                event: {
                  id: EventId.make("ev:finding"),
                  type: "turn-item.updated",
                  threadId: botId,
                  runId: run,
                  providerInstanceId,
                  occurredAt: at(10_000),
                  payload: item,
                },
              } as unknown as OrchestrationV2StoredEvent,
            ]);
            const store = makeMemoryProjectionStore({
              runs: [running],
              messages: [wake],
              turnItems: [makeUserItem(wake, 1), item],
              botConfig: { enabled: true, muteChildren: false },
            });
            const kinds: Array<"alert" | "background"> = [];
            yield* makeNukoUserDeliveryProcessor({
              sql,
              engine: {
                dispatch: (command: {
                  readonly botMessagedAt?: string;
                  readonly nukoBotChain?: NukoBotChainUpdate;
                }) =>
                  Effect.sync(() => {
                    if (command.botMessagedAt !== undefined)
                      store.botConfig = { ...store.botConfig, messagedAt: command.botMessagedAt };
                    if (command.nukoBotChain !== undefined)
                      store.botConfig = applyNukoBotChainUpdate(
                        store.botConfig as never,
                        command.nukoBotChain,
                      ) as unknown as Record<string, unknown>;
                  }),
              } as never,
              projections: store as never,
            }).flush();
            yield* makeNukoPushOutboxDeliverer({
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
            }).flush();
            assert.strictEqual(store.botConfig.messagedAt, iso(10_000));
            assert.strictEqual(store.botConfig.messagePreview, text);
            return { kinds, listOnly: nukoBotMessageListOnly(store.botConfig) };
          });

          assert.deepStrictEqual(yield* deliver({ listOnly: true }), {
            kinds: ["background"],
            listOnly: true,
          });
          assert.deepStrictEqual(yield* deliver({}), { kinds: ["alert"], listOnly: false });
        }),
    );

    it.effect(
      "records an APNs rejection as the delivery's error and never re-pushes an alert the urgent call gave APNs",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs + 30_000);
          const sql = yield* SqlClient.SqlClient;
          const run = RunId.make("run:urgent-apns");
          const wake = makeMessage(MessageId.make("msg:urgent-apns"), run, "user", "Check.", 0, {
            createdBy: "agent",
            creationSource: "server",
          });
          const refused = makeSendToUserItem(
            TurnItemId.make("item:urgent-refused"),
            run,
            "App crashes on Pedir oración.",
            10_000,
            true,
          );
          const pushedByCall = {
            ...makeSendToUserItem(
              TurnItemId.make("item:urgent-pushed"),
              run,
              "Payments are failing.",
              11_000,
              true,
            ),
            output: { sentMessage: "Payments are failing.", urgent: true, pushed: true },
          } as typeof refused;
          const running = makeRun(run, 1, wake.id, { status: "running", completedAt: null });
          yield* seedProjectionTables(sql, { runs: [running], messages: [wake] });
          yield* nukoStageUserDeliveries(
            sql,
            [refused, pushedByCall].map(
              (item, index) =>
                ({
                  sequence: index + 1,
                  event: {
                    id: EventId.make(`ev:${item.id}`),
                    type: "turn-item.updated",
                    threadId: botId,
                    runId: run,
                    providerInstanceId,
                    occurredAt: at(10_000 + index * 1_000),
                    payload: item,
                  },
                }) as unknown as OrchestrationV2StoredEvent,
            ),
          );
          const storeInput: Parameters<typeof makeMemoryProjectionStore>[0] = {
            runs: [running],
            messages: [wake],
            turnItems: [makeUserItem(wake, 1), refused, pushedByCall],
            botConfig: { enabled: true, muteChildren: false },
          };
          const store = makeMemoryProjectionStore(storeInput);
          const processor = makeNukoUserDeliveryProcessor({
            sql,
            engine: { dispatch: () => Effect.void } as never,
            projections: store as never,
          });
          yield* processor.flush();

          const pushed: Array<string> = [];
          let ipadAttempts = 0;
          const deliverer = makeNukoPushOutboxDeliverer({
            sql,
            environmentId: envId,
            projections: store as never,
            buildDelivery: buildNukoPushDelivery,
            listTargets: () =>
              Effect.succeed([
                { token: "iphone-1", registeredAt: baseMs },
                { token: "iphone-2", registeredAt: baseMs },
              ]),
            sendToTarget: (target, delivery) =>
              Effect.sync(() => {
                if (delivery.kind === "alert") pushed.push(delivery.payload.aps.alert.body);
                if (target.token === "iphone-1") {
                  return classifyApnsPushResponse({ status: 403, reason: "InvalidProviderToken" });
                }
                ipadAttempts += 1;
                return ipadAttempts === 1
                  ? ({ status: "retry", retryDelayMs: 0, error: "deadline" } as const)
                  : ({ status: "sent" } as const);
              }),
          });
          yield* deliverer.flush();
          storeInput.lastVisitedAt = at(25_000);
          yield* deliverer.flush();

          assert.deepStrictEqual(pushed, [
            "App crashes on Pedir oración.",
            "App crashes on Pedir oración.",
          ]);
          const rows = yield* sql<{ readonly sourceId: string; readonly lastError: string | null }>`
            SELECT source_id AS "sourceId", last_error AS "lastError"
            FROM nuko_user_delivery_outbox
            WHERE push_delivered_at IS NOT NULL
            ORDER BY source_id
          `;
          assert.deepStrictEqual(rows, [
            { sourceId: "item:urgent-pushed", lastError: null },
            {
              sourceId: "item:urgent-refused",
              lastError: "apns_rejected: 403 InvalidProviderToken",
            },
          ]);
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
  },
);
