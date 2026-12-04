import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  GuestMessageId,
  EventId,
  MessageId,
  type MilestoneEvent,
  type ModelSelection,
  type NukoChainConfig,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  makeNukoBackupModel,
  nukoBackupStarterOrigin,
  nukoRoutineModelFallback,
} from "./backupModel.ts";
import { nukoQuestionAnswerMessageId } from "./botChat/answerMessage.ts";
import { nukoIsJulioMessage } from "./julioMessage.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const main = { instanceId: claude, model: "claude-opus-5-5" } satisfies ModelSelection;
const backup = { instanceId: codex, model: "gpt-6.2-sol" } satisfies ModelSelection;

const adapter = (instanceId: ProviderInstanceId, driver: string) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed"),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];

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

/** The provider check as the registry would answer it; `signedIn` flips Claude's sign-in. */
const registry = (state: { signedIn: boolean }) => {
  const snapshot = () => [
    provider(claude, [main.model], state.signedIn ? "authenticated" : "unauthenticated"),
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
    /** Ends the latest run; a failure carries the error a signed-out provider leaves. */
    const end = (
      status: "failed" | "completed",
      failureClass: "provider_error" | "transport_error" = "provider_error",
      runId?: string,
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
                        code: null,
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
  "continues a signed-out Bot's failed turn once on its backup, then returns to its main model",
  () =>
    Effect.gen(function* () {
      const signIn = { signedIn: false };
      const { orchestrator, projections, threadId, send, end, state } = yield* setup(
        "thread:backup-nico",
        backup,
      );
      const backupModel = yield* makeNukoBackupModel(projections, orchestrator.dispatch).pipe(
        Effect.provide(registry(signIn)),
      );
      yield* send;
      const failed = yield* end("failed");
      yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));

      const retried = yield* state;
      const retry = retried.runs.at(-1)!;
      assert.lengthOf(retried.runs, 2);
      assert.equal(retry.manualContinuationOfRunId, failed.id);
      // It continues Julio's own request, so it is still his.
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

      // A settle seen again does not retry twice.
      yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
      assert.lengthOf((yield* state).runs, 2);

      // Still signed out: the finished backup turn leaves the Bot on its backup.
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
      const after = yield* send;
      assert.deepEqual(after.modelSelection, main);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves a Bot without a backup, or a failed backup turn, for Julio", () =>
  Effect.gen(function* () {
    const signIn = { signedIn: false };
    const plain = yield* setup("thread:backup-plain", undefined);
    const forPlain = yield* makeNukoBackupModel(
      plain.projections,
      plain.orchestrator.dispatch,
    ).pipe(Effect.provide(registry(signIn)));
    yield* plain.send;
    const failed = yield* plain.end("failed");
    yield* joined(forPlain.onRunSettled(settled(plain.threadId, failed.id, "failed")));
    assert.lengthOf((yield* plain.state).runs, 1);

    const nico = yield* setup("thread:backup-twice", backup);
    const forNico = yield* makeNukoBackupModel(nico.projections, nico.orchestrator.dispatch).pipe(
      Effect.provide(registry(signIn)),
    );
    yield* nico.send;
    const first = yield* nico.end("failed");
    yield* joined(forNico.onRunSettled(settled(nico.threadId, first.id, "failed")));
    // A backup changed while its retry runs does not earn that retry a second one.
    yield* nico.orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`backup-change:${nico.threadId}`),
      threadId: nico.threadId,
      nukoBotChain: { backupModel: { instanceId: codex, model: "gpt-6-luna" } },
    });
    const retry = yield* nico.end("failed", "transport_error");
    yield* joined(forNico.onRunSettled(settled(nico.threadId, retry.id, "failed")));
    assert.lengthOf((yield* nico.state).runs, 2);
  }).pipe(Effect.provide(layerTest)),
);

