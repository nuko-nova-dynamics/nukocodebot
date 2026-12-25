import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, RuntimeRequestId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as BotService from "../../src/bots/BotService.ts";
import * as ServerConfig from "../../src/config.ts";
import * as McpInvocationContext from "../../src/mcp/McpInvocationContext.ts";
import { nukoApprovalActions } from "../../src/nuko/botApprovalTool.ts";
import * as OwnerChat from "../../src/nuko/regression/bot-messaging/ownerChat.testkit.ts";
import * as Orchestrator from "../../src/orchestration-v2/Orchestrator.ts";
import * as Project from "../../src/project/ProjectService.ts";
import { Provider, Story, type Steps } from "../story/Story.ts";
import { callerOf } from "./server.ts";

/** What the worker's agent does when the server hands it the answer. */
export const AGENTS = ["takes it", "takes it later", "refuses it", "freezes on it"] as const;
export type AgentDoes = (typeof AGENTS)[number];

const layerTool = Layer.mergeAll(
  OwnerChat.layerBots,
  Layer.succeed(Project.ProjectService, { getById: () => Effect.succeedNone } as never),
  ServerConfig.layerTest(process.cwd(), { prefix: "nuko-days-approval-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
  NodeServices.layer,
  NodeCrypto.layer,
);

/** What the server saves the Bot's update about this approval under. */
export const newsOf = (requestId: string, bot: ThreadId) =>
  `thread.needs_input:${requestId}:${bot}`;

export const workerNeeds = (worker: ThreadId, requestId: string): ReadonlyArray<Steps> => [
  Story.emit(Provider.approvalRequest(worker, { id: requestId })),
  Story.perform(
    `the Bot of ${worker} hears that it waits for an approval`,
    Effect.gen(function* () {
      const event: MilestoneEvent = {
        id: MilestoneId.make(`thread.needs_input:${requestId}`),
        type: "thread.needs_input",
        projectId: ProjectId.make("project"),
        threadId: worker,
        parentThreadId: null,
        isSubagentChild: false,
        actor: { type: "agent" },
        occurredAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
        requestId: RuntimeRequestId.make(requestId),
        kind: "approval",
      };
      yield* (yield* BotService.BotService).handleMilestone(event);
    }).pipe(Effect.provide(OwnerChat.layerBots), Effect.scoped),
  ),
];

interface Heard {
  readonly counts: boolean;
  readonly why: string;
  /** Whether the agent had taken the answer when the Bot heard this. */
  readonly taken: boolean;
}

/** The tool call waits for the worker's agent, so it goes on beside the day once its answer is saved. */
export const botDeclines = (
  bot: ThreadId,
  worker: ThreadId,
  requestId: string,
  isTaken: () => boolean,
) => {
  const heard = Deferred.makeUnsafe<Heard>();
  return {
    declines: Story.perform(
      `${bot} declines an approval of ${worker}`,
      Effect.gen(function* () {
        const { streamDomainEvents } = yield* Orchestrator.OrchestratorV2;
        const saved = yield* streamDomainEvents.pipe(
          Stream.filter(
            ({ payload, type }) =>
              type === "runtime-request.updated" &&
              payload.id === requestId &&
              payload.status === "resolved",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* nukoApprovalActions
          .respond({
            action: "respond",
            threadId: worker,
            requestId: RuntimeRequestId.make(requestId),
            decision: "decline",
          })
          .pipe(
            Effect.match({
              onFailure: ({ message }) => ({ counts: false, why: message, taken: isTaken() }),
              onSuccess: () => ({ counts: true, why: "", taken: isTaken() }),
            }),
            Deferred.into(heard),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              callerOf({ at: "here", thread: bot, bot: true }),
            ),
            Effect.provide(layerTool),
            Effect.forkDetach,
          );
        yield* Effect.raceFirst(Fiber.join(saved), Deferred.await(heard));
      }).pipe(Effect.scoped),
    ),
    hears: (onAnswer: (answer: Heard) => void) =>
      Story.perform(
        `${bot} hears whether its answer counts`,
        Effect.map(Deferred.await(heard), onAnswer),
      ),
  };
};

/** The provider session is shared, so only the request says whose agent it is. */
const callOf = (requestId: string) => Story.tag(requestId, Provider.respondToRuntimeRequest);
export const agentRefuses = (requestId: string) =>
  Story.fail(
    callOf(requestId),
    ({ driver, requestId }) =>
      new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
        driver,
        requestId,
        cause: "socket closed",
      }),
  );
export const agentAnswers = (
  requestId: string,
  how: "takes" | "refuses" | "freezes on",
): ReadonlyArray<Steps> => [
  Story.call(callOf(requestId), { requestId: RuntimeRequestId.make(requestId) }),
  ...(how === "takes" ? [Story.succeed(callOf(requestId))] : []),
  ...(how === "refuses" ? [agentRefuses(requestId)] : []),
];
