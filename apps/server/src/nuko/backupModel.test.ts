import * as SlowClock from "../../testkit/slowClock.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestMessageId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { NukoChainConfig } from "@t3tools/contracts/nuko";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  makeNukoBackupModel,
  nukoBackupStarterOrigin,
  nukoResolveRoutineModel,
  NukoRoutineModelUnavailableError,
} from "./backupModel.ts";
import { nukoQuestionAnswerMessageId } from "./botChat/answerMessage.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";
import { NUKO_SAFETY_NOTICE_PREFIX, NUKO_SAFETY_STOP_CODE } from "./safetyStop.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const main = { instanceId: claude, model: "claude-opus-5-5" } satisfies ModelSelection;
const backup = { instanceId: codex, model: "gpt-6.2-sol" } satisfies ModelSelection;

const adapter = (instanceId: ProviderInstanceId, driver: string) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed"),
  }) as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "nuko-backup-model" },
    ProviderAdapterRegistry.layerFromAdapters([
      adapter(claude, "claudeAgent"),
      adapter(codex, "codex"),
    ]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const provider = (
  instanceId: ProviderInstanceId,
  models: ReadonlyArray<string>,
  auth: "authenticated" | "unauthenticated" = "authenticated",
) =>
  ({
    instanceId,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: auth },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  }) as unknown as ServerProvider;

const registry = (state: { signedIn: boolean }) => {
  const snapshot = () => [
    provider(
      claude,
      [main.model, "claude-haiku-5-5"],
      state.signedIn ? "authenticated" : "unauthenticated",
    ),
    provider(codex, [backup.model, "gpt-6-luna"]),
  ];
  return Layer.mock(ProviderRegistry)({
    getProviders: Effect.sync(snapshot),
    refreshInstance: () => Effect.sync(snapshot),
    streamChanges: Stream.empty,
  });
};

const joined = <A, E>(step: Effect.Effect<Fiber.Fiber<A, E> | undefined>) =>
  step.pipe(Effect.flatMap((fiber) => (fiber === undefined ? Effect.void : Fiber.join(fiber))));

const settled = (threadId: ThreadId, runId: string, outcome: "failed" | "completed") =>
  ({ type: "thread.run_settled", threadId, runId, outcome }) as unknown as MilestoneEvent;

const setup = (botThread: string, backupModel: ModelSelection | undefined) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make(botThread);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:scratch"),
      title: "Nico",
      modelSelection: main,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "server",
      botConfig: { enabled: true, muteChildren: false },
    });
    if (backupModel !== undefined)
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`backup:${threadId}`),
        threadId,
        nukoBotChain: { backupModel },
      });
    let messages = 0;
    const send = Effect.gen(function* () {
      messages += 1;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`message:${threadId}:${messages}`),
        threadId,
        messageId: MessageId.make(`message:${threadId}:${messages}`),
        text: "Check the deploy.",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      return (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    });
    const end = (
      status: "failed" | "completed",
      failureClass: "provider_error" | "transport_error" = "provider_error",
      runId?: string,
      code: string | null = null,
      wasTaken = true,
    ) =>
      Effect.gen(function* () {
        const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
        const run = runs.find((candidate) => candidate.id === runId) ?? runs.at(-1)!;
        const now = yield* DateTime.now;
        yield* events.write({
          events: [
            {
              id: EventId.make(`end:${run.id}`),
              type: "run.updated",
              threadId,
              occurredAt: now,
              payload: { ...run, status, completedAt: now },
            },
            ...(wasTaken && run.providerThreadId !== null && run.rootNodeId !== null
              ? [
                  {
                    id: EventId.make(`turn:${run.id}`),
                    type: "provider-turn.updated" as const,
                    threadId,
                    occurredAt: now,
                    payload: {
                      id: ProviderTurnId.make(`turn:${run.id}`),
                      providerThreadId: run.providerThreadId,
                      nodeId: run.rootNodeId,
                      runAttemptId: run.activeAttemptId,
                      nativeTurnRef: null,
                      ordinal: run.ordinal,
                      status,
                      startedAt: now,
                      completedAt: now,
                    },
                  },
                ]
              : []),
            ...(status === "failed"
              ? [
                  {
                    id: EventId.make(`error:${run.id}`),
                    type: "turn-item.updated" as const,
                    threadId,
                    occurredAt: now,
                    payload: {
                      id: TurnItemId.make(`error:${run.id}`),
                      type: "error" as const,
                      threadId,
                      runId: run.id,
                      nodeId: run.rootNodeId,
                      providerThreadId: null,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 2,
                      status: "failed" as const,
                      title: "Provider error",
                      startedAt: now,
                      completedAt: now,
                      updatedAt: now,
                      failure: {
                        class: failureClass,
                        message: "Invalid API key. Please run /login.",
                        code,
                        retryable: null,
                      },
                    },
                  },
                ]
              : []),
          ],
        });
        return run;
      });
    const state = Effect.gen(function* () {
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const thread = yield* projections.getThread(threadId);
      return {
        runs: projection.runs,
        modelSelection: thread.modelSelection,
        onBackup: (thread.botConfig as NukoChainConfig | null)?.onBackup,
      };
    });
    return { orchestrator, projections, threadId, send, end, state };
  });

