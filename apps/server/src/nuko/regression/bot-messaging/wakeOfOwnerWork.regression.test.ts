import { beforeEach, assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { botChatRunIds, botFinalAnswerOnlyRunIds } from "@t3tools/contracts/bots";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { makeNukoBotProgress } from "../../botProgress.ts";
import { nukoGuardPrivateSend } from "../../notifications/listOnlySend.ts";
import { nukoLoadRunHumanReplies, nukoMessaged } from "../../notifications/messagedKind.ts";
import { readNukoChatRunIds } from "../../nukoChatRunIds.ts";
import { swapBotDecidesOffTheRecord } from "../../memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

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

const finalReply = "Stay on Opus 5.5: it never sent money to the wrong fund.";

type WakeStep =
  | { readonly reply: string; readonly phase?: "commentary" | "final_answer" }
  | { readonly command: string };

const writeSteps = (
  bot: ThreadId,
  runId: RunId,
  steps: ReadonlyArray<WakeStep>,
  firstOrdinal = 1,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const item = (step: WakeStep, ordinal: number) => ({
      id: TurnItemId.make(`item:${runId}:${ordinal}`),
      threadId: bot,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      title: null,
      status: "completed",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      ...("command" in step
        ? { type: "command_execution", input: step.command }
        : {
            type: "assistant_message",
            messageId: MessageId.make(`msg:${runId}:${ordinal}`),
            text: step.reply,
            streaming: false,
            ...(step.phase === undefined ? {} : { phase: step.phase }),
          }),
    });
    const events = steps.flatMap((step, index) => {
      const ordinal = firstOrdinal + index;
      return [
        ...("command" in step
          ? []
          : [
              {
                id: EventId.make(`evt:${runId}:message:${ordinal}`),
                type: "message.updated",
                threadId: bot,
                runId,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`msg:${runId}:${ordinal}`),
                  threadId: bot,
                  runId,
                  nodeId: null,
                  role: "assistant",
                  text: step.reply,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ]),
        {
          id: EventId.make(`evt:${runId}:item:${ordinal}`),
          type: "turn-item.updated",
          threadId: bot,
          runId,
          occurredAt: now,
          payload: item(step, ordinal),
        },
      ];
    }) as unknown as ReadonlyArray<OrchestrationV2DomainEvent>;
    yield* (yield* EventSink.EventSinkV2).write({ events } as never);
    return events;
  });

const shownFor = Effect.fnUntraced(function* (bot: ThreadId, runId: RunId) {
  const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(bot);
  const run = projection.runs.find((candidate) => candidate.id === runId)!;
  const starter = projection.messages.find((message) => message.id === run.userMessageId);
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const messaged = yield* nukoMessaged(store, bot, runId, starter);
  const replies = yield* nukoLoadRunHumanReplies(store, bot, runId, starter);
  const sql = yield* SqlClient.SqlClient;
  return {
    inServerChat: (yield* readNukoChatRunIds(sql, bot, [runId])).includes(runId),
    inClientChat: botChatRunIds(projection).has(runId),
    notified: replies.map((reply) => reply.text),
    shownToOwner: messaged.nukoBotChain.messagePreview ?? null,
    priority: messaged.nukoBotChain.messagedPriority ?? null,
  };
});

const wakeReporting = (
  bot: ThreadId,
  sources: ReadonlyArray<RunId>,
  summary: string,
  steps: ReadonlyArray<WakeStep> = [{ reply: finalReply }],
) =>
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
    const events = yield* writeSteps(bot, wake.id, steps);
    return { wake: wake.id, events, shown: yield* shownFor(bot, wake.id) };
  });

