// oxlint-disable t3code/no-mock-soup-in-tests -- The real send and interrupt tools also need git, secrets, launch and schedule services that no story reaches.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadSendInput } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { ProviderEventBuilder } from "../../../../testkit/story/ProviderEvents.ts";
import type { Step } from "../../../../testkit/story/Step.ts";
import {
  Provider,
  Story,
  type Steps,
  type StoryOptions,
  type StoryProviderConfig,
  Thread,
} from "../../../../testkit/story/Story.ts";
import { projectionOf } from "../../../../testkit/story/ThreadCommands.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../../mcp/OrchestratorMcpService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as NukoBotChat from "../../botChat/BotChatService.ts";
import { makeNukoQuestionDelivery } from "../../botChat/questions.ts";
import { nukoStopRequestedSince } from "../../botChat/stopHeld.ts";
import { nukoRunLive } from "../../botCallsInFlight.ts";
import {
  createsBots,
  linkedTurnEnds,
  messagesBot,
  QUEUE,
} from "../bot-messaging/ownerChat.testkit.ts";

export const bot = Thread.ref("bot-guide");
export const other = Thread.ref("bot-studio");

export type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];

interface Options extends Omit<StoryOptions, "name"> {
  readonly provider?: StoryProviderConfig;
}

const run = (name: string, { provider, ...options }: Options, ...steps: ReadonlyArray<Nested>) =>
  Story.make({
    name,
    continueThreadsAfterServerUpdate: true,
    ...options,
    providers: { codex: { reportsSteerAcceptance: true, ...provider } },
  })(...flat(steps));

export const ownerStory = (name: string, options: Options, ...steps: ReadonlyArray<Nested>) =>
  run(name, options, createsBots(bot), steps);

export const story = (name: string, options: Options, ...steps: ReadonlyArray<Nested>) =>
  run(
    name,
    { openEnded: true, ...options },
    createsBots(bot, other),
    linkedTurnEnds(other, "OTHER_DONE"),
    Story.turnStarts(other, /OTHER_DONE/),
    steps,
  );

