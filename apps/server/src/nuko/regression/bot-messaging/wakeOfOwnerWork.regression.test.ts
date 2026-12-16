import { assert, it } from "@effect/vitest";
import {
  botChatRunIds,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  type RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { nukoMessaged } from "../../notifications/messagedKind.ts";
import { readNukoChatRunIds } from "../../nukoChatRunIds.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const providerThreadId = ProviderThreadId.make("provider-thread:owner-wake");
const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("These checks run no provider session."),
};
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProviderReplayHarness.layerWithRegistry(
    { name: "nuko-owner-wake" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const dispatch = (
  bot: ThreadId,
  messageId: string,
  text: string,
  sender:
    | { readonly createdBy: "user"; readonly creationSource: "mobile" }
    | {
        readonly createdBy: "agent";
        readonly creationSource: "server";
        readonly scheduledTaskId: ScheduledTaskId;
      },
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`dispatch:${messageId}`),
      threadId: bot,
      messageId: MessageId.make(messageId),
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      ...sender,
    });
    const projection = yield* orchestrator.getThreadProjection(bot);
    return projection.runs.find((run) => run.userMessageId === messageId)!.id;
  });

const wakeReporting = (bot: ThreadId, sources: ReadonlyArray<RunId>, summary: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const committed = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event: OrchestrationV2DomainEvent) =>
          event.type === "run.created" && event.threadId === bot,
      ),
      Stream.take(1),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    yield* requests.offer({
      threadId: bot,
      providerThreadId,
      driver,
      detail: summary,
      notification: { source: { kind: "command" }, outcome: "completed", summary },
      backgroundContinuationSources: sources.map((runId) => ({ runId })),
    });
    yield* Fiber.join(committed);
    const projection = yield* orchestrator.getThreadProjection(bot);
    const wake = projection.runs.find((run) =>
      projection.messages.some(
        (message) => message.id === run.userMessageId && message.notification?.summary === summary,
      ),
    )!;
    const now = yield* DateTime.now;
    const reply = "Stay on Opus 5.5: it never sent money to the wrong fund.";
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make(`evt:${wake.id}:reply`),
          type: "message.updated",
          threadId: bot,
          runId: wake.id,
          occurredAt: now,
          payload: {
            id: MessageId.make(`msg:${wake.id}:reply`),
            threadId: bot,
            runId: wake.id,
            nodeId: null,
            role: "assistant",
            text: reply,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    const starter = projection.messages.find((message) => message.id === wake.userMessageId);
    const messaged = yield* nukoMessaged(
      yield* ProjectionStore.ProjectionStoreV2,
      bot,
      wake.id,
      starter,
    );
    const sql = yield* SqlClient.SqlClient;
    return {
      inServerChat: (yield* readNukoChatRunIds(sql, bot, [wake.id])).includes(wake.id),
      inClientChat: botChatRunIds(projection).has(wake.id),
      shownToOwner: messaged.nukoBotChain.messagePreview ?? null,
      priority: messaged.nukoBotChain.messagedPriority ?? null,
    };
  });

const setUp = Effect.fnUntraced(function* (name: string) {
  const bot = ThreadId.make(`thread:owner-wake-${name}`);
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${bot}`),
    threadId: bot,
    projectId: ProjectId.make("project:owner-wake"),
    title: "JWC",
    modelSelection: { instanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "server",
    botConfig: { enabled: true, muteChildren: false },
  });
  const owner = yield* dispatch(bot, `msg:${name}:owner`, "Test Opus, Sonnet and Haiku", {
    createdBy: "user",
    creationSource: "mobile",
  });
  const routine = (task: string) =>
    dispatch(bot, `routine-wake:${name}:${task}`, `Routine ${task} needs attention`, {
      createdBy: "agent",
      creationSource: "server",
      scheduledTaskId: ScheduledTaskId.make(`scheduled-task:${task}`),
    });
  return { bot, owner, mail: yield* routine("mail"), sentry: yield* routine("sentry") };
});

it.layer(layerTest)("wakes that report background work from several turns", (it) => {
  // Regression for #174
  it.effect(
    "#174 shows the owner a wake that reports his turn's work with work a private turn began",
    () =>
      Effect.gen(function* () {
        const { bot, owner, mail } = yield* setUp("mixed");
        const shown = yield* wakeReporting(
          bot,
          [owner, mail],
          'Command "eval.py" and command "repeat.py" finished',
        );
        assert.deepEqual(shown, {
          inServerChat: true,
          inClientChat: true,
          shownToOwner: "Stay on Opus 5.5: it never sent money to the wrong fund.",
          priority: "reply",
        });
      }).pipe(Effect.scoped),
  );

  // Regression for #174
  it.effect("#174 keeps a wake private when only private turns began the work it reports", () =>
    Effect.gen(function* () {
      const { bot, mail, sentry } = yield* setUp("private");
      const shown = yield* wakeReporting(
        bot,
        [mail, sentry],
        'Command "mail check" and command "sentry check" finished',
      );
      assert.deepEqual(shown, {
        inServerChat: false,
        inClientChat: false,
        shownToOwner: null,
        priority: null,
      });
    }).pipe(Effect.scoped),
  );
});
