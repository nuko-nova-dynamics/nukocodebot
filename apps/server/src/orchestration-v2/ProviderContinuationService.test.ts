import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2Notification,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread-provider-continuation");
const providerThreadId = ProviderThreadId.make("provider-thread-continuation");
const driver = ProviderDriverKind.make("continuation-test");
const parentRunId = RunId.make("run-provider-continuation-parent");
const delegatedMessageId = MessageId.make("message-provider-continuation-delegated");
const projection = {
  thread: { archivedAt: null, deletedAt: null },
  messages: [],
} as unknown as OrchestrationV2ThreadProjection;

const request = (
  dispatchIfCurrent?: ProviderContinuationRequests.ProviderContinuationRequest["dispatchIfCurrent"],
  detail: string | null = null,
): ProviderContinuationRequests.ProviderContinuationRequest => ({
  threadId,
  providerThreadId,
  driver,
  detail,
  ...(dispatchIfCurrent === undefined ? {} : { dispatchIfCurrent }),
});

const delegatedProjection = (disposition: "open" | "stopped" | "disposed" = "open") =>
  ({
    ...projection,
    runs: [
      {
        id: parentRunId,
        delegatedCompletion: {
          disposition,
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: delegatedMessageId,
            taskIds: ["node-provider-continuation-first", "node-provider-continuation-second"],
          },
        },
      },
    ],
  }) as unknown as OrchestrationV2ThreadProjection;

const makeGuard = Effect.fnUntraced(function* (completed?: Deferred.Deferred<void>) {
  const generation = yield* Ref.make(0);
  const permit = yield* Semaphore.make(1);
  const capture = Effect.gen(function* () {
    const captured = yield* Ref.updateAndGet(generation, (value) => value + 1);
    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      permit
        .withPermit(
          Effect.gen(function* () {
            if ((yield* Ref.get(generation)) !== captured) return Option.none();
            return Option.some(yield* effect);
          }),
        )
        .pipe(
          completed === undefined
            ? (effect) => effect
            : Effect.ensuring(Deferred.succeed(completed, undefined)),
        );
  });
  return {
    capture,
    invalidate: permit.withPermit(Ref.update(generation, (value) => value + 1)),
  };
});

function layerTest(input: {
  readonly dispatched: Queue.Queue<unknown>;
  readonly getThreadRecords: () => Effect.Effect<OrchestrationV2ThreadProjection>;
  readonly beforeDispatch?: (threadId: ThreadId) => Effect.Effect<void>;
}) {
  const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadRecords: input.getThreadRecords,
    dispatch: (command) =>
      (
        ("threadId" in command ? input.beforeDispatch?.(command.threadId) : undefined) ??
        Effect.void
      ).pipe(Effect.andThen(Queue.offer(input.dispatched, command)), Effect.as({} as never)),
  });
  const layerWorker = ProviderContinuationService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
    ),
  );
  return Layer.merge(ProviderContinuationRequests.layer, layerWorker);
}