it.effect(
  "continues a signed-out Bot's failed turn once on its backup (including pre-start failures) and returns to main",
  () =>
    Effect.gen(function* () {
      const signIn = { signedIn: false };
      const { orchestrator, projections, threadId, send, end, state } = yield* setup(
        "thread:backup-nico",
        backup,
      );
      const backupModel = yield* makeNukoBackupModel(projections, orchestrator).pipe(
        Effect.provide(registry(signIn)),
      );
      yield* send;
      const failed = yield* end("failed", "provider_error", undefined, null, false);
      // Pre-start domain event failure also triggers backup failover once.
      const failedRun = (yield* state).runs.find((run) => run.id === failed.id)!;
      yield* joined(
        backupModel.onDomainEvent({
          type: "run.updated",
          threadId,
          payload: failedRun,
        } as unknown as Parameters<typeof backupModel.onDomainEvent>[0]),
      );

      const retried = yield* state;
      const retry = retried.runs.at(-1)!;
      assert.lengthOf(retried.runs, 2);
      assert.equal(retry.userMessageId, failed.userMessageId);
      const continuation = (yield* orchestrator.getThreadProjection(threadId)).messages.find(
        (message) => message.id === retry.userMessageId,
      );
      assert.deepEqual(
        { createdBy: continuation?.createdBy, creationSource: continuation?.creationSource },
        { createdBy: "user", creationSource: "web" },
      );
      assert.deepEqual(retry.modelSelection, backup);
      assert.deepEqual(retried.modelSelection, backup);
      assert.deepEqual(
        { main: retried.onBackup?.main, reason: retried.onBackup?.reason },
        { main, reason: "signed_out" },
      );

      // Replaying settled does not retry twice; turning off backup still lets Bot return to main.
      yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
      assert.lengthOf((yield* state).runs, 2);
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`backup-off:${threadId}`),
        threadId,
        nukoBotChain: { backupModel: null },
      });

      yield* end("completed");
      yield* joined(backupModel.onRunSettled(settled(threadId, retry.id, "completed")));
      assert.deepEqual((yield* state).modelSelection, backup);

      signIn.signedIn = true;
      const next = yield* send;
      yield* end("completed");
      yield* joined(backupModel.onRunSettled(settled(threadId, next.id, "completed")));
      const recovered = yield* state;
      assert.deepEqual(recovered.modelSelection, main);
      assert.isUndefined(recovered.onBackup);
      assert.deepEqual((yield* send).modelSelection, main);
    }).pipe(Effect.provide(layerTest)),
);

const picked = { instanceId: claude, model: "claude-haiku-5-5" } satisfies ModelSelection;

const picks = (threadId: ThreadId, modelSelection: ModelSelection) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make(`owner-picks:${threadId}:${modelSelection.model}`),
      threadId,
      modelSelection,
    });
  });

