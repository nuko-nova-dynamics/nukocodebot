import * as SlowClock from "../../testkit/slowClock.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope, type MovedCommand } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { NukoKeptCommands } from "./keptCommands/service.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const providerInstanceId = ProviderInstanceId.make("claude-lost-work");
const modelSelection = { instanceId: providerInstanceId, model: "work-model" };

export const leadId = ThreadId.make("thread:lost-work-lead");
export const DEV_SERVER = "pnpm dev";
const NOTICE = "Background work stopped before it finished";

interface LiveTurn {
  readonly finish: Effect.Effect<void>;
  readonly interrupt: Effect.Effect<void>;
  readonly fail: Effect.Effect<void>;
  readonly crash: Effect.Effect<void>;
  readonly runCommands: (commands: ReadonlyArray<string>) => Effect.Effect<void>;
}

interface Hooks {
  whenAskedForWork: Effect.Effect<void>;
  opened:
    | Parameters<ProviderSessionManager.ProviderSessionManagerV2["Service"]["open"]>[0]
    | undefined;
}

export interface OwnScopes {
  readonly output: string;
  readonly running: Set<string>;
  readonly stopped: Array<string>;
  crashesWhileMoving?: boolean;
  refusesStops?: number;
}

const unitOf = (taskId: string) => `t3code-command-${taskId}.scope`;
const ownScopesFor = (scopes: OwnScopes) => ({
  moveCommandsOut: (
    _threadId: string,
    taskIds: ReadonlySet<string>,
    beforeMove: (command: MovedCommand) => Effect.Effect<boolean>,
  ) =>
    Effect.forEach([...taskIds], (taskId) => {
      const command = { taskId, unit: unitOf(taskId), output: scopes.output };
      return beforeMove(command).pipe(
        Effect.andThen(Effect.sync(() => void scopes.running.add(command.unit))),
        Effect.andThen(
          Effect.suspend(() =>
            scopes.crashesWhileMoving === true
              ? Effect.die("the server was killed")
              : Effect.succeed(command),
          ),
        ),
      );
    }),
  movedCommandRuns: (unit: string) => Effect.sync(() => scopes.running.has(unit)),
  stopMovedCommand: (unit: string) =>
    Effect.sync(() => {
      scopes.stopped.push(unit);
      if (scopes.stopped.length > (scopes.refusesStops ?? 0)) scopes.running.delete(unit);
    }),
});

export type ProcessKind =
  | "own"
  | "shared"
  | "shared and stuck"
  | "server that outlives its threads";