export const MORE_THAN_THE_CORE_CAN_READ = 5_000_000_000;
export const setTries = (tries: number) =>
  Story.perform(
    `the first waiting message was tried ${tries} times`,
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.nukoTries', ${tries})
        WHERE status = 'queued' AND ordinal = 2
      `,
    ),
  );

export const later = Story.advance("1 second");

export const ownerWrites = (text: string): Steps =>
  Story.when(Thread.send(bot, text, { deliveryIntent: "auto" }));
export const phoneWrites = (text: string): Steps =>
  Story.when(Thread.send(bot, text, { creationSource: "mobile" }));
export const ownerStops = Story.when(Thread.interrupt(bot, { holdQueue: true }));

export const starts = (text: RegExp) => Story.turnStarts(bot, text);
export const ends = Story.emit(Provider.turnCompleted(bot));
export const done = [Story.emit(Provider.assistantMessage(bot, "Done.")), ends];
export const fails = Story.emit(
  Provider.turnFailed(bot, { message: "Timed out", class: "transport_error" }),
);
export const receipt = (text: RegExp, status: "pending" | "completed" | "cancelled") =>
  Story.emit({
    _tag: "ProviderEventBuilder",
    label: `${String(text)} ${status}`,
    threadId: bot,
    build: Effect.fn("CoreOwner.receipt")(function* (turn, { orchestrator }) {
      const { messages } = yield* projectionOf(orchestrator, turn.threadId);
      const { id } = messages.findLast((message) => text.test(message.text))!;
      return {
        events: [
          {
            type: "steer.updated",
            driver: turn.driver,
            threadId: turn.threadId,
            runId: turn.runId,
            messageId: id,
            status,
          },
        ],
      };
    }),
  } satisfies ProviderEventBuilder);
export const joinsUnread = (text: RegExp) => [
  Story.call(Provider.steerTurn, { threadId: bot, text }),
  Story.succeed(Provider.steerTurn),
  receipt(text, "pending"),
];
export const joins = (text: RegExp) => [
  Story.call(Provider.steerTurn, { threadId: bot, text }),
  Story.succeed(Provider.steerTurn),
  receipt(text, "completed"),
];
export const joinIsRefused = (text: RegExp) => [
  Story.call(Provider.steerTurn, { threadId: bot, text }),
  Story.fail(Provider.steerTurn, Provider.steerDeclined()),
];
export const theTurnStops = [
  Story.call(Provider.interruptTurn, { threadId: bot }),
  Story.succeed(Provider.interruptTurn),
  Story.emit(Provider.turnInterrupted(bot)),
];

export const ownerWorks = [ownerWrites("Check the deploy"), starts(/Check the deploy/), later];
export const othersTurnRuns = [messagesBot(other, bot, "ONE", QUEUE, false), starts(/ONE/), later];

export const crashes = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];
export const updates = [Story.reconcile("shutdown", { abortInFlightCalls: true }), crashes];
export const resumes = Story.turnStarts(bot, /Continue where you left off/);
export const reaches = (text: RegExp) => [Story.turnReached(bot, text), done];

export const agentIsDone = Story.emit({
  _tag: "ProviderEventBuilder",
  label: "provider turn ended, run still open",
  threadId: bot,
  build: Effect.fn("CoreOwner.agentIsDone")(function* (turn, { orchestrator }) {
    const { providerTurns } = yield* projectionOf(orchestrator, turn.threadId);
    const running = providerTurns.find(({ id }) => id === turn.providerTurnId)!;
    const completedAt = yield* DateTime.now;
    return {
      events: [
        {
          type: "provider_turn.updated",
          driver: turn.driver,
          providerTurn: { ...running, status: "completed", completedAt },
        },
      ],
      ingested: (event) =>
        event.type === "provider-turn.updated" &&
        event.payload.id === running.id &&
        event.payload.status === "completed",
    };
  }),
} satisfies ProviderEventBuilder);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "nuko-core-owner-",
}).pipe(Layer.provide(NodeServices.layer));

const layerTools = OrchestratorMcpService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        list: () => Effect.succeed({ tasks: [] }),
      }),
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([]),
      }),
      ServerSettings.layerTest(),
      NodeCrypto.layer,
      layerServerConfig,
    ),
  ),
);

const asOther = <A, E>(
  label: string,
  use: (
    tools: OrchestratorMcpService.OrchestratorMcpServiceShape,
    scope: McpInvocationContext.McpInvocationScope,
  ) => Effect.Effect<A, E>,
): Steps =>
  Story.perform(
    label,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const shell = yield* threads.getThreadShell(other);
      if (shell?.activeRunId != null) yield* nukoRunLive(other, shell.activeRunId);
      return yield* use(yield* OrchestratorMcpService.OrchestratorMcpService, {
        environmentId: EnvironmentId.make("env:core-owner"),
        requestNamespace: `session:${other}`,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 1,
        client: undefined,
        thread: {
          threadId: other,
          bot: true,
          providerSessionId: `session:${other}`,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      } as McpInvocationContext.McpInvocationScope);
    }).pipe(Effect.provide(layerTools)),
  );

export const threadSend = (
  message: string,
  mode: OrchestratorMcpThreadSendInput["mode"],
): Nested => [
  later,
  asOther(`t3_thread_send ${mode}: ${message}`, (tools, scope) =>
    tools.sendToThread(scope, { threadId: bot, message, mode }),
  ),
];

export const otherBotStops = asOther("t3_thread_interrupt", (tools, scope) =>
  tools.interruptThread(scope, { threadId: bot, reason: "Wrong work" }),
);

const textsOf = (
  { runs, messages }: OrchestrationV2ThreadProjection,
  ...statuses: ReadonlyArray<OrchestrationV2Run["status"]>
) =>
  runs.flatMap(({ status, userMessageId }) =>
    statuses.includes(status) ? [messages.find(({ id }) => id === userMessageId)!.text] : [],
  );

export const assertWaits = (...texts: ReadonlyArray<string>) => assertWaitsOn(bot, ...texts);
export const assertWaitsOn = (thread: ThreadId, ...texts: ReadonlyArray<string>) =>
  Story.projection(thread, (projection) => {
    const line = textsOf(projection, "queued");
    assert.deepEqual(
      line.map((entry) => texts.find((text) => entry.includes(text)) ?? entry).toSorted(),
      texts.toSorted(),
    );
  });

export const assertAllRead = (...texts: ReadonlyArray<string>) =>
  Story.projection(bot, (projection) => {
    assert.deepEqual(
      projection.visibleTurnItems.flatMap(({ item }) =>
        item.type === "user_message" && texts.includes(item.text) ? [[item.text, item.status]] : [],
      ),
      texts.map((text) => [text, "completed"]),
    );
    const left = textsOf(projection, "queued", "preparing", "starting", "running", "waiting");
    assert.lengthOf(left, 0, left.join("\n"));
  });

export const assertToldInChat = (times: number) =>
  Story.projection(bot, ({ visibleTurnItems }) =>
    assert.lengthOf(
      visibleTurnItems.filter(
        ({ item }) =>
          item.type === "error" || (item.type === "system_notice" && item.nukoBotTool === true),
      ),
      times,
    ),
  );

const layerCards = Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
  Layer.provide(layerServerConfig),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
export const anotherModelRestartsTheSession: StoryProviderConfig = {
  planSelectionTransition: () => Effect.succeed({ type: "restart_session" }),
};
export const ownerAnswersACard = Story.perform(
  "the owner answers a card",
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const { questionId } = yield* chat.ask({
      botThreadId: bot,
      question: "Merge it?",
      options: [{ label: "Yes" }, { label: "No" }],
      runId: null,
    });
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const delivery = yield* makeNukoQuestionDelivery({
      chat,
      projections: yield* ProjectionStore.ProjectionStoreV2,
      dispatch: orchestrator.dispatch,
      continuationPending: () => Effect.succeed(false),
      stopRequestedSince: nukoStopRequestedSince(yield* SqlClient.SqlClient),
    });
    yield* delivery.answer({ threadId: bot, questionId, answer: { option: 0 }, client: "web" });
    yield* delivery.reconcile;
  }).pipe(Effect.provide(layerCards), Effect.scoped),
);