it.effect("returns from the backup to the model the owner picked while the turn ran", () =>
  Effect.gen(function* () {
    const signIn = { signedIn: false };
    const { orchestrator, projections, threadId, send, end, state } = yield* setup(
      "thread:backup-picked-in-turn",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator).pipe(
      Effect.provide(registry(signIn)),
    );
    yield* send;
    yield* picks(threadId, picked);
    const failed = yield* end("failed");
    yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
    assert.deepEqual((yield* state).modelSelection, backup);

    signIn.signedIn = true;
    const retry = yield* end("completed");
    yield* joined(backupModel.onRunSettled(settled(threadId, retry.id, "completed")));
    assert.deepEqual((yield* state).modelSelection, picked);
    assert.isUndefined((yield* state).onBackup);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the model the owner picks while the Bot is on its backup", () =>
  Effect.gen(function* () {
    const signIn = { signedIn: false };
    const { orchestrator, projections, threadId, send, end, state } = yield* setup(
      "thread:backup-picked-on-backup",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator).pipe(
      Effect.provide(registry(signIn)),
    );
    yield* send;
    const failed = yield* end("failed");
    yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
    yield* end("completed");
    yield* picks(threadId, picked);
    yield* send;
    signIn.signedIn = true;
    const next = yield* end("completed");
    yield* joined(backupModel.onRunSettled(settled(threadId, next.id, "completed")));
    assert.deepEqual((yield* state).modelSelection, picked);
    assert.isUndefined((yield* state).onBackup);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([{ first: picked }, { first: backup }])(
  "keeps the backup when the owner picks it by hand, after $first.model",
  ({ first }) =>
    Effect.gen(function* () {
      const signIn = { signedIn: false };
      const { orchestrator, projections, threadId, send, end, state } = yield* setup(
        `thread:backup-picked-itself-${first.model}`,
        backup,
      );
      const backupModel = yield* makeNukoBackupModel(projections, orchestrator).pipe(
        Effect.provide(registry(signIn)),
      );
      yield* send;
      const failed = yield* end("failed");
      yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
      yield* end("completed");
      assert.deepEqual((yield* state).onBackup?.main, main);

      yield* picks(threadId, first);
      if (first !== backup) yield* picks(threadId, backup);
      yield* send;
      signIn.signedIn = true;
      const next = yield* end("completed");
      yield* joined(backupModel.onRunSettled(settled(threadId, next.id, "completed")));
      assert.deepEqual((yield* state).modelSelection, backup);
      assert.isUndefined((yield* state).onBackup);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a pick that lands while the Bot is about to return to its main model", () =>
  Effect.gen(function* () {
    const signIn = { signedIn: false };
    const { orchestrator, projections, threadId, send, end, state } = yield* setup(
      "thread:backup-picked-in-between",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, {
      ...orchestrator,
      dispatch: (command) =>
        (command.type === "thread.model-selection.set"
          ? picks(threadId, backup).pipe(Effect.orDie)
          : Effect.void
        ).pipe(
          Effect.andThen(orchestrator.dispatch(command)),
          Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
        ),
    }).pipe(Effect.provide(registry(signIn)));
    yield* send;
    const failed = yield* end("failed");
    yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
    signIn.signedIn = true;
    const retry = yield* end("completed");
    yield* joined(backupModel.onRunSettled(settled(threadId, retry.id, "completed")));
    assert.deepEqual((yield* state).modelSelection, backup);
    assert.isUndefined((yield* state).onBackup);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["the switch to the backup", "a check that confirms the outage"] as const)(
  "keeps a pick of the backup that lands right after %s",
  (moment) =>
    Effect.gen(function* () {
      const signIn = { signedIn: moment === "a check that confirms the outage" };
      const { orchestrator, projections, threadId, send, end, state } = yield* setup(
        `thread:backup-picked-after-${moment.length}`,
        backup,
      );
      const pick = picks(threadId, backup).pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
        Effect.orDie,
      );
      const backupModel = yield* makeNukoBackupModel(projections, {
        ...orchestrator,
        dispatch: (command) =>
          command.type === "message.dispatch" && moment === "the switch to the backup"
            ? orchestrator.dispatch(command).pipe(Effect.tap(pick))
            : command.type === "thread.metadata.update" && command.nukoBotChain?.onBackup != null
              ? pick.pipe(Effect.andThen(orchestrator.dispatch(command)))
              : orchestrator.dispatch(command),
      }).pipe(Effect.provide(registry(signIn)));
      yield* send;
      const failed = yield* end("failed", "transport_error");
      yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
      signIn.signedIn = false;
      const retry = yield* end("completed");
      yield* joined(backupModel.onRunSettled(settled(threadId, retry.id, "completed")));
      signIn.signedIn = true;
      yield* SlowClock.adjust("1 hour");
      yield* send;
      const next = yield* end("completed");
      yield* joined(backupModel.onRunSettled(settled(threadId, next.id, "completed")));
      assert.deepEqual((yield* state).modelSelection, backup);
      assert.isUndefined((yield* state).onBackup);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a backup picked by hand after a restart, when the main provider is back", () =>
  Effect.gen(function* () {
    const signIn = { signedIn: false };
    const { orchestrator, projections, threadId, send, end, state } = yield* setup(
      "thread:backup-picked-then-restart",
      backup,
    );
    const startServer = makeNukoBackupModel(projections, orchestrator).pipe(
      Effect.provide(registry(signIn)),
    );
    const before = yield* startServer;
    yield* send;
    const failed = yield* end("failed");
    yield* joined(before.onRunSettled(settled(threadId, failed.id, "failed")));
    yield* end("completed");
    assert.deepEqual((yield* state).onBackup?.main, main);
    yield* picks(threadId, backup);

    const after = yield* startServer;
    signIn.signedIn = true;
    yield* send;
    const next = yield* end("completed");
    yield* joined(after.onRunSettled(settled(threadId, next.id, "completed")));
    assert.deepEqual((yield* state).modelSelection, backup);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves a newer switch to the backup alone when it clears an older one", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, threadId, send, end, state } = yield* setup(
      "thread:backup-late-clear",
      backup,
    );
    const onBackup = (since: string) =>
      orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`on-backup:${since}`),
          threadId,
          nukoBotChain: { onBackup: { main, backup, reason: "signed_out", since } },
        })
        .pipe(Effect.orDie);
    const backupModel = yield* makeNukoBackupModel(projections, {
      ...orchestrator,
      dispatch: (command) =>
        (command.type === "thread.metadata.update"
          ? onBackup("2026-12-02T00:00:00.000Z")
          : Effect.void
        ).pipe(Effect.andThen(orchestrator.dispatch(command))),
    }).pipe(Effect.provide(registry({ signedIn: false })));
    yield* picks(threadId, picked);
    yield* onBackup("2026-12-01T00:00:00.000Z");
    yield* send;
    const run = yield* end("completed");
    yield* joined(backupModel.onRunSettled(settled(threadId, run.id, "completed")));
    assert.equal((yield* state).onBackup?.since, "2026-12-02T00:00:00.000Z");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("returns to the owner's pick when that model fails too, not to the one before it", () =>
  Effect.gen(function* () {
    const signIn = { signedIn: false };
    const { orchestrator, projections, threadId, send, end, state } = yield* setup(
      "thread:backup-picked-fails",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator).pipe(
      Effect.provide(registry(signIn)),
    );
    yield* send;
    const failed = yield* end("failed");
    yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
    const retry = yield* end("completed");
    yield* joined(backupModel.onRunSettled(settled(threadId, retry.id, "completed")));
    assert.deepEqual((yield* state).modelSelection, backup);

    yield* picks(threadId, picked);
    yield* send;
    const again = yield* end("failed");
    yield* joined(backupModel.onRunSettled(settled(threadId, again.id, "failed")));
    assert.deepEqual((yield* state).modelSelection, backup);

    signIn.signedIn = true;
    const last = yield* end("completed");
    yield* joined(backupModel.onRunSettled(settled(threadId, last.id, "completed")));
    assert.deepEqual((yield* state).modelSelection, picked);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["stopped by the filter", "stopped, then failed in an outage"] as const)(
  "never sends a turn to the backup model that was %s",
  (kind) =>
    Effect.gen(function* () {
      const { orchestrator, projections, threadId, send, end, state } = yield* setup(
        `thread:backup-safety-${kind.length}`,
        backup,
      );
      const events = yield* EventSink.EventSinkV2;
      const backupModel = yield* makeNukoBackupModel(projections, orchestrator).pipe(
        Effect.provide(registry({ signedIn: false })),
      );
      const run = yield* send;
      const now = yield* DateTime.now;
      if (kind !== "stopped by the filter")
        yield* events.write({
          events: [
            {
              id: EventId.make(`notice:${run.id}`),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`notice:${run.id}`),
                type: "system_notice",
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  nativeId: `${NUKO_SAFETY_NOTICE_PREFIX}${run.id}`,
                  strength: "weak",
                },
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: "Stopped",
                message: "Stopped",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
      const failed =
        kind === "stopped by the filter"
          ? yield* end("failed", "provider_error", undefined, NUKO_SAFETY_STOP_CODE)
          : yield* end("failed", "transport_error");
      yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
      assert.lengthOf((yield* state).runs, 1);
      assert.deepEqual((yield* state).modelSelection, main);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves a Bot without a backup, a failed backup turn, or a stopped turn for Alex", () =>
  Effect.gen(function* () {
    const signIn = { signedIn: false };
    const plain = yield* setup("thread:backup-plain", undefined);
    const forPlain = yield* makeNukoBackupModel(plain.projections, plain.orchestrator).pipe(
      Effect.provide(registry(signIn)),
    );
    yield* plain.send;
    const failed = yield* plain.end("failed");
    yield* joined(forPlain.onRunSettled(settled(plain.threadId, failed.id, "failed")));
    assert.lengthOf((yield* plain.state).runs, 1);

    const nico = yield* setup("thread:backup-twice", backup);
    const forNico = yield* makeNukoBackupModel(nico.projections, nico.orchestrator).pipe(
      Effect.provide(registry(signIn)),
    );
    yield* nico.send;
    const first = yield* nico.end("failed");
    yield* joined(forNico.onRunSettled(settled(nico.threadId, first.id, "failed")));
    yield* nico.orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`backup-change:${nico.threadId}`),
      threadId: nico.threadId,
      nukoBotChain: { backupModel: { instanceId: codex, model: "gpt-6-luna" } },
    });
    const retry = yield* nico.end("failed", "transport_error");
    yield* joined(forNico.onRunSettled(settled(nico.threadId, retry.id, "failed")));
    assert.lengthOf((yield* nico.state).runs, 2);

    const stopped = yield* setup("thread:backup-stopped", backup);
    const forStopped = yield* makeNukoBackupModel(stopped.projections, stopped.orchestrator).pipe(
      Effect.provide(registry(signIn)),
    );
    yield* stopped.send;
    const failedStopped = yield* stopped.end("failed");
    yield* stopped.orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`stop:${stopped.threadId}`),
      threadId: stopped.threadId,
    });
    yield* joined(forStopped.onRunSettled(settled(stopped.threadId, failedStopped.id, "failed")));
    assert.lengthOf((yield* stopped.state).runs, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stays on the owner's pick when an earlier agent fails to collect its report", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, threadId, send, end, state } = yield* setup(
      "thread:backup-report",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator).pipe(
      Effect.provide(registry({ signedIn: false })),
    );
    const first = yield* send;
    yield* end("completed");
    const pick = { instanceId: codex, model: "gpt-6-luna" } satisfies ModelSelection;
    yield* picks(threadId, pick);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:report"),
      threadId,
      messageId: MessageId.make("message:report"),
      text: "BUILD_DONE",
      attachments: [],
      nukoHolder: { providerThreadId: first.providerThreadId!, modelSelection: main },
      dispatchMode: { type: "defer_start" },
      createdBy: "agent",
      creationSource: "provider",
    });
    const report = yield* end("failed");
    assert.deepEqual(report.modelSelection, main);
    yield* joined(backupModel.onRunSettled(settled(threadId, report.id, "failed")));
    const { runs, modelSelection, onBackup } = yield* state;
    assert.lengthOf(runs, 2);
    assert.deepEqual(modelSelection, pick);
    assert.isUndefined(onBackup);
  }).pipe(Effect.provide(layerTest)),
);

const routineModel = { instanceId: claude, model: "claude-sonnet-4-5" } satisfies ModelSelection;
const probedRegistry = (probed: ReadonlyArray<ServerProvider>, probes: Array<string>) =>
  Layer.mock(ProviderRegistry)({
    getProviders: Effect.succeed(probed),
    refreshInstance: (instanceId) =>
      Effect.sync(() => probes.push(instanceId)).pipe(Effect.as(probed)),
    streamChanges: Stream.empty,
  });
const stale = [provider(claude, [main.model]), provider(codex, [backup.model])];

it.effect("runs a routine on its own model when probing again finds it", () =>
  Effect.gen(function* () {
    const probes: Array<string> = [];
    const resolved = yield* nukoResolveRoutineModel(stale, routineModel, null).pipe(
      Effect.provide(
        probedRegistry(
          [provider(claude, [main.model, routineModel.model]), provider(codex, [backup.model])],
          probes,
        ),
      ),
    );
    assert.isNull(resolved);
    assert.deepEqual(probes, [claude]);
  }),
);

it.effect(
  "fails a routine whose model is gone and that has no fallback, never using the Bot's",
  () =>
    Effect.gen(function* () {
      const probes: Array<string> = [];
      const error = yield* nukoResolveRoutineModel(stale, routineModel, null).pipe(
        Effect.provide(probedRegistry(stale, probes)),
        Effect.flip,
      );
      assert.instanceOf(error, NukoRoutineModelUnavailableError);
      assert.include(error.message, "The routine's model claude-sonnet-4-5 isn't available");
      assert.deepEqual(probes, [claude]);
      const fallbackDown = yield* nukoResolveRoutineModel(stale, routineModel, backup).pipe(
        Effect.provide(
          probedRegistry(
            [provider(claude, [main.model]), provider(codex, [backup.model], "unauthenticated")],
            [],
          ),
        ),
        Effect.flip,
      );
      assert.instanceOf(fallbackDown, NukoRoutineModelUnavailableError);
    }),
);

it.effect("runs a routine whose model is gone on the fallback its owner set", () =>
  Effect.gen(function* () {
    const resolved = yield* nukoResolveRoutineModel(stale, routineModel, backup).pipe(
      Effect.provide(probedRegistry(stale, [])),
    );
    assert.deepEqual(resolved?.modelSelection, backup);
    assert.include(resolved?.note ?? "", "its fallback model, gpt-6.2-sol");
  }),
);

it.effect("moves the queue on once the backup's turn finishes", () =>
  Effect.gen(function* () {
    const signIn = { signedIn: false };
    const { orchestrator, projections, threadId, end, state } = yield* setup(
      "thread:backup-queue",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator).pipe(
      Effect.provide(registry(signIn)),
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`wake:${threadId}`),
      threadId,
      messageId: MessageId.make(`wake:${threadId}`),
      text: "A worker finished.",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "system",
      creationSource: "server",
    });
    const active = (yield* state).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`queued:${threadId}`),
      threadId,
      messageId: MessageId.make(`queued:${threadId}`),
      text: "And the logs.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    const failed = yield* end("failed", "provider_error", active.id);
    yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
    const queuedId = MessageId.make(`queued:${threadId}`);
    const queued = state.pipe(
      Effect.map(({ runs }) => runs.find((run) => run.userMessageId === queuedId)?.status),
    );
    assert.strictEqual(yield* queued, "queued");
    const retry = (yield* state).runs.find((run) => run.manualContinuationOfRunId === failed.id)!;
    yield* end("completed", "provider_error", retry.id);
    yield* joined(backupModel.onRunSettled(settled(threadId, retry.id, "completed")));
    assert.notStrictEqual(yield* queued, "queued");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("runs what Alex wrote next when the backup cannot take the failed turn", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, threadId, end, state } = yield* setup(
      "thread:backup-declines",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator).pipe(
      Effect.provide(
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([]),
          refreshInstance: () => Effect.succeed([]),
          streamChanges: Stream.empty,
        }),
      ),
    );
    const write = (
      name: string,
      by: "user" | "agent",
      type: "defer_start" | "queue_after_active",
    ) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(name),
        threadId,
        messageId: MessageId.make(name),
        text: name,
        attachments: [],
        dispatchMode: { type },
        createdBy: by,
        creationSource: by === "user" ? "web" : "server",
      });
    const runOf = (name: string) =>
      state.pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === name)!));
    yield* write("wake", "agent", "defer_start");
    yield* write("from-a-bot", "agent", "queue_after_active");
    yield* write("from-alex", "user", "queue_after_active");
    const failed = yield* end("failed", "transport_error", (yield* runOf("wake")).id);
    yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
    assert.notStrictEqual((yield* runOf("from-alex")).status, "queued");
    const fromABot = yield* runOf("from-a-bot");
    assert.strictEqual(fromABot.status, "queued");
    assert.notStrictEqual(fromABot.queueHeld, true);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a message Alex held when a card's answer continues on the backup", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, threadId, end, state } = yield* setup(
      "thread:backup-card",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator).pipe(
      Effect.provide(registry({ signedIn: false })),
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`wake:${threadId}`),
      threadId,
      messageId: MessageId.make(`wake:${threadId}`),
      text: "A worker finished.",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "system",
      creationSource: "server",
    });
    const active = (yield* state).runs.at(-1)!;
    const heldId = MessageId.make(`queued:${threadId}`);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`queued:${threadId}`),
      threadId,
      messageId: heldId,
      text: "And the logs.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    const events = yield* EventSink.EventSinkV2;
    const held = (yield* state).runs.find((run) => run.userMessageId === heldId)!;
    yield* events.write({
      events: [
        {
          id: EventId.make(`hold:${held.id}`),
          type: "run.updated",
          threadId,
          occurredAt: yield* DateTime.now,
          payload: { ...held, queueHeld: true },
        },
      ],
    });
    yield* end("completed", "provider_error", active.id);
    const answerId = nukoQuestionAnswerMessageId("question-1", 0);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(answerId),
      threadId,
      messageId: answerId,
      text: "A",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
      createdBy: "user",
      creationSource: "web",
    });
    const answer = (yield* state).runs.find((run) => run.userMessageId === answerId)!;
    const failed = yield* end("failed", "provider_error", answer.id);
    yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
    const retry = (yield* state).runs.find((run) => run.manualContinuationOfRunId === failed.id)!;
    yield* end("completed", "provider_error", retry.id);
    yield* joined(backupModel.onRunSettled(settled(threadId, retry.id, "completed")));
    const heldNow = (yield* state).runs.find((run) => run.userMessageId === heldId)!;
    assert.strictEqual(heldNow.status, "queued");
    assert.isTrue(heldNow.queueHeld);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps another card's answer Alex held with Stop when a sent-again card fails over", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, threadId, end, state } = yield* setup(
      "thread:backup-stop",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator).pipe(
      Effect.provide(registry({ signedIn: false })),
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`wake:${threadId}`),
      threadId,
      messageId: MessageId.make(`wake:${threadId}`),
      text: "A worker finished.",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "system",
      creationSource: "server",
    });
    const active = (yield* state).runs.at(-1)!;
    const queueAnswer = (questionId: string) =>
      Effect.gen(function* () {
        const id = nukoQuestionAnswerMessageId(questionId, 0);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: id,
          text: questionId,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          explicitQueue: true,
          createdBy: "user",
          creationSource: "web",
        });
        return (yield* state).runs.find((run) => run.userMessageId === id)!;
      });
    const first = yield* queueAnswer("question-a");
    const second = yield* queueAnswer("question-b");
    const events = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* events.write({
      events: [
        {
          id: EventId.make(`stop:${active.id}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`stop:${active.id}`),
            type: "run_interrupt_request",
            threadId,
            runId: active.id,
            nodeId: active.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 3,
            status: "completed",
            title: "Interrupt requested",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            message: "Stopped by user",
          },
        },
        ...[first, second].map((run) => ({
          id: EventId.make(`hold:${run.id}`),
          type: "run.updated" as const,
          threadId,
          occurredAt: now,
          payload: { ...run, queueHeld: true },
        })),
      ],
    });
    yield* end("completed", "provider_error", active.id);
    yield* events.write({
      events: [
        {
          id: EventId.make(`start:${first.id}`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: { ...first, queueHeld: false, status: "running" },
        },
      ],
    });
    const failed = yield* end("failed", "provider_error", first.id);
    yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
    const retry = (yield* state).runs.find((run) => run.manualContinuationOfRunId === failed.id)!;
    yield* end("completed", "provider_error", retry.id);
    yield* joined(backupModel.onRunSettled(settled(threadId, retry.id, "completed")));
    const heldNow = (yield* state).runs.find((run) => run.id === second.id)!;
    assert.strictEqual(heldNow.status, "queued");
    assert.isTrue(heldNow.queueHeld);
  }).pipe(Effect.provide(layerTest)),
);

it("preserves guest and senderThreadId starter origins on backup continuations", () => {
  const guestRun = { userMessageId: "guest:1" } as unknown as OrchestrationV2Run;
  const forwarded = {
    id: "guest:1",
    createdBy: "user",
    creationSource: "web",
    context: {
      version: 1,
      guest: {
        guestMessageId: GuestMessageId.make("guest-message:1"),
        name: "Visitor",
        text: "Hi",
      },
      records: [],
    },
  } as unknown as OrchestrationV2ConversationMessage;
  const guestOrigin = nukoBackupStarterOrigin(guestRun, [forwarded]);
  assert.equal(guestOrigin.createdBy, "user");
  assert.isFalse(nukoIsOwnerMessage({ ...guestOrigin, context: undefined } as never));

  const sender = ThreadId.make("thread:other-bot");
  const agentRun = { userMessageId: "agent:1" } as unknown as OrchestrationV2Run;
  const agentOrigin = nukoBackupStarterOrigin(agentRun, [
    {
      id: "agent:1",
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: sender,
    } as unknown as OrchestrationV2ConversationMessage,
  ]);
  assert.equal(agentOrigin.senderThreadId, sender);
});

it.effect("honors project provider disable overrides for both failover and return to main", () =>
  Effect.gen(function* () {
    const signIn = { signedIn: false };
    const disabled = { codex: true, claude: false };
    const settingsLayer = Layer.mock(ServerSettingsService)({
      getSettings: Effect.sync(
        () =>
          ({
            providerInstances: {},
            projectSettingsOverrides: {
              [ProjectId.make("project:scratch")]: {
                providerInstances: {
                  ...(disabled.codex ? { [codex]: { enabled: false } } : {}),
                  ...(disabled.claude ? { [claude]: { enabled: false } } : {}),
                },
              },
            },
          }) as unknown as ServerSettings,
      ),
    });

    const blocked = yield* setup("thread:backup-project-off", backup);
    const forBlocked = yield* makeNukoBackupModel(blocked.projections, blocked.orchestrator).pipe(
      Effect.provide(Layer.merge(registry(signIn), settingsLayer)),
    );
    yield* blocked.send;
    const f1 = yield* blocked.end("failed");
    yield* joined(forBlocked.onRunSettled(settled(blocked.threadId, f1.id, "failed")));
    assert.lengthOf((yield* blocked.state).runs, 1);

    disabled.codex = false;
    const stay = yield* setup("thread:backup-main-off", backup);
    const forStay = yield* makeNukoBackupModel(stay.projections, stay.orchestrator).pipe(
      Effect.provide(Layer.merge(registry(signIn), settingsLayer)),
    );
    yield* stay.send;
    const f2 = yield* stay.end("failed");
    yield* joined(forStay.onRunSettled(settled(stay.threadId, f2.id, "failed")));
    assert.deepEqual((yield* stay.state).modelSelection, backup);
    disabled.claude = true;
    signIn.signedIn = true;
    const retry = yield* stay.end("completed");
    yield* joined(forStay.onRunSettled(settled(stay.threadId, retry.id, "completed")));
    assert.deepEqual((yield* stay.state).modelSelection, backup);
  }).pipe(Effect.provide(layerTest)),
);