function makeAdapter(kind: ProcessKind, refusals: Queue.Queue<string>) {
  const capabilities: OrchestrationV2ProviderCapabilities =
    kind === "own" ? ClaudeProviderCapabilities : CodexProviderCapabilities;
  const outlivesThreads = kind === "server that outlives its threads";
  const turns = new Map<ThreadId, LiveTurn>();
  const running = new Map<ThreadId, ReadonlyArray<string>>();
  const active = new Set<ThreadId>();
  const refused = new Set<string>();
  const hooks: Hooks = { whenAskedForWork: Effect.void, opened: undefined };
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId: providerInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" } as const),
    openSession: ({ providerSessionId, runtimePolicy, modelSelection: model, threadId }) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        hooks.opened = { providerSessionId, runtimePolicy, modelSelection: model, threadId };
        const now = yield* DateTime.now;
        const isRunning = (id: ThreadId) => (running.get(id)?.length ?? 0) > 0;
        yield* Effect.addFinalizer(() => Effect.sync(() => running.delete(threadId)));
        const providerSession: OrchestrationV2ProviderSession = {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: runtimePolicy.cwd ?? "/fallback",
          model: model.model,
          capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const turnEvents = (
          input: ProviderAdapter.ProviderAdapterTurnInput,
          status: "running" | "completed" | "interrupted" | "failed",
        ) =>
          Effect.gen(function* () {
            const at = yield* DateTime.now;
            const providerTurnId = ProviderTurnId.make(`provider-turn:${input.attemptId}`);
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: providerTurnId,
                providerThreadId: input.providerThread.id,
                nodeId: input.rootNodeId,
                runAttemptId: input.attemptId,
                nativeTurnRef: { driver, nativeId: `native:${providerTurnId}`, strength: "strong" },
                ordinal: input.providerTurnOrdinal,
                status,
                startedAt: at,
                completedAt: status === "running" ? null : at,
              },
            });
            if (status === "running") return;
            const ended = {
              type: "turn.terminal" as const,
              driver,
              providerThreadId: input.providerThread.id,
              providerTurnId,
              runOrdinal: input.runOrdinal,
              threadDisposition: "reusable" as const,
            };
            yield* Queue.offer(
              events,
              status === "failed"
                ? {
                    ...ended,
                    status,
                    failureItemOrdinal: 1,
                    failure: {
                      class: "provider_error",
                      message: "The model failed.",
                      code: null,
                      retryable: false,
                    },
                  }
                : { ...ended, status, failure: null },
            );
          });
        return {
          instanceId: providerInstanceId,
          driver,
          providerSessionId,
          providerSession,
          events: Stream.fromQueue(events),
          ...(outlivesThreads
            ? {
                stopTask: ({ providerThread, taskId }) =>
                  Effect.suspend(() => {
                    if (!refused.has(taskId)) {
                      refused.add(taskId);
                      return Queue.offer(refusals, taskId).pipe(
                        Effect.andThen(
                          Effect.fail(
                            new ProviderAdapter.ProviderAdapterProtocolError({
                              driver,
                              detail: "The server did not answer.",
                            }),
                          ),
                        ),
                      );
                    }
                    const id = providerThread.appThreadId;
                    if (id === null) return Effect.void;
                    const left = (running.get(id) ?? []).filter(
                      (name) => `task:${name}` !== taskId,
                    );
                    running.set(id, left);
                    return Effect.void;
                  }),
              }
            : { backgroundTasksEndWithProcess: true as const }),
          hasPendingBackgroundWork: Effect.sync(() => [...running.keys()].some(isRunning)),
          hasPendingBackgroundWorkForThread: ({ appThreadId }) =>
            Effect.suspend(() =>
              hooks.whenAskedForWork.pipe(
                Effect.as(appThreadId !== null && isRunning(appThreadId)),
              ),
            ),
          unloadThread: ({ providerThread }) =>
            Effect.suspend(() => {
              if (kind === "shared and stuck")
                return Effect.fail(
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: "The thread did not unload.",
                  }),
                );
              if (providerThread.appThreadId !== null && !outlivesThreads)
                running.delete(providerThread.appThreadId);
              return Effect.void;
            }),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              return {
                id: ProviderThreadId.make(`provider-thread:${threadInput.threadId}`),
                driver,
                providerInstanceId,
                providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native-thread:${threadInput.threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (input) =>
            Effect.gen(function* () {
              active.add(input.threadId);
              turns.set(input.threadId, {
                finish: Effect.suspend(() => {
                  active.delete(input.threadId);
                  return turnEvents(input, "completed");
                }),
                fail: Effect.suspend(() => {
                  active.delete(input.threadId);
                  return turnEvents(input, "failed");
                }),
                interrupt: Effect.suspend(() => {
                  active.delete(input.threadId);
                  return turnEvents(input, "interrupted");
                }),
                crash: Effect.suspend(() => {
                  const tasks = (running.get(input.threadId) ?? []).map((description) => ({
                    taskId: `task:${description}`,
                    kind: "command" as const,
                    description,
                  }));
                  return Queue.offer(events, {
                    type: "background_work.lost",
                    driver,
                    threadId: input.threadId,
                    providerThreadId: input.providerThread.id,
                    tasks,
                  }).pipe(Effect.andThen(turns.get(input.threadId)!.runCommands([])));
                }),
                runCommands: (commands) =>
                  Effect.gen(function* () {
                    running.set(input.threadId, commands);
                    yield* Queue.offer(events, {
                      type: "provider_thread.updated",
                      driver,
                      ...(active.has(input.threadId) ? {} : { sessionScoped: true as const }),
                      providerThread: {
                        ...input.providerThread,
                        providerSessionId,
                        firstRunOrdinal: 1,
                        lastRunOrdinal: input.runOrdinal,
                        pendingBackgroundTasks: commands.map((description) => ({
                          taskId: `task:${description}`,
                          kind: "command" as const,
                          description,
                        })),
                        updatedAt: yield* DateTime.now,
                      },
                    });
                  }),
              });
              yield* turnEvents(input, "running");
            }),
          steerTurn: () => Effect.void,
          interruptTurn: ({ providerThread }) =>
            Effect.suspend(() => {
              const id = providerThread.appThreadId;
              return id !== null && active.has(id) ? turns.get(id)!.interrupt : Effect.void;
            }),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
          rollbackThread: () => Effect.die("unused rollbackThread"),
          forkThread: () => Effect.die("unused forkThread"),
        };
      }),
  };
  return { adapter, turns, running, hooks };
}

