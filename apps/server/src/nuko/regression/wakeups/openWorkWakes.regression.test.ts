import * as SlowClock from "../../../../testkit/slowClock.ts";
/**
 * Protected regression tests: open work follows a worker past its turn's end and wakes the right Bot about a reported PR.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, beforeEach, it } from "@effect/vitest";
import {
  EventId,
  GitRefName,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as GitManager from "../../../git/GitManager.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as PullRequestSyncReactor from "../../../orchestration-v2/PullRequestSyncReactor.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import { ensureBotWakeBatch, makeBotWakeBatch } from "../../botWakeBatch.ts";
import { makeOpenWorkStore } from "../../openWork/openWorkStore.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import {
  bot,
  other,
  worker,
  botRun,
  workerRun,
  MINUTE,
  START,
  iso,
  type Shell,
  world,
  sendMessage,
  settled,
  openWorkOf,
  provideSql,
  prProjection,
} from "../../openWork/OpenWorkService.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

// Regression for #40
it.effect(
  "#40 keeps a local worker running while background work holds it and reopens if it runs again",
  () =>
    Effect.gen(function* () {
      const w = world();
      yield* TestClock.setTime(START);
      const later = RunId.make("run-worker-2");
      const resumed = RunId.make("run-worker-3");
      const shell = w.shells.get(worker)! as Shell & { pendingBackgroundTasks?: unknown };
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
          shell.activeRunId = null;
          shell.pendingBackgroundTasks = [{ taskId: "agent-1", kind: "subagent" }];
          yield* service.onMilestone(settled(worker, workerRun));
          yield* service.reconcile;
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");

          shell.pendingBackgroundTasks = [];
          w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "completed" });
          yield* service.onMilestone(settled(worker, later));
          const [item] = openWorkOf(w.shells.get(bot));
          assert.deepStrictEqual([item?.state, item?.outcome], ["ended", "completed"]);

          w.runs.set(`${worker}:${resumed}`, { ordinal: 3, status: "running" });
          shell.activeRunId = resumed;
          yield* service.reconcile;
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
        }),
      );
    }).pipe(provideSql),
);

// Regression for #374
it.effect.each(["merged", "relinked"] as const)(
  "#374 wakes the reporting owner when the worker PR is %s after its final settled refresh",
  (scenario) =>
    Effect.gen(function* () {
      const replaced = scenario === "relinked";
      const terminal = replaced ? "closed" : "merged";
      const w = world();
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotWakeBatch(sql);
      const queue = makeBotWakeBatch(sql);
      const store = makeOpenWorkStore(sql);
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("pr-sync-fixture");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const now = DateTime.makeUnsafe(START);
      const workerUrl = "https://github.com/fixture/owned/pull/97";
      const otherUrl = "https://github.com/fixture/unrelated/pull/97";
      const makeThread = (id: ThreadId): OrchestrationV2AppThread => ({
        id,
        projectId,
        providerInstanceId,
        title: id,
        createdBy: "user",
        creationSource: "web",
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: null,
        ...(id === worker ? {} : { botConfig: { enabled: true, muteChildren: false } }),
      });
      yield* TestClock.setTime(START);
      yield* sink.write({
        events: [bot, other, worker].map((id) => ({
          id: EventId.make(`fixture-thread:${id}`),
          type: "thread.created" as const,
          threadId: id,
          occurredAt: now,
          payload: makeThread(id),
        })),
      });
      const stream = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const initiallyOpen = yield* Deferred.make<void>();
      const finalRead = {
        owned: yield* Deferred.make<void>(),
        ordinary: yield* Deferred.make<void>(),
      };
      const sweeps = yield* Queue.unbounded<void>();
      let phase: "initial" | "settling" | "later" = "initial";
      let hostState: "open" | typeof terminal = "open";
      let ordinaryReads = 0;
      let terminalReads = 0;
      const terminalAt = iso(START + MINUTE);
      const current = (repository: string) =>
        projections
          .getThread(worker)
          .pipe(
            Effect.map((thread) =>
              thread.pullRequests?.find((link) => link.repository === repository),
            ),
          );
      const wakes = sql<{ readonly bot_thread_id: ThreadId; readonly sent_at: number | null }>`
        SELECT bot_thread_id, sent_at FROM nuko_bot_wakes ORDER BY wake_key
      `;
      const host = Layer.mock(PullRequestService.PullRequestService)({
        withSharedProjectReads: (effect) => effect,
        batchesReads: () => Effect.succeed(false),
        pollsChecks: () => false,
        invalidate: () => Effect.void,
        subscribeStateChanges: Effect.succeed(Stream.empty),
        summary: (ref) => {
          const owned = ref.repository === "fixture/owned";
          return Effect.succeed({
            provider: SourceControlProviderKind.make("github"),
            projectId,
            repository: ref.repository,
            number: ref.number,
            url: owned ? workerUrl : otherUrl,
            title: "Synthetic PR",
            headBranch: GitRefName.make("fixture"),
            baseBranch: GitRefName.make("main"),
            state: hostState,
            updatedAt: hostState === "open" ? iso(START) : terminalAt,
            closedAt: hostState === "closed" ? terminalAt : null,
            mergedAt: hostState === "merged" && terminalReads > 0 ? terminalAt : null,
            stack: null,
          }).pipe(
            Effect.tap(() => {
              if (phase === "settling")
                return Deferred.succeed(owned ? finalRead.owned : finalRead.ordinary, undefined);
              if (phase === "later") {
                if (!owned) ordinaryReads++;
                else if (hostState !== "open") terminalReads++;
              }
              return Effect.void;
            }),
          );
        },
      });
      const syncLayer = PullRequestSyncReactor.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            host,
            NodeCrypto.layer,
            Layer.succeed(SqlClient.SqlClient, sql),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              ...projections,
              getThreadsWithPullRequests: (id) =>
                projections
                  .getThreadsWithPullRequests(id)
                  .pipe(
                    Effect.tap(() =>
                      id === undefined && phase === "later"
                        ? Queue.offer(sweeps, undefined)
                        : Effect.void,
                    ),
                  ),
            }),
            Layer.mock(GitManager.GitManager)({
              subscribePullRequestStateChanges: Effect.succeed(Stream.empty),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(stream),
              streamReactorEvents: () => Stream.fromQueue(stream),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (
                    command.type !== "thread.pull-request-link.sync" &&
                    command.type !== "thread.pull-request.link"
                  )
                    return yield* Effect.die(new Error(`Unexpected dispatch: ${command.type}`));
                  const thread = yield* projections.getThread(command.threadId).pipe(Effect.orDie);
                  const at = yield* DateTime.now;
                  const meta = {
                    id: EventId.make(`fixture:${command.commandId}`),
                    threadId: command.threadId,
                    providerInstanceId,
                    occurredAt: at,
                  };
                  const event: OrchestrationV2DomainEvent =
                    command.type === "thread.pull-request.link"
                      ? {
                          ...meta,
                          type: "thread.pull-request-synced",
                          payload: {
                            ...thread,
                            pullRequests: [
                              ...(thread.pullRequests ?? []),
                              {
                                host: command.host,
                                repository: command.repository,
                                number: command.number,
                                url: command.url,
                                linkedAt: DateTime.formatIso(at),
                                source: command.source,
                                snapshot: null,
                                stack: null,
                              },
                            ],
                          },
                        }
                      : {
                          ...meta,
                          type: "thread.pull-request-link-updated",
                          payload: {
                            ...thread.pullRequests!.find(
                              (entry) =>
                                entry.repository === command.repository &&
                                entry.number === command.number,
                            )!,
                            snapshot: command.snapshot,
                            stack: command.stack,
                          },
                        };
                  const result = yield* sink
                    .commitCommand({
                      commandId: command.commandId,
                      commandType: command.type,
                      threadId: command.threadId,
                      acceptedAt: at,
                      effects: [],
                      events: [event],
                    })
                    .pipe(Effect.orDie);
                  yield* Queue.offer(stream, event);
                  if (
                    command.type === "thread.pull-request-link.sync" &&
                    command.snapshot.state === "open"
                  )
                    yield* Deferred.succeed(initiallyOpen, undefined);
                  return {
                    sequence: result.receipt.resultSequence,
                    storedEvents: result.storedEvents,
                  };
                }),
            }),
          ),
        ),
      );
      yield* w.start((service) =>
        Effect.gen(function* () {
          const reactor = yield* PullRequestSyncReactor.PullRequestSyncReactor;
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          yield* reactor.start();
          yield* Queue.offer(stream, {
            id: EventId.make("synthetic-create"),
            type: "turn-item.updated",
            threadId: worker,
            providerInstanceId,
            occurredAt: now,
            payload: {
              type: "command_execution",
              id: TurnItemId.make("synthetic-create"),
              threadId: worker,
              runId: workerRun,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              input: "gh pr create",
              output: workerUrl,
            },
          });
          yield* Deferred.await(initiallyOpen);
          yield* reactor.drain;
          const owned = (yield* current("fixture/owned"))!;
          assert.strictEqual(owned.snapshot?.state, "open");
          const notCreated = {
            ...owned,
            repository: "fixture/unrelated",
            url: otherUrl,
            source: "manual" as const,
          };
          const openThread = yield* projections.getThread(worker);
          yield* sink.write({
            events: [
              {
                id: EventId.make("manual-link"),
                type: "thread.pull-request-synced",
                threadId: worker,
                providerInstanceId,
                occurredAt: now,
                payload: {
                  ...openThread,
                  pullRequests: [...(openThread.pullRequests ?? []), notCreated],
                },
              },
            ],
          });
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
          w.shells.get(worker)!.activeRunId = null;
          yield* service.onMilestone(settled(worker, workerRun));
          yield* SlowClock.adjust(1);
          w.sent.set(`${bot}:${botRun}`, [{ text: "The synthetic PR is ready.", at: START + 1 }]);
          const item = (yield* store.byKey(bot, "", worker))!;
          assert.deepStrictEqual(
            yield* service.markReported({
              botThreadId: bot,
              id: item.id,
              callerRun: { id: botRun, enteredAt: START },
            }),
            { status: "reported" },
          );
          const settledThread = yield* projections.getThread(worker);
          const settledAt = yield* DateTime.now;
          const settlement: OrchestrationV2DomainEvent = {
            id: EventId.make("worker-settled"),
            type: "thread.settled",
            threadId: worker,
            providerInstanceId,
            occurredAt: settledAt,
            payload: { ...settledThread, settledOverride: "settled", settledAt },
          };
          phase = "settling";
          yield* sink.write({ events: [settlement] });
          yield* Queue.offer(stream, settlement);
          yield* Deferred.await(finalRead.owned);
          yield* Deferred.await(finalRead.ordinary);
          yield* reactor.drain;
          if (replaced) {
            const before = yield* projections.getThread(worker);
            for (const [index, links] of [[notCreated], [notCreated, owned]].entries()) {
              yield* sink.write({
                events: [
                  {
                    id: EventId.make(`same-instant-replacement-${index}`),
                    type: "thread.pull-request-synced",
                    threadId: worker,
                    providerInstanceId,
                    occurredAt: settledAt,
                    payload: { ...before, pullRequests: links },
                  },
                ],
              });
            }
          }
          phase = "later";
          hostState = terminal;
          for (let minute = 0; minute < 15; minute++) {
            yield* SlowClock.adjust("1 minute");
            yield* Queue.take(sweeps);
            yield* reactor.drain;
          }
          const ownerWakes = yield* wakes;
          const stored = (yield* current("fixture/owned"))?.snapshot;
          assert.deepStrictEqual(
            {
              terminalReads,
              storedState: stored?.state,
              ordinaryReads,
              pendingOwnerWakes: ownerWakes.map((wake) => [wake.bot_thread_id, wake.sent_at]),
            },
            {
              terminalReads: replaced ? 0 : 2,
              storedState: replaced ? "open" : terminal,
              ordinaryReads: 0,
              pendingOwnerWakes: replaced ? [] : [[bot, null]],
            },
          );
          const pending = yield* queue.next(bot, "fixture-consumer", new Set());
          assert.strictEqual(
            pending?.text,
            replaced ? undefined : `Worker PR #97 was ${terminal}.\n${workerUrl}`,
          );
          assert.isUndefined(yield* queue.next(other, "nonowner", new Set()));
        }).pipe(Effect.provide(syncLayer), Effect.scoped),
      );
    }).pipe(Effect.provide(prProjection), provideSql),
);