const usageLimitRetryOf = Effect.fnUntraced(function* (
  bot: ThreadId,
  wake: RunId,
  steps: ReadonlyArray<WakeStep>,
) {
  const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(bot);
  const parent = projection.runs.find((run) => run.id === wake)!;
  const {
    backgroundContinuationOfRunId: _background,
    backgroundContinuationLaunchItemId: _launch,
    nukoMixedOriginWake: _mixed,
    ...base
  } = parent;
  const retry = RunId.make(`${wake}:limit-retry`);
  const starter = MessageId.make(`limit-resume:${retry}`);
  const now = yield* DateTime.now;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`evt:${retry}:starter`),
        type: "message.updated",
        threadId: bot,
        runId: retry,
        occurredAt: now,
        payload: {
          id: starter,
          threadId: bot,
          runId: retry,
          nodeId: null,
          role: "user",
          text: "Continue where you left off.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "server",
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        id: EventId.make(`evt:${retry}:run`),
        type: "run.created",
        threadId: bot,
        runId: retry,
        occurredAt: now,
        payload: {
          ...base,
          id: retry,
          ordinal: parent.ordinal + 1,
          userMessageId: starter,
          usageLimitContinuationOfRunId: wake,
        },
      },
    ] as never,
  });
  yield* writeSteps(bot, retry, steps);
  return retry;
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

const joins = Effect.fnUntraced(function* (
  bot: ThreadId,
  run: RunId,
  who: "peer" | "owner",
  ordinal = 1,
) {
  const now = yield* DateTime.now;
  const id = MessageId.make(`msg:${run}:${who}`);
  const text = who === "peer" ? "Ana took this over" : "Also compare the fees";
  const fields = {
    threadId: bot,
    runId: run,
    nodeId: null,
    ...(who === "peer"
      ? {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread:owner-wake-peer"),
        }
      : { createdBy: "user", creationSource: "mobile" }),
    createdAt: now,
    updatedAt: now,
  };
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`evt:${run}:${who}`),
        type: "message.updated",
        threadId: bot,
        runId: run,
        occurredAt: now,
        payload: {
          ...fields,
          id,
          role: "user",
          text,
          attachments: [],
          streaming: false,
        },
      },
      {
        id: EventId.make(`evt:${run}:${who}-item`),
        type: "turn-item.updated",
        threadId: bot,
        runId: run,
        occurredAt: now,
        payload: {
          ...fields,
          id: TurnItemId.make(`item:${run}:${who}`),
          type: "user_message",
          messageId: id,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          title: null,
          text,
          attachments: [],
          inputIntent: "turn_start",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      },
    ] as never,
  });
});