export const withWorkServer = <A, E>(
  input: {
    readonly dbPath: string;
    readonly restarted: boolean;
    readonly process?: ProcessKind;
    readonly detached?: ReadonlyMap<ThreadId, ReadonlyArray<string>>;
    readonly crashed?: ReadonlySet<ThreadId>;
    readonly ownScopes?: OwnScopes;
  },
  body: (server: Effect.Success<ReturnType<typeof makeServer>>) => Effect.Effect<A, E>,
) => {
  const database = SqlitePersistence.layerFromPath(input.dbPath).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const refusals = Effect.runSync(Queue.unbounded<string>());
  const { adapter, turns, running, hooks } = makeAdapter(input.process ?? "own", refusals);
  const layer = Layer.mergeAll(
    database,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "nuko-lost-work" },
      ProviderAdapterRegistry.layerSingle(adapter),
      {
        databaseLayer: database,
        recoverOnStartup: input.restarted,
        settings: ProviderReplayHarness.enabledInstanceSettings({ driver, modelSelection }),
      },
    ),
  ).pipe(
    Layer.provide(
      Layer.effect(
        AgentScope,
        Effect.map(AgentScope, (scope) => ({
          ...scope,
          ...(input.ownScopes === undefined ? {} : ownScopesFor(input.ownScopes)),
          detachedCommands: (threadId: string) => {
            const id = ThreadId.make(threadId);
            const commands = (input.detached?.get(id) ?? []).map((command, index) => ({
              pid: 4242 + index,
              command,
              listening: command.startsWith(DEV_SERVER) ? [`socket:[${index}]`] : [],
            }));
            return Effect.succeed(
              input.crashed?.has(id) === true ? undefined : { scope: id, commands },
            );
          },
        })),
      ),
    ),
  );
  return makeServer(input.restarted ? "restarted" : "first", turns, running, refusals, hooks).pipe(
    Effect.flatMap(body),
    Effect.provide(layer),
    Effect.scoped,
    Effect.orDie,
  );
};