it("runs a routine whose model is gone on its Bot's model, and says so", () => {
  const routineModel = { instanceId: claude, model: "claude-sonnet-4-5" } satisfies ModelSelection;
  const providers = [provider(claude, [main.model]), provider(codex, [backup.model])];
  const fallback = nukoRoutineModelFallback(providers, routineModel, main);
  assert.deepEqual(fallback?.modelSelection, main);
  assert.include(fallback?.note ?? "", "claude-sonnet-4-5");
  // Signed out is not a removed model: the routine keeps its own and fails as before.
  assert.isNull(
    nukoRoutineModelFallback(
      [provider(claude, [main.model], "unauthenticated"), provider(codex, [backup.model])],
      routineModel,
      backup,
    ),
  );
  assert.isNull(nukoRoutineModelFallback(providers, main, backup));
});

it.effect(
  "retries a turn whose provider failed before it started, and keeps the way back when the backup setting changes",
  () =>
    Effect.gen(function* () {
      const signIn = { signedIn: false };
      const { orchestrator, projections, threadId, send, end, state } = yield* setup(
        "thread:backup-prestart",
        backup,
      );
      const backupModel = yield* makeNukoBackupModel(projections, orchestrator.dispatch).pipe(
        Effect.provide(registry(signIn)),
      );
      yield* send;
      const failed = yield* end("failed");
      const failedRun = (yield* state).runs.find((run) => run.id === failed.id)!;
      const retrying = yield* backupModel.onDomainEvent({
        type: "run.updated",
        threadId,
        payload: failedRun,
      } as unknown as Parameters<typeof backupModel.onDomainEvent>[0]);
      if (retrying !== undefined) yield* Fiber.join(retrying);
      const retried = yield* state;
      assert.lengthOf(retried.runs, 2);
      assert.deepEqual(retried.modelSelection, backup);

      // Julio turns the backup off while the Bot is on it: it still goes back once Claude answers.
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`backup-off:${threadId}`),
        threadId,
        nukoBotChain: { backupModel: null },
      });
      const retry = yield* end("completed");
      signIn.signedIn = true;
      yield* joined(backupModel.onRunSettled(settled(threadId, retry.id, "completed")));
      const recovered = yield* state;
      assert.deepEqual(recovered.modelSelection, main);
      assert.isUndefined(recovered.onBackup);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("moves the queue on once the backup's turn finishes", () =>
  Effect.gen(function* () {
    const signIn = { signedIn: false };
    const { orchestrator, projections, threadId, end, state } = yield* setup(
      "thread:backup-queue",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator.dispatch).pipe(
      Effect.provide(registry(signIn)),
    );
    // A wake: a continuation of Julio's own message releases the queue by itself.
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
    const queueHeld = state.pipe(
      Effect.map(({ runs }) => runs.find((run) => run.userMessageId === queuedId)?.queueHeld),
    );
    assert.isTrue(yield* queueHeld);
    const retry = (yield* state).runs.find((run) => run.manualContinuationOfRunId === failed.id)!;
    yield* end("completed", "provider_error", retry.id);
    yield* joined(backupModel.onRunSettled(settled(threadId, retry.id, "completed")));
    assert.notStrictEqual(yield* queueHeld, true);
  }).pipe(Effect.provide(layerTest)),
);

// Codex round 4 on the card rework: a card's answer started alone past a message Julio held with
// Stop, then the backup's queue release freed that message too.
it.effect("keeps a message Julio held when a card's answer continues on the backup", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, threadId, end, state } = yield* setup(
      "thread:backup-card",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator.dispatch).pipe(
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
    // Julio pressed Stop: the turn ends and his queued message is held.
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
    // His answer on a card starts on the idle Bot by itself, past the held message.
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

// A Codex review found the backup's queue release started another card's answer that Julio held
// with Stop, after Send again started one card alone and its turn failed over.
it.effect(
  "keeps another card's answer Julio held with Stop when a sent-again card fails over",
  () =>
    Effect.gen(function* () {
      const { orchestrator, projections, threadId, end, state } = yield* setup(
        "thread:backup-stop",
        backup,
      );
      const backupModel = yield* makeNukoBackupModel(projections, orchestrator.dispatch).pipe(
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
      // Julio presses Stop on the busy turn: it records his Stop and holds both answers.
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
      // Send again on the first card alone starts its held run; its main provider fails.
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

it.effect("keeps another agent's message in the chat when its turn continues on the backup", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, threadId, end, state } = yield* setup(
      "thread:backup-agent",
      backup,
    );
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator.dispatch).pipe(
      Effect.provide(registry({ signedIn: false })),
    );
    const sender = ThreadId.make("thread:other-bot");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`agent:${threadId}`),
      threadId,
      messageId: MessageId.make(`agent:${threadId}`),
      text: "Can you check the deploy?",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: sender,
    });
    const failed = yield* end("failed");
    yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
    const retry = (yield* state).runs.find((run) => run.manualContinuationOfRunId === failed.id)!;
    const continuation = (yield* orchestrator.getThreadProjection(threadId)).messages.find(
      (message) => message.id === retry.userMessageId,
    );
    assert.equal(continuation?.senderThreadId, sender);
  }).pipe(Effect.provide(layerTest)),
);

