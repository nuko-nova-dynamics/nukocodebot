import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import { MilestoneId } from "@t3tools/contracts/milestones";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { Provider, Story, type Steps, Thread } from "../../testkit/story/Story.ts";
import * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Project from "../project/ProjectService.ts";
import { nukoApprovalActions } from "./botApprovalTool.ts";
import { BotWakeBatchWindowMs } from "./botWakeBatch.ts";
import { createsBots, layerBots } from "./regression/bot-messaging/ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const worker = Thread.ref("worker");
const requestId = RuntimeRequestId.make("release-approval");

const layerTool = Layer.mergeAll(
  layerBots,
  Layer.succeed(Project.ProjectService, {
    getById: () => Effect.succeedNone,
  } as unknown as Project.ProjectService["Service"]),
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("env:here"),
    requestNamespace: "session:bot-guide",
    capabilities: new Set(["orchestration" as const]),
    issuedAt: 1,
    client: undefined,
    thread: {
      threadId: bot,
      bot: true,
      providerSessionId: "session:bot-guide",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
  }),
  ServerConfig.layerTest(process.cwd(), { prefix: "nuko-approval-taken-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
  NodeServices.layer,
  NodeCrypto.layer,
);

const workerAsks: ReadonlyArray<Steps> = [
  ...createsBots(bot),
  Story.runningTurn(worker, "Release the build"),
  Story.emit(Provider.approvalRequest(worker, { id: requestId })),
  Story.perform(
    "the worker is the Bot's",
    Effect.flatMap(Orchestrator.OrchestratorV2, ({ dispatch }) =>
      dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("group"),
        threadId: worker,
        groupedUnderThreadId: bot,
      }),
    ),
  ),
];

const botAnswer = () => {
  const result = Deferred.makeUnsafe<
    Effect.Success<ReturnType<typeof nukoApprovalActions.respond>>,
    OrchestratorMcpFailure
  >();
  const given: ReadonlyArray<Steps> = [
    Story.perform(
      "the Bot declines",
      Effect.scoped(
        Effect.gen(function* () {
          const { streamDomainEvents } = yield* Orchestrator.OrchestratorV2;
          const saved = yield* streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "runtime-request.updated" && event.payload.status === "resolved",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* nukoApprovalActions
            .respond({ action: "respond", threadId: worker, requestId, decision: "decline" })
            .pipe(Deferred.into(result), Effect.provide(layerTool), Effect.forkDetach);
          yield* Fiber.join(saved);
        }),
      ),
    ),
    Story.call(Provider.respondToRuntimeRequest, { threadId: worker, requestId }),
  ];
  return {
    given,
    waits: [
      Story.advance("1 second"),
      Story.perform(
        "the tool has not answered yet",
        Effect.map(Deferred.isDone(result), (done) => assert.isFalse(done)),
      ),
    ],
    counts: Story.perform(
      "the answer counts",
      Effect.map(Deferred.await(result), (value) => assert.deepEqual(value, { answered: true })),
    ),
    doesNotCount: Story.perform(
      "the Bot hears that its answer was not taken",
      Effect.map(Effect.flip(Deferred.await(result)), (error) =>
        assert.match(error.message, /has not taken it/),
      ),
    ),
  };
};

const refused = Story.fail(
  Provider.respondToRuntimeRequest,
  (call) =>
    new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
      driver: call.driver,
      requestId: call.requestId,
      cause: "socket closed",
    }),
);
const triedAgain: ReadonlyArray<Steps> = [
  refused,
  Story.advance("1 second"),
  Story.call(Provider.respondToRuntimeRequest, { threadId: worker, requestId }),
];

const botWasTold = (...news: ReadonlyArray<RegExp>) =>
  Story.projection(bot, ({ messages }) => {
    assert.lengthOf(messages, news.length);
    news.forEach((line, index) => assert.match(messages[index]!.text, line));
  });

const workerTurnFails: ReadonlyArray<Steps> = [
  Story.emit(
    Provider.turnFailed(worker, { message: "The provider broke.", class: "provider_error" }),
  ),
  Story.perform(
    "the server tells the worker's Bot how the turn ended",
    Effect.gen(function* () {
      const { runs } = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(worker);
      yield* (yield* BotService.BotService).handleMilestone({
        id: MilestoneId.make(`thread.run_settled:${runs[0]!.id}`),
        type: "thread.run_settled",
        projectId: ProjectId.make("project"),
        threadId: worker,
        parentThreadId: null,
        isSubagentChild: false,
        actor: { type: "user" },
        occurredAt: "2026-12-24T10:01:00.000Z",
        runId: runs[0]!.id,
        outcome: "failed",
      } as never);
    }).pipe(
      Effect.provide(layerBots),
      Effect.provideService(BotWakeBatchWindowMs, 0),
      Effect.scoped,
    ),
  ),
];

const story = (name: string) => Story.make({ name, openEnded: true });

it.effect("a Bot's answer counts once the worker's agent took it, and not before", () => {
  const answer = botAnswer();
  return story("approval-taken")(
    ...workerAsks,
    ...answer.given,
    ...answer.waits,
    Story.succeed(Provider.respondToRuntimeRequest),
    answer.counts,
    botWasTold(),
  );
});

it.effect("a Bot hears that the agent never took its answer, and once that the turn failed", () => {
  const answer = botAnswer();
  return story("approval-refused")(
    ...workerAsks,
    ...answer.given,
    ...triedAgain,
    ...triedAgain,
    ...triedAgain,
    ...triedAgain,
    ...answer.waits,
    refused,
    answer.doesNotCount,
    botWasTold(),
    ...workerTurnFails,
    botWasTold(/failed/),
  );
});

it.effect("a Bot is not kept waiting by an agent that never confirms its answer", () => {
  const answer = botAnswer();
  return story("approval-unconfirmed")(
    ...workerAsks,
    ...answer.given,
    Story.advance("20 seconds"),
    answer.doesNotCount,
  );
});
