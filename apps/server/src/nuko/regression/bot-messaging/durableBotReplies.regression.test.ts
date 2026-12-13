/**
 * Protected regression tests: a Bot's reply to its owner is attributed to the right turn,
 * delivered once across restarts, and private wakes stay out of the owner's chat.
 */
import { assert, it } from "@effect/vitest";
import {
  applyNukoBotChainUpdate,
  EventId,
  MessageId,
  type NukoBotChainUpdate,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { readNukoChatRunIds } from "../../nukoChatRunIds.ts";
import { buildNukoPushDelivery } from "../../push/events.ts";
import {
  nukoLoadRunHumanReplies,
  nukoMessaged,
  nukoRunContinuationChain,
} from "../../notifications/messagedKind.ts";
import {
  makeNukoPushOutboxDeliverer,
  makeNukoUserDeliveryProcessor,
  nukoStageUserDeliveries,
  turnReplyDeliveryId,
} from "../../notifications/userDeliveryOutbox.ts";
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
} from "../../notifications/durableBotReplies.testkit.ts";

it.layer(Layer.fresh(SqlitePersistence.layerMemory))(
  "durable Bot replies across server restarts",
  (it) => {
    // Regression for #678: https://github.com/nuko-nova-dynamics/nuko/pull/678
    it.effect(
      "#678 keeps the owner relay in chat history and delivers the requesting Bot's answer to Home",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const runId = RunId.make("relay");
          const incoming = makeMessage(
            MessageId.make("nuko-bot-reply:owner:source:recipient"),
            runId,
            "user",
            "Peer details",
            0,
            {
              createdBy: "agent",
              creationSource: "server",
              senderThreadId: ThreadId.make("peer"),
            },
          );
          const final = makeMessage(
            MessageId.make("final"),
            runId,
            "assistant",
            "Use the emailed PDF.",
            100,
          );
          const run = makeRun(runId, 1, incoming.id);
          const messages = [incoming, final];
          yield* seedProjectionTables(sql, {
            runs: [{ ...run, status: "running", completedAt: null }],
            messages,
          });
          assert.deepStrictEqual(yield* readNukoChatRunIds(sql, botId, [runId]), [runId]);
          yield* nukoStageUserDeliveries(sql, [
            {
              event: { type: "run.updated", threadId: botId, payload: run },
            } as unknown as OrchestrationV2StoredEvent,
          ]);
          const store = makeMemoryProjectionStore({
            runs: [run],
            messages,
            turnItems: [makeUserItem(incoming, 1), makeAssistantItem(final, 2)],
            botConfig: { enabled: true, muteChildren: false },
          });
          const updates: NukoBotChainUpdate[] = [];
          const engine = {
            dispatch: (command: { nukoBotChain: NukoBotChainUpdate }) =>
              Effect.sync(() => updates.push(command.nukoBotChain)),
          };
          yield* makeNukoUserDeliveryProcessor({
            sql,
            engine: engine as never,
            projections: store as never,
          }).flush();
          assert.strictEqual(updates[0]?.messagePreview, final.text);
          assert.strictEqual(updates[0]?.messagedPriority, "reply");
          assert.strictEqual(updates[1]?.chatLine?.text, final.text);
        }),
    );

    // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
    it.effect(
      "#563 preserves Alex attribution on a restart-continued Bot turn and delivers its final reply exactly once",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs + 300_000);
          const sql = yield* SqlClient.SqlClient;
          const run1 = RunId.make("run:1");
          const run2 = RunId.make("run:2");
          const ownerMsg = makeMessage(
            MessageId.make("msg:alex-1"),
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
          const r1 = makeRun(run1, 1, ownerMsg.id, { status: "cancelled" });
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
            messages: [ownerMsg, resumeMsg, finalReply],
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
            messages: [ownerMsg, resumeMsg, finalReply],
            turnItems: [
              makeUserItem(ownerMsg, 1),
              makeUserItem(resumeMsg, 1),
              makeAssistantItem(finalReply, 2),
            ],
            botConfig: { enabled: true, muteChildren: false },
          });

          // 3. Human reply loader & messaged attribution inherit Alex's original message across restart.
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

    // Regression for #655: https://github.com/nuko-nova-dynamics/nuko/pull/655
    it.effect(
      "#655 keeps background-task wakes and settled-turn cancelled-work restart notices private while delivering send_to_user and interrupted-turn restarts",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const runHuman = RunId.make("run:bg-vis:human");
          const runHumanWake = RunId.make("run:bg-vis:human-wake");
          const runInterruptedRestart = RunId.make("run:bg-vis:interrupted-restart");
          const runSettledRestartFlagged = RunId.make("run:bg-vis:settled-restart-flagged");
          const runSettledRestartLegacy = RunId.make("run:bg-vis:settled-restart-legacy");
          const runRoutine = RunId.make("run:bg-vis:routine");
          const runRoutineWake = RunId.make("run:bg-vis:routine-wake");
          const runDream = RunId.make("run:bg-vis:dream");
          const runDreamWake = RunId.make("run:bg-vis:dream-wake");

          const ownerMsg = makeMessage(
            MessageId.make("msg:bg-vis:alex"),
            runHuman,
            "user",
            "Test ACE Music on my laptop",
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
          const humanWakeClosingNote = makeMessage(
            MessageId.make("msg:bg-vis:human-wake-reply"),
            runHumanWake,
            "assistant",
            "ACE Music works on Alex's laptop, and I've told him.",
            120_000,
          );
          const interruptedRestartMsg = {
            ...makeMessage(
              MessageId.make(`message:restart-continuation:${runHuman}`),
              runInterruptedRestart,
              "user",
              "Continue where you left off. Your last turn was cut short.",
              130_000,
              { createdBy: "agent", creationSource: "server" },
            ),
            notification: {
              source: { kind: "system" as const },
              outcome: "updated" as const,
              summary: "T3 Code restarted and resumed this turn",
            },
          };
          const interruptedRestartReply = makeMessage(
            MessageId.make("msg:bg-vis:interrupted-restart-reply"),
            runInterruptedRestart,
            "assistant",
            "Finished answering your question after restart.",
            135_000,
          );
          const settledRestartFlaggedMsg = {
            ...makeMessage(
              MessageId.make(`message:restart-continuation:${runInterruptedRestart}`),
              runSettledRestartFlagged,
              "user",
              "Note: the T3 server restarted, and this background work was cancelled before it finished.",
              140_000,
              { createdBy: "agent", creationSource: "server" },
            ),
            notification: {
              source: { kind: "system" as const },
              outcome: "updated" as const,
              summary: "T3 Code restarted and stopped background work",
            },
          };
          const settledRestartFlaggedReply = makeMessage(
            MessageId.make("msg:bg-vis:settled-restart-flagged-reply"),
            runSettledRestartFlagged,
            "assistant",
            "I'd already told Alex it was installing, so I'm not sending a separate message.",
            145_000,
          );
          const settledRestartLegacyMsg = {
            ...makeMessage(
              MessageId.make(`message:restart-continuation:${runSettledRestartFlagged}`),
              runSettledRestartLegacy,
              "user",
              "Note: the T3 server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:\n- subagent: Continue where you left off. (id a1)",
              150_000,
              { createdBy: "agent", creationSource: "server" },
            ),
            notification: {
              source: { kind: "system" as const },
              outcome: "updated" as const,
              summary: "T3 Code restarted and stopped background work",
            },
          };
          const settledRestartLegacyReply = makeMessage(
            MessageId.make("msg:bg-vis:settled-restart-legacy-reply"),
            runSettledRestartLegacy,
            "assistant",
            "Legacy pre-fix cancelled-work closing note about Alex.",
            155_000,
          );
          const routineMsg = makeMessage(
            MessageId.make("routine-wake:sentry:1"),
            runRoutine,
            "user",
            "Routine Example Church Sentry watch needs attention",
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
          const dreamStarter = makeMessage(
            MessageId.make("nuko-list-only:routine-wake:dream:1"),
            runDream,
            "user",
            "Nightly dream",
            310_000,
            { createdBy: "agent", creationSource: "server" },
          );
          const dreamWakeMsg = makeMessage(
            MessageId.make("msg:bg-vis:dream-wake"),
            runDreamWake,
            "user",
            "Background task completed.",
            320_000,
            { createdBy: "agent", creationSource: "provider" },
          );

          const rHuman = makeRun(runHuman, 1, ownerMsg.id, { status: "completed" });
          const rHumanWake = makeRun(runHumanWake, 2, humanWakeMsg.id, {
            status: "completed",
            completedAt: at(120_000),
            backgroundContinuationOfRunId: runHuman,
            nukoBotChatOwned: true,
          });
          const rInterruptedRestart = makeRun(runInterruptedRestart, 3, interruptedRestartMsg.id, {
            status: "completed",
            completedAt: at(135_000),
            restartContinuationOfRunId: runHuman,
          });
          const rSettledRestartFlagged = makeRun(
            runSettledRestartFlagged,
            4,
            settledRestartFlaggedMsg.id,
            {
              status: "completed",
              completedAt: at(145_000),
              restartContinuationOfRunId: runInterruptedRestart,
              restartBackgroundWorkOnly: true,
            },
          );
          const rSettledRestartLegacy = makeRun(
            runSettledRestartLegacy,
            5,
            settledRestartLegacyMsg.id,
            {
              status: "completed",
              completedAt: at(155_000),
              restartContinuationOfRunId: runHuman,
            },
          );
          const rRoutine = makeRun(runRoutine, 6, routineMsg.id, { status: "completed" });
          const rRoutineWake = makeRun(runRoutineWake, 7, routineWakeMsg.id, {
            status: "completed",
            completedAt: at(300_000),
            backgroundContinuationOfRunId: runRoutine,
          });
          const rDream = makeRun(runDream, 8, dreamStarter.id, { status: "completed" });
          const rDreamWake = makeRun(runDreamWake, 9, dreamWakeMsg.id, {
            status: "completed",
            backgroundContinuationOfRunId: runDream,
          });

          yield* seedProjectionTables(sql, {
            runs: [
              rHuman,
              rHumanWake,
              rInterruptedRestart,
              rSettledRestartFlagged,
              rSettledRestartLegacy,
              rRoutine,
              rRoutineWake,
            ],
            messages: [
              ownerMsg,
              humanWakeMsg,
              humanWakeClosingNote,
              interruptedRestartMsg,
              interruptedRestartReply,
              settledRestartFlaggedMsg,
              settledRestartFlaggedReply,
              settledRestartLegacyMsg,
              settledRestartLegacyReply,
              routineMsg,
              routineWakeMsg,
              routineWakeReply,
            ],
          });

          const chatRuns = yield* readNukoChatRunIds(sql, botId, [
            runHuman,
            runHumanWake,
            runInterruptedRestart,
            runSettledRestartFlagged,
            runSettledRestartLegacy,
            runRoutine,
            runRoutineWake,
          ]);
          assert.sameMembers([...chatRuns], [runHuman, runInterruptedRestart]);

          const store = makeMemoryProjectionStore({
            runs: [
              rHuman,
              rHumanWake,
              rInterruptedRestart,
              rSettledRestartFlagged,
              rSettledRestartLegacy,
              rRoutine,
              rRoutineWake,
              rDream,
              rDreamWake,
            ],
            messages: [
              ownerMsg,
              humanWakeMsg,
              humanWakeClosingNote,
              interruptedRestartMsg,
              interruptedRestartReply,
              settledRestartFlaggedMsg,
              settledRestartFlaggedReply,
              settledRestartLegacyMsg,
              settledRestartLegacyReply,
              routineMsg,
              routineWakeMsg,
              routineWakeReply,
              dreamStarter,
              dreamWakeMsg,
            ],
            turnItems: [
              makeUserItem(ownerMsg, 1),
              {
                id: TurnItemId.make("turn-item:bg-vis:human-notice"),
                threadId: botId,
                runId: runHumanWake,
                ordinal: 1,
                type: "notification",
                status: "completed",
                source: { kind: "command" },
                outcome: "completed",
                summary: 'Command "ACE test" finished',
                startedAt: at(60_000),
                completedAt: at(60_000),
                updatedAt: at(60_000),
              } as unknown as OrchestrationV2TurnItem,
              makeSendToUserItem(
                TurnItemId.make("turn-item:bg-vis:send-to-user"),
                runHumanWake,
                "ACE Music works on your laptop.",
                110_000,
              ),
              makeAssistantItem(humanWakeClosingNote, 3),
              makeAssistantItem(interruptedRestartReply, 2),
              makeAssistantItem(settledRestartFlaggedReply, 2),
              makeAssistantItem(settledRestartLegacyReply, 2),
              makeUserItem(routineMsg, 1),
              makeAssistantItem(routineWakeReply, 2),
              makeUserItem(dreamStarter, 1),
            ],
            botConfig: { enabled: true, muteChildren: false },
          });

          // Background wake from a human turn stays private: closing note is NOT a human reply,
          // and `nukoMessaged` previews only what the Bot explicitly sent via `send_to_user`.
          assert.lengthOf(
            yield* nukoLoadRunHumanReplies(store as never, botId, runHumanWake, humanWakeMsg),
            0,
          );
          const bgWakeMessaged = yield* nukoMessaged(
            store as never,
            botId,
            runHumanWake,
            humanWakeMsg,
          );
          assert.strictEqual(bgWakeMessaged.nukoBotChain.messagedPriority, null);
          assert.strictEqual(
            bgWakeMessaged.nukoBotChain.messagePreview,
            "ACE Music works on your laptop.",
          );

          // Interrupted mid-turn restart continues Alex's turn and delivers its reply.
          const resumedReplies = yield* nukoLoadRunHumanReplies(
            store as never,
            botId,
            runInterruptedRestart,
            interruptedRestartMsg,
          );
          assert.lengthOf(resumedReplies, 1);
          assert.strictEqual(
            resumedReplies[0]!.text,
            "Finished answering your question after restart.",
          );
          const resumedMessaged = yield* nukoMessaged(
            store as never,
            botId,
            runInterruptedRestart,
            interruptedRestartMsg,
          );
          assert.strictEqual(resumedMessaged.nukoBotChain.messagedPriority, "reply");

          // Settled-turn cancelled-background-work restart notices (both flagged and legacy) stay private.
          assert.lengthOf(
            yield* nukoLoadRunHumanReplies(
              store as never,
              botId,
              runSettledRestartFlagged,
              settledRestartFlaggedMsg,
            ),
            0,
          );
          assert.strictEqual(
            (yield* nukoMessaged(
              store as never,
              botId,
              runSettledRestartFlagged,
              settledRestartFlaggedMsg,
            )).nukoBotChain.messagePreview,
            null,
          );
          assert.lengthOf(
            yield* nukoLoadRunHumanReplies(
              store as never,
              botId,
              runSettledRestartLegacy,
              settledRestartLegacyMsg,
            ),
            0,
          );
          assert.strictEqual(
            (yield* nukoMessaged(
              store as never,
              botId,
              runSettledRestartLegacy,
              settledRestartLegacyMsg,
            )).nukoBotChain.messagePreview,
            null,
          );

          // Routine wake and dream policy chain remain private and detached from background links.
          assert.lengthOf(
            yield* nukoLoadRunHumanReplies(store as never, botId, runRoutineWake, routineWakeMsg),
            0,
          );
          const dreamPolicyChain = yield* nukoRunContinuationChain(
            store as never,
            botId,
            runDreamWake,
          );
          assert.deepEqual(
            dreamPolicyChain.map((run) => run.id),
            [runDreamWake],
          );
        }),
    );
  },
);