describe("ProviderContinuationService", () => {
  it.effect("recovers an unaccepted persisted steer using the same delivery identity", () =>
    Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const original = delegatedProjection();
      const interruptedRunId = RunId.make("interrupted-mailbox-run");
      const recovered = {
        ...original,
        runs: [
          ...original.runs,
          {
            id: interruptedRunId,
            status: "interrupted",
            userMessageId: MessageId.make("original-user-input"),
          },
        ],
        messages: [
          {
            id: delegatedMessageId,
            runId: interruptedRunId,
            delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
        });
        const command = (yield* Queue.take(dispatched)) as {
          messageId: MessageId;
          delegatedCompletion: { generation: number; taskIds: readonly string[] };
        };
        assert.equal(command.messageId, delegatedMessageId);
        assert.equal(command.delegatedCompletion.generation, 1);
        assert.equal(command.delegatedCompletion.taskIds.length, 2);
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(recovered) }),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect("delivers a message_text wake as a real prompt, not a buffered wake", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "Delegated task completed.",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Monitor updated",
          },
          delivery: "message_text",
        });
        const command = (yield* Queue.take(dispatched)) as {
          readonly creationSource: string;
          readonly text: string;
          readonly notification: OrchestrationV2Notification;
        };
        assert.notEqual(command.creationSource, "provider");
        assert.equal(command.creationSource, "server");
        assert.equal(command.text, "Delegated task completed.");
        assert.deepEqual(command.notification, {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Monitor updated",
        });
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(projection) }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("dispatches a current delegated completion as one server-owned queued message", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        const command = (yield* Queue.take(dispatched)) as {
          readonly createdBy: string;
          readonly creationSource: string;
          readonly delegatedCompletion: {
            readonly generation: number;
            readonly parentRunId: RunId;
            readonly taskIds: ReadonlyArray<string>;
          };
          readonly dispatchMode: { readonly type: string };
          readonly messageId: MessageId;
          readonly text: string;
        };
        assert.equal(command.createdBy, "agent");
        assert.equal(command.creationSource, "server");
        assert.deepEqual(command.dispatchMode, { type: "queue_after_active" });
        assert.equal(command.messageId, delegatedMessageId);
        assert.equal(command.delegatedCompletion.parentRunId, parentRunId);
        assert.equal(command.delegatedCompletion.generation, 1);
        assert.deepEqual(command.delegatedCompletion.taskIds, [
          "node-provider-continuation-first",
          "node-provider-continuation-second",
        ]);
        assert.include(command.text, "task_status");
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () => Effect.succeed(delegatedProjection()),
          }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect(
    "a project-disabled instance refuses a delegated-completion wake exactly once, disposes it, and never retries",
    () => {
      return Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const cleared = yield* Ref.make(false);
        const disposed = yield* Queue.unbounded<unknown>();
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(delegatedProjection()),
          dispatch: (command) => {
            if ((command as { type: string }).type === "message.dispatch") {
              return Ref.update(attempts, (count) => count + 1).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                      projectId: ProjectId.make("project-provider-continuation-disabled"),
                      instanceId: ProviderInstanceId.make(
                        "instance-provider-continuation-disabled",
                      ),
                    }) as never,
                  ),
                ),
              );
            }
            return Queue.offer(disposed, command).pipe(Effect.as({} as never));
          },
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            threadId,
            providerThreadId,
            driver,
            detail: null,
            delivery: "message_text",
            clearIfCurrent: () => Ref.set(cleared, true),
            delegatedCompletion: {
              parentRunId,
              generation: 1,
              messageId: delegatedMessageId,
            },
          });
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 1);
          assert.isTrue(yield* Ref.get(cleared));

          const dispositions = (yield* Queue.takeAll(disposed)) as ReadonlyArray<{
            type: string;
            taskId: string;
          }>;
          assert.deepEqual(
            dispositions.map((command) => command.taskId),
            ["node-provider-continuation-first", "node-provider-continuation-second"],
          );
          for (const command of dispositions) {
            assert.equal(command.type, "delegated_task.completion-delivery.dispose");
          }

          yield* TestClock.adjust("1 hour");
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 1);
          assert.equal(yield* Queue.size(disposed), 0);
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "clears a sticky continuation offer when a non-delegated wake dispatch fails generically",
    () => {
      return Effect.gen(function* () {
        const cleared = yield* Deferred.make<void>();
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(projection),
          dispatch: (command) =>
            Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: CommandId.make(String(command.commandId)),
                commandType: command.type,
                cause: new Error("SQLITE_FULL: database or disk is full"),
              }),
            ),
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            ...request(),
            clearIfCurrent: () => Deferred.succeed(cleared, undefined),
          });
          yield* Deferred.await(cleared);
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "drops stopped and disposed delegated completions instead of reviving them after recovery",
    () => {
      return Effect.gen(function* () {
        for (const disposition of ["stopped", "disposed"] as const) {
          const dispatched = yield* Queue.unbounded<unknown>();
          yield* Effect.gen(function* () {
            const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
            yield* requests.offer({
              threadId,
              providerThreadId,
              driver,
              detail: null,
              delivery: "message_text",
              delegatedCompletion: {
                parentRunId,
                generation: 1,
                messageId: delegatedMessageId,
              },
            });
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
          }).pipe(
            Effect.provide(
              layerTest({
                dispatched,
                getThreadRecords: () => Effect.succeed(delegatedProjection(disposition)),
              }),
            ),
            Effect.scoped,
          );
        }
      });
    },
  );

  it.effect("does not redispatch a persisted delegated completion message during recovery", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () =>
              Effect.succeed({
                ...delegatedProjection(),
                messages: [{ id: delegatedMessageId }],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("does not revive an old request when a later generation is current", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const firstProjectionEntered = yield* Deferred.make<void>();
      const releaseFirstProjection = yield* Deferred.make<void>();
      let projectionCalls = 0;
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const guard = yield* makeGuard();
        const first = yield* guard.capture;
        yield* requests.offer(request(first, "A"));
        yield* Deferred.await(firstProjectionEntered);
        const second = yield* guard.capture;
        yield* requests.offer(request(second, "B"));
        yield* Deferred.succeed(releaseFirstProjection, undefined);
        const command = yield* Queue.take(dispatched);
        assert.equal((command as { readonly text?: unknown }).text, "B");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () => {
              projectionCalls += 1;
              return projectionCalls === 1
                ? Deferred.succeed(firstProjectionEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseFirstProjection)),
                    Effect.as(projection),
                  )
                : Effect.succeed(projection);
            },
          }),
        ),
        Effect.scoped,
      );
    });
  });
  it.effect(
    "a wake held by another thread's parent lock does not delay other threads' wakes",
    () => {
      return Effect.gen(function* () {
        const dispatched = yield* Queue.unbounded<unknown>();
        const blockedChildId = ThreadId.make("thread-provider-continuation-blocked-child");
        const dispatchedAt = new Map<ThreadId, number>();
        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({ ...request(), threadId: blockedChildId });
          yield* requests.offer(request());
          yield* TestClock.adjust("10 minutes");
          yield* Queue.take(dispatched);
          yield* Queue.take(dispatched);
          assert.equal(dispatchedAt.get(blockedChildId), 10 * 60 * 1000);
          assert.equal(dispatchedAt.get(threadId), 0);
        }).pipe(
          Effect.provide(
            layerTest({
              dispatched,
              getThreadRecords: () => Effect.succeed(projection),
              // Models the child's message intake waiting on its coordinator's dispatch lock.
              beforeDispatch: (dispatchThreadId) =>
                (dispatchThreadId === blockedChildId
                  ? Effect.sleep("10 minutes")
                  : Effect.void
                ).pipe(
                  Effect.andThen(Clock.currentTimeMillis),
                  Effect.map((now) => void dispatchedAt.set(dispatchThreadId, now)),
                ),
            }),
          ),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "forwards backgroundContinuationOfRunId and falls back to projection subagents by childThreadId",
    () => {
      return Effect.gen(function* () {
        const dispatched = yield* Queue.unbounded<unknown>();
        const childThreadId = ThreadId.make("thread-subagent-child-1");
        const directParentRunId = RunId.make("run-direct-parent");
        const subagentParentRunId = RunId.make("run-subagent-parent");
        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            ...request(),
            backgroundContinuationOfRunId: directParentRunId,
          });
          const directCmd = (yield* Queue.take(dispatched)) as {
            readonly backgroundContinuationOfRunId?: RunId;
          };
          assert.equal(directCmd.backgroundContinuationOfRunId, directParentRunId);

          yield* requests.offer({
            ...request(),
            notification: {
              source: { kind: "subagent", childThreadId },
              outcome: "completed",
              summary: 'Subagent "Email sweep" finished',
            },
          });
          const fallbackCmd = (yield* Queue.take(dispatched)) as {
            readonly backgroundContinuationOfRunId?: RunId;
          };
          assert.equal(fallbackCmd.backgroundContinuationOfRunId, subagentParentRunId);
        }).pipe(
          Effect.provide(
            layerTest({
              dispatched,
              getThreadRecords: () =>
                Effect.succeed({
                  ...projection,
                  subagents: [
                    {
                      childThreadId,
                      runId: subagentParentRunId,
                    },
                  ] as unknown as OrchestrationV2ThreadProjection["subagents"],
                }),
            }),
          ),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "gates Bot background continuation ownership at launch time and preserves multi-human-turn batches",
    () =>
      Effect.gen(function* () {
        const dispatched = yield* Queue.unbounded<unknown>();
        const now = DateTime.makeUnsafe("2026-12-11T02:00:00.000Z");
        const runRoutineSteered = RunId.make("run-bot-routine-steered");
        const runHuman1 = RunId.make("run-bot-human-1");
        const runHuman2 = RunId.make("run-bot-human-2");

        const routineMsgId = MessageId.make("routine-wake:sentry:1");
        const steerMsgId = MessageId.make("msg-bot-owner-steer");
        const human1MsgId = MessageId.make("msg-bot-human-1");
        const human2MsgId = MessageId.make("msg-bot-human-2");

        const routineTaskBeforeSteer = TurnItemId.make("item-routine-task-before-steer");
        const routineTaskAfterSteer = TurnItemId.make("item-routine-task-after-steer");
        const human1Task = TurnItemId.make("item-human-1-task");
        const human2Task = TurnItemId.make("item-human-2-task");

        const botProjection = {
          ...projection,
          thread: {
            ...projection.thread,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            botConfig: { enabled: true },
          },
          runs: [
            { id: runRoutineSteered, userMessageId: routineMsgId },
            { id: runHuman1, userMessageId: human1MsgId },
            { id: runHuman2, userMessageId: human2MsgId },
          ],
          messages: [
            {
              id: routineMsgId,
              runId: runRoutineSteered,
              role: "user",
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
            },
            {
              id: steerMsgId,
              runId: runRoutineSteered,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
            },
            {
              id: human1MsgId,
              runId: runHuman1,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
            },
            {
              id: human2MsgId,
              runId: runHuman2,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("item-routine-start"),
              runId: runRoutineSteered,
              ordinal: 1,
              type: "user_message",
              status: "completed",
              messageId: routineMsgId,
              createdBy: "agent",
            },
            {
              id: routineTaskBeforeSteer,
              runId: runRoutineSteered,
              ordinal: 2,
              type: "command_execution",
              status: "completed",
            },
            {
              id: TurnItemId.make("item-owner-steer"),
              runId: runRoutineSteered,
              ordinal: 3,
              type: "user_message",
              status: "completed",
              messageId: steerMsgId,
              createdBy: "user",
            },
            {
              id: routineTaskAfterSteer,
              runId: runRoutineSteered,
              ordinal: 4,
              type: "command_execution",
              status: "completed",
            },
            {
              id: TurnItemId.make("item-human-1-start"),
              runId: runHuman1,
              ordinal: 1,
              type: "user_message",
              status: "completed",
              messageId: human1MsgId,
              createdBy: "user",
            },
            {
              id: human1Task,
              runId: runHuman1,
              ordinal: 2,
              type: "dynamic_tool",
              status: "completed",
            },
            {
              id: TurnItemId.make("item-human-2-start"),
              runId: runHuman2,
              ordinal: 1,
              type: "user_message",
              status: "completed",
              messageId: human2MsgId,
              createdBy: "user",
            },
            {
              id: human2Task,
              runId: runHuman2,
              ordinal: 2,
              type: "dynamic_tool",
              status: "completed",
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;

          // Bot background wakes stay private (never set nukoBotChatOwned) while keeping unambiguous
          // launch lineage when every completion came from the same run.
          yield* requests.offer({
            ...request(),
            backgroundContinuationOfRunId: runRoutineSteered,
            backgroundContinuationSources: [
              { runId: runRoutineSteered, itemId: routineTaskBeforeSteer },
            ],
          });
          const beforeSteerCmd = (yield* Queue.take(dispatched)) as {
            readonly backgroundContinuationOfRunId?: RunId;
            readonly backgroundContinuationLaunchItemId?: TurnItemId;
            readonly nukoBotChatOwned?: true;
          };
          assert.equal(beforeSteerCmd.backgroundContinuationOfRunId, runRoutineSteered);
          assert.equal(beforeSteerCmd.backgroundContinuationLaunchItemId, routineTaskBeforeSteer);
          assert.equal(beforeSteerCmd.nukoBotChatOwned, undefined);

          // Task launched after owner steered also stays private (no nukoBotChatOwned promotion).
          yield* requests.offer({
            ...request(),
            backgroundContinuationOfRunId: runRoutineSteered,
            backgroundContinuationSources: [
              { runId: runRoutineSteered, itemId: routineTaskAfterSteer },
            ],
          });
          const steeredCmd = (yield* Queue.take(dispatched)) as {
            readonly backgroundContinuationOfRunId?: RunId;
            readonly backgroundContinuationLaunchItemId?: TurnItemId;
            readonly nukoBotChatOwned?: true;
          };
          assert.equal(steeredCmd.backgroundContinuationOfRunId, runRoutineSteered);
          assert.equal(steeredCmd.backgroundContinuationLaunchItemId, routineTaskAfterSteer);
          assert.equal(steeredCmd.nukoBotChatOwned, undefined);

          // Batched completions across different runs drop ambiguous run lineage and stay private.
          yield* requests.offer({
            ...request(),
            backgroundContinuationSources: [
              { runId: runHuman1, itemId: human1Task },
              { runId: runHuman2, itemId: human2Task },
            ],
          });
          const multiHumanCmd = (yield* Queue.take(dispatched)) as {
            readonly backgroundContinuationOfRunId?: RunId;
            readonly backgroundContinuationLaunchItemId?: TurnItemId;
            readonly nukoBotChatOwned?: true;
          };
          assert.equal(multiHumanCmd.backgroundContinuationOfRunId, undefined);
          assert.equal(multiHumanCmd.backgroundContinuationLaunchItemId, undefined);
          assert.equal(multiHumanCmd.nukoBotChatOwned, undefined);

          // Mixing a human source and a routine source likewise drops ambiguous lineage and stays private.
          yield* requests.offer({
            ...request(),
            backgroundContinuationSources: [
              { runId: runHuman1, itemId: human1Task },
              { runId: runRoutineSteered, itemId: routineTaskBeforeSteer },
            ],
          });
          const mixedCmd = (yield* Queue.take(dispatched)) as {
            readonly backgroundContinuationOfRunId?: RunId;
            readonly nukoBotChatOwned?: true;
          };
          assert.equal(mixedCmd.backgroundContinuationOfRunId, undefined);
          assert.equal(mixedCmd.nukoBotChatOwned, undefined);
        }).pipe(
          Effect.provide(
            layerTest({
              dispatched,
              getThreadRecords: () => Effect.succeed(botProjection),
            }),
          ),
          Effect.scoped,
        );
      }),
  );
});