const makeServer = Effect.fn("test.makeWorkServer")(function* (
  process: string,
  turns: ReadonlyMap<ThreadId, LiveTurn>,
  running: Map<ThreadId, ReadonlyArray<string>>,
  refusals: Queue.Queue<string>,
  hooks: Hooks,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const sql = yield* SqlClient.SqlClient;
  const keptCommands = yield* NukoKeptCommands;
  const drain = Effect.gen(function* () {
    while (true) {
      yield* worker.drain();
      const open = yield* sql<{ readonly effect_id: string }>`
        SELECT effect_id FROM orchestration_v2_effect_outbox WHERE status IN ('pending', 'running')
      `;
      if (open.length === 0) return;
      yield* Effect.forEach(open, ({ effect_id }) => outbox.awaitSettled(effect_id));
    }
  });
  let commands = 0;
  const commandId = () => CommandId.make(`command:lost-work:${process}:${(commands += 1)}`);
  const after = (
    threadId: ThreadId,
    event: "run.updated" | "provider-thread.updated" | "turn-item.updated",
    during: Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      yield* during;
      yield* eventSink.stream({ threadId, afterSequence }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === event &&
            (stored.event.type !== "run.updated" ||
              stored.event.payload.status === "completed" ||
              stored.event.payload.status === "failed"),
        ),
        Stream.take(1),
        Stream.runDrain,
      );
    });
  const autoSettle = (threadId: ThreadId) =>
    Effect.gen(function* () {
      yield* dispatch({
        type: "thread.auto-settle",
        commandId: commandId(),
        threadId,
        snapshotAt: (yield* projections.getThread(threadId)).updatedAt,
      });
    }).pipe(
      Effect.as("settled" as const),
      Effect.catchTags({
        OrchestratorDispatchError: () => Effect.succeed("kept open" as const),
      }),
      Effect.tap(() => worker.drain()),
    );
  const listed = (threadId: ThreadId) =>
    projections
      .getThreadShell(threadId)
      .pipe(
        Effect.map((shell) =>
          (shell?.pendingBackgroundTasks ?? []).map(({ description }) => description),
        ),
      );
  const idleUntil = <E>(reached: Effect.Effect<boolean, E>) =>
    Effect.gen(function* () {
      while (!(yield* reached)) yield* SlowClock.adjust("1 minute");
    });
  const dispatch = (command: OrchestrationV2Command) => orchestrator.dispatch(command);
  return {
    dispatch,
    commandId,
    plannedStop: keptCommands.moveOut,
    goOn: (threadId: ThreadId) =>
      Effect.gen(function* () {
        yield* dispatch({
          type: "message.dispatch",
          commandId: commandId(),
          threadId,
          messageId: MessageId.make("message:lost-work-go-on"),
          text: "Do something else",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* after(threadId, "provider-thread.updated", turns.get(threadId)!.runCommands([]));
        yield* after(threadId, "run.updated", turns.get(threadId)!.finish);
      }),
    checkKeptCommands: keptCommands.check.pipe(Effect.andThen(drain)),
    messagesTo: (threadId: ThreadId) =>
      projections
        .getThreadProjection(threadId)
        .pipe(Effect.map(({ messages }) => messages.map(({ text }) => text))),
    drainPastRefusals: (count: number) =>
      Effect.gen(function* () {
        const draining = yield* Effect.forkChild(drain);
        for (let refusal = 0; refusal < count; refusal += 1) {
          yield* Queue.take(refusals);
          yield* SlowClock.adjust("2 seconds");
        }
        yield* Fiber.join(draining);
      }),
    idleUntilListed: (threadId: ThreadId) =>
      idleUntil(Effect.map(listed(threadId), (commands) => commands.length > 0)),
    idleUntilClosed: (threadId: ThreadId) =>
      idleUntil(
        Effect.gen(function* () {
          const { providerSessions } = yield* projections.getThreadProjection(threadId);
          return (
            providerSessions.every(({ status }) => status === "stopped") &&
            (yield* listed(threadId)).length === 0
          );
        }),
      ),
    attachAgainWhileDetaching: (threadId: ThreadId) =>
      Effect.sync(() => {
        hooks.whenAskedForWork = sessions
          .open({ ...hooks.opened!, threadId })
          .pipe(Effect.scoped, Effect.asVoid, Effect.orDie);
      }),
    stillRuns: (threadId: ThreadId) => Effect.sync(() => running.get(threadId) ?? []),
    listed,
    runStatuses: (threadId: ThreadId) =>
      projections
        .getThreadProjection(threadId)
        .pipe(Effect.map(({ runs }) => runs.map(({ status }) => status))),
    stop: (threadId: ThreadId) =>
      dispatch({
        type: "thread.stop",
        commandId: commandId(),
        threadId,
        stopDelegatedTasks: false,
      }).pipe(Effect.andThen(drain)),
    drain,
    leaveRunning: (threadId: ThreadId, running: ReadonlyArray<string>) =>
      after(threadId, "provider-thread.updated", turns.get(threadId)!.runCommands(running)),
    releaseAsForceStopDoes: (threadId: ThreadId) =>
      Effect.gen(function* () {
        const { providerSessions, providerThreads } =
          yield* projections.getThreadProjection(threadId);
        yield* sessions.releaseUnlessBusy({
          providerSessionId: providerSessions.at(-1)!.id,
          ownProviderThreadIds: providerThreads.map(({ id }) => id),
          throughRunOrdinal: 1,
          reason: "manual_shutdown",
          detail: "Force stopped.",
        });
        yield* drain;
      }),
    endBeforeItIsReported: (threadId: ThreadId) => Effect.sync(() => running.delete(threadId)),
    crashWhileWritesFail: (threadId: ThreadId) =>
      Effect.gen(function* () {
        yield* sql`
          CREATE TRIGGER refuse_loss BEFORE INSERT ON orchestration_events
          WHEN NEW.event_type = 'run.background-work-cancelled'
          BEGIN SELECT RAISE(ABORT, 'refused'); END
        `;
        yield* after(threadId, "provider-thread.updated", turns.get(threadId)!.crash);
        yield* sql`DROP TRIGGER refuse_loss`;
        yield* after(threadId, "turn-item.updated", SlowClock.adjust("2 seconds"));
        yield* drain;
      }),
    finishTurn: (threadId: ThreadId) =>
      after(threadId, "run.updated", turns.get(threadId)!.finish).pipe(
        Effect.andThen(worker.drain()),
      ),
    failTurn: (threadId: ThreadId) =>
      after(threadId, "run.updated", turns.get(threadId)!.fail).pipe(
        Effect.andThen(worker.drain()),
      ),
    startLead: Effect.gen(function* () {
      yield* dispatch({
        type: "thread.create",
        commandId: commandId(),
        threadId: leadId,
        projectId: ProjectId.make("project:lost-work"),
        title: "Lead",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* dispatch({
        type: "message.dispatch",
        commandId: commandId(),
        threadId: leadId,
        messageId: MessageId.make("message:lost-work-lead"),
        text: "Have a worker run the evals",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
    }),
    delegate: Effect.gen(function* () {
      const run = (yield* projections.getThreadProjection(leadId)).runs[0]!;
      yield* dispatch({
        type: "delegated_task.request",
        commandId: commandId(),
        parentThreadId: leadId,
        parentRunId: run.id,
        parentNodeId: run.rootNodeId!,
        task: "Run the evals",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      const [task] = (yield* projections.getThreadProjection(leadId)).subagents;
      const workerId = task!.childThreadId!;
      const { providerSessions } = yield* projections.getThreadProjection(workerId);
      return {
        taskId: task!.id,
        workerId,
        isOpen: sessions.isLive(providerSessions.at(-1)!.id),
      };
    }),
    autoSettle,
    sweepUntilSettled: (threadId: ThreadId) =>
      Effect.gen(function* () {
        let minutes = 0;
        while ((yield* autoSettle(threadId)) !== "settled") {
          yield* SlowClock.adjust("1 minute");
          minutes += 1;
        }
        return minutes;
      }),
    told: (threadId: ThreadId) =>
      projections
        .getThreadProjection(threadId)
        .pipe(
          Effect.map(({ turnItems, messages }) => [
            ...turnItems.flatMap((item) =>
              item.type === "system_notice" && item.title === NOTICE ? [item.message] : [],
            ),
            ...messages.flatMap((message) =>
              message.notification?.summary === NOTICE ? [message.text] : [],
            ),
          ]),
        ),
  };
});