it("keeps a guest's forwarded message a guest's on the backup", () => {
  const run = { userMessageId: "guest:1" } as unknown as OrchestrationV2Run;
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
  const origin = nukoBackupStarterOrigin(run, [forwarded]);
  assert.equal(origin.createdBy, "user");
  assert.isFalse(nukoIsJulioMessage({ ...origin, context: undefined } as never));
});

it.effect("leaves a stopped turn stopped", () =>
  Effect.gen(function* () {
    const stopped = yield* setup("thread:backup-stopped", backup);
    const forStopped = yield* makeNukoBackupModel(
      stopped.projections,
      stopped.orchestrator.dispatch,
    ).pipe(Effect.provide(registry({ signedIn: false })));
    yield* stopped.send;
    const failedRun = yield* stopped.end("failed");
    yield* stopped.orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`stop:${stopped.threadId}`),
      threadId: stopped.threadId,
    });
    yield* joined(forStopped.onRunSettled(settled(stopped.threadId, failedRun.id, "failed")));
    assert.lengthOf((yield* stopped.state).runs, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not start a backup its project turned off", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, threadId, send, end, state } = yield* setup(
      "thread:backup-project-off",
      backup,
    );
    const projectOff = Layer.mock(ServerSettingsService)({
      getSettings: Effect.succeed({
        providerInstances: {},
        projectSettingsOverrides: {
          [ProjectId.make("project:scratch")]: {
            providerInstances: { [codex]: { enabled: false } },
          },
        },
      } as unknown as ServerSettings),
    });
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator.dispatch).pipe(
      Effect.provide(Layer.merge(registry({ signedIn: false }), projectOff)),
    );
    yield* send;
    const failed = yield* end("failed");
    yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
    assert.lengthOf((yield* state).runs, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stays on the backup while its project has the main provider turned off", () =>
  Effect.gen(function* () {
    const signIn = { signedIn: false };
    const project = { mainOff: false };
    const { orchestrator, projections, threadId, send, end, state } = yield* setup(
      "thread:backup-main-off",
      backup,
    );
    const settingsLayer = Layer.mock(ServerSettingsService)({
      getSettings: Effect.sync(
        () =>
          ({
            providerInstances: {},
            projectSettingsOverrides: project.mainOff
              ? {
                  [ProjectId.make("project:scratch")]: {
                    providerInstances: { [claude]: { enabled: false } },
                  },
                }
              : {},
          }) as unknown as ServerSettings,
      ),
    });
    const backupModel = yield* makeNukoBackupModel(projections, orchestrator.dispatch).pipe(
      Effect.provide(Layer.merge(registry(signIn), settingsLayer)),
    );
    yield* send;
    const failed = yield* end("failed");
    yield* joined(backupModel.onRunSettled(settled(threadId, failed.id, "failed")));
    assert.deepEqual((yield* state).modelSelection, backup);
    project.mainOff = true;
    signIn.signedIn = true;
    const retry = yield* end("completed");
    yield* joined(backupModel.onRunSettled(settled(threadId, retry.id, "completed")));
    assert.deepEqual((yield* state).modelSelection, backup);
  }).pipe(Effect.provide(layerTest)),
);