it.layer(layerTest)("wakes that report background work from several turns", (it) => {
  // Regression for #178
  it.effect(
    "#178 shows the owner a wake that reports his turn's work with work a private turn began",
    () =>
      Effect.gen(function* () {
        const { bot, owner, mail } = yield* setUp("mixed");
        const { shown } = yield* wakeReporting(
          bot,
          [owner, mail],
          'Command "eval.py" and command "repeat.py" finished',
        );
        assert.deepEqual(shown, {
          inServerChat: true,
          inClientChat: true,
          notified: [finalReply],
          shownToOwner: finalReply,
          priority: "reply",
        });
      }).pipe(Effect.scoped),
  );

  const listsMixedFinding = Effect.fnUntraced(function* (name: string, secondRequest: string) {
    const { bot, owner, mail } = yield* setUp(name);
    const second = yield* dispatch(bot, `second:${name}`, secondRequest, {
      createdBy: "user",
      creationSource: "mobile",
    });
    const { wake, shown } = yield* wakeReporting(bot, [mail, owner, second], `${name} done`);
    assert.isTrue(shown.inServerChat);
    const { runs } = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(bot);
    assert.equal(runs.find((run) => run.id === wake)?.backgroundContinuationOfRunId, owner);
    return yield* nukoGuardPrivateSend("The backup disk is 81% full.", true).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        thread: { threadId: bot, bot: true },
        nukoCallerRun: { id: wake, enteredAt: 0 },
      } as never),
    );
  });

  // Regression for #400
  it.effect("#400 lists a finding from a mixed wake with nothing off the record", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* listsMixedFinding("mixed-open", "Is the disk full?"));
    }).pipe(Effect.scoped),
  );

  // Regression for #400
  it.effect("#400 keeps a mixed wake's finding off the list when one turn was off the record", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* listsMixedFinding("mixed-off", "Off the record: is the disk full?"));
    }).pipe(Effect.scoped),
  );

  // Regression for #178
  it.effect("#178 shows and notifies only a mixed wake's final answer, not its progress text", () =>
    Effect.gen(function* () {
      const { bot, owner, mail } = yield* setUp("progress");
      const { shown } = yield* wakeReporting(
        bot,
        [owner, mail],
        'Command "eval.py" and command "repeat.py" finished',
        [
          { reply: "Checking the mail routine's inbox first." },
          { command: "mail check" },
          { reply: finalReply },
        ],
      );
      assert.deepEqual(
        { notified: shown.notified, shownToOwner: shown.shownToOwner },
        { notified: [finalReply], shownToOwner: finalReply },
      );
    }).pipe(Effect.scoped),
  );

  // Regression for #178
  it.effect("#178 shows nothing from a mixed wake that ends without a final answer", () =>
    Effect.gen(function* () {
      const { bot, owner, mail } = yield* setUp("no-answer");
      const { shown } = yield* wakeReporting(
        bot,
        [owner, mail],
        'Command "eval.py" and command "repeat.py" finished',
        [{ reply: "Checking the mail routine's inbox first." }, { command: "mail check" }],
      );
      assert.deepEqual(
        { notified: shown.notified, shownToOwner: shown.shownToOwner },
        { notified: [], shownToOwner: null },
      );
    }).pipe(Effect.scoped),
  );

  // Regression for #178
  it.effect("#178 reports a mixed wake to the owner when a peer took his first turn over", () =>
    Effect.gen(function* () {
      const { bot, owner, mail } = yield* setUp("peer-took-first");
      yield* joins(bot, owner, "peer");
      const second = yield* dispatch(bot, "msg:peer-took-first:owner-2", "Also test Fable", {
        createdBy: "user",
        creationSource: "mobile",
      });
      const { shown } = yield* wakeReporting(
        bot,
        [owner, mail, second],
        'Command "eval.py", command "repeat.py" and command "fable.py" finished',
      );
      assert.deepEqual(
        { notified: shown.notified, shownToOwner: shown.shownToOwner, priority: shown.priority },
        { notified: [finalReply], shownToOwner: finalReply, priority: "reply" },
      );
    }).pipe(Effect.scoped),
  );

  // Regression for #178
  it.effect("#178 keeps a wake private when only private turns began the work it reports", () =>
    Effect.gen(function* () {
      const { bot, mail, sentry } = yield* setUp("private");
      const { shown } = yield* wakeReporting(
        bot,
        [mail, sentry],
        'Command "mail check" and command "sentry check" finished',
      );
      assert.deepEqual(shown, {
        inServerChat: false,
        inClientChat: false,
        notified: [],
        shownToOwner: null,
        priority: null,
      });
    }).pipe(Effect.scoped),
  );

  // Regression for #178
  it.effect("#178 a usage-limit retry of a mixed wake still shows only its final answer", () =>
    Effect.gen(function* () {
      const { bot, owner, mail } = yield* setUp("retry");
      const { wake } = yield* wakeReporting(
        bot,
        [owner, mail],
        'Command "eval.py" and command "repeat.py" finished',
        [{ reply: "Checking the mail routine's inbox first." }, { command: "mail check" }],
      );
      const retry = yield* usageLimitRetryOf(bot, wake, [
        { reply: "Reading the mail routine's notes." },
        { command: "mail notes" },
        { reply: finalReply },
      ]);
      const shown = yield* shownFor(bot, retry);
      assert.deepEqual(
        {
          inServerChat: shown.inServerChat,
          notified: shown.notified,
          shownToOwner: shown.shownToOwner,
        },
        { inServerChat: true, notified: [finalReply], shownToOwner: finalReply },
      );
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const window = (yield* store.getThreadSnapshotWindow(bot, { rowLimit: 200 })).projection;
      assert.deepEqual(
        [...(window.nukoFinalAnswerOnlyRunIds ?? [])].toSorted(),
        [wake, retry].toSorted(),
      );
      assert.deepEqual([...botFinalAnswerOnlyRunIds(window)].toSorted(), [wake, retry].toSorted());
      assert.isTrue(
        (window.nukoChatRunIds ?? []).every((id) => window.runs.some((run) => run.id === id)),
      );
    }).pipe(Effect.scoped),
  );

  // Regression for #178
  it.effect("#178 an owner joining a mixed wake lifts final-answer-only from its retry", () =>
    Effect.gen(function* () {
      const { bot, owner, mail } = yield* setUp("joined-retry");
      const { wake } = yield* wakeReporting(
        bot,
        [owner, mail],
        'Command "eval.py" and command "repeat.py" finished',
        [{ reply: finalReply }],
      );
      yield* joins(bot, wake, "owner", 10);
      const retry = yield* usageLimitRetryOf(bot, wake, [
        { reply: "The fees match." },
        { command: "save the fees" },
      ]);
      assert.deepEqual((yield* shownFor(bot, retry)).notified, ["The fees match."]);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const window = (yield* store.getThreadSnapshotWindow(bot, { rowLimit: 200 })).projection;
      assert.notInclude(window.nukoFinalAnswerOnlyRunIds ?? [], retry);
      const withoutJoin = {
        ...window,
        messages: window.messages.filter((message) => message.id !== `msg:${wake}:owner`),
      };
      assert.isFalse(botFinalAnswerOnlyRunIds(withoutJoin).has(retry));
    }).pipe(Effect.scoped),
  );

  // Regression for #184
  it.effect("#184 keeps a mixed wake's final answer when the owner joins after it", () =>
    Effect.gen(function* () {
      const { bot, owner, mail } = yield* setUp("joined-after-answer");
      const { wake } = yield* wakeReporting(
        bot,
        [owner, mail],
        'Command "eval.py" and command "repeat.py" finished',
        [
          { reply: "Checking the mail routine's inbox first." },
          { command: "mail check" },
          { reply: finalReply },
        ],
      );
      yield* joins(bot, wake, "owner", 10);
      const shown = yield* shownFor(bot, wake);
      assert.deepEqual(
        { notified: shown.notified, shownToOwner: shown.shownToOwner },
        { notified: [finalReply], shownToOwner: finalReply },
      );
      yield* writeSteps(bot, wake, [{ reply: "The fees match." }], 11);
      assert.deepEqual((yield* shownFor(bot, wake)).notified, [finalReply, "The fees match."]);
    }).pipe(Effect.scoped),
  );

  // Regression for #178
  it.effect("#178 keeps a mixed wake's progress off the Bot list until the owner joins it", () =>
    Effect.gen(function* () {
      const { bot, owner, mail } = yield* setUp("progress-line");
      const { wake, events } = yield* wakeReporting(
        bot,
        [owner, mail],
        'Command "eval.py" and command "repeat.py" finished',
        [{ reply: "Checking the mail routine's inbox first." }, { command: "mail check" }],
      );
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const progress = makeNukoBotProgress(orchestrator, yield* ProjectionStore.ProjectionStoreV2);
      const progressLine = orchestrator
        .getThreadProjection(bot)
        .pipe(Effect.map((projection) => projection.thread.botConfig?.progress?.text ?? null));
      for (const event of events) yield* progress.onEvent(event);
      assert.isNull(yield* progressLine);
      yield* joins(bot, wake, "owner", 10);
      const later = yield* writeSteps(bot, wake, [{ reply: "Comparing the fees now." }], 11);
      for (const event of later) yield* progress.onEvent(event);
      assert.equal(yield* progressLine, "Comparing the fees now.");
    }).pipe(Effect.scoped),
  );
});
