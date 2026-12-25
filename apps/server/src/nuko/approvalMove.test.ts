import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { MilestoneId } from "@t3tools/contracts/milestones";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { Provider, Story, type Steps, Thread } from "../../testkit/story/Story.ts";
import * as BotService from "../bots/BotService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { nukoBotApprovalCommandId } from "./botChain.ts";
import { BotWakeBatchWindowMs } from "./botWakeBatch.ts";
import { createsBots, layerBots } from "./regression/bot-messaging/ownerChat.testkit.ts";

const ada = Thread.ref("bot-ada");
const bea = Thread.ref("bot-bea");
const worker = Thread.ref("worker");
const requestId = RuntimeRequestId.make("release-approval");
const unasked = RuntimeRequestId.make("unasked-approval");

const changes = (
  label: string,
  threadId: ThreadId,
  change: Pick<
    Extract<OrchestrationV2ServerCommand, { readonly type: "thread.metadata.update" }>,
    "groupedUnderThreadId" | "nukoApprovalQuestions"
  >,
) =>
  Story.perform(
    label,
    Effect.flatMap(Orchestrator.OrchestratorV2, ({ dispatch }) =>
      dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(label),
        threadId,
        ...change,
      }),
    ),
  );

const movesTo = (bot: ThreadId) =>
  changes(`the worker moves to ${bot}`, worker, { groupedUnderThreadId: bot });

const askedThenMoved = [
  ...createsBots(ada, bea),
  ...Story.runningTurn(worker, "Release the build"),
  Story.emit(Provider.approvalRequest(worker, { id: requestId })),
  Story.emit(Provider.approvalRequest(worker, { id: unasked })),
  movesTo(ada),
  changes("Ada asks the owner", ada, {
    nukoApprovalQuestions: [
      {
        threadId: worker,
        requestId,
        question: "Release the build? Yes / No",
        askedAt: "2026-12-24T10:00:00Z",
      },
    ],
  }),
  movesTo(bea),
];

const botAnswers = (
  bot: ThreadId,
  request: RuntimeRequestId,
  decision: ProviderApprovalDecision,
  expected: RegExp,
) =>
  Story.perform(
    `${bot} answers ${request} with ${decision}`,
    Effect.gen(function* () {
      const { dispatch } = yield* Orchestrator.OrchestratorV2;
      const exit = yield* Effect.exit(
        dispatch({
          type: "runtime-request.respond",
          commandId: nukoBotApprovalCommandId(bot, `${request}:${decision}`),
          threadId: worker,
          requestId: request,
          decision,
        }),
      );
      assert.match(Exit.isSuccess(exit) ? "taken" : Cause.pretty(exit.cause), expected);
    }),
  );

const workerReceives = (request: RuntimeRequestId, decision: ProviderApprovalDecision) =>
  Story.call(Provider.respondToRuntimeRequest, {
    threadId: worker,
    requestId: request,
    decision,
  });

const botsHear = (
  label: string,
  resolution: "resolved" | "expired" | "cancelled",
  request = requestId,
) =>
  Story.perform(
    label,
    Effect.gen(function* () {
      yield* (yield* BotService.BotService).handleMilestone({
        id: MilestoneId.make(`thread.input_resolved:${request}`),
        type: "thread.input_resolved",
        projectId: ProjectId.make("project"),
        threadId: worker,
        parentThreadId: null,
        isSubagentChild: false,
        actor: { type: "user" },
        occurredAt: "2026-12-24T10:01:00.000Z",
        requestId: request,
        kind: "approval",
        resolution,
      });
    }).pipe(
      Effect.provide(layerBots),
      Effect.provideService(BotWakeBatchWindowMs, 0),
      Effect.scoped,
    ),
  );

const wasTold = (bot: ThreadId, news: ReadonlyArray<RegExp>) =>
  Story.projection(bot, ({ messages, thread }) => {
    assert.lengthOf(messages, news.length);
    news.forEach((line, index) => assert.match(messages[index]!.text, line));
    assert.deepEqual(thread.botConfig?.approvalQuestions ?? [], []);
  });

it.effect.each<{ readonly asker: string; readonly later: ReadonlyArray<Steps> }>([
  { asker: "is still there", later: [] },
  { asker: "is archived", later: [Story.when(Thread.archive(ada))] },
  { asker: "is deleted", later: [Story.when(Thread.delete(ada))] },
])(
  "once the owner was asked, the Bot a worker moves to cannot accept, when the asker $asker",
  ({ later }) =>
    Story.make({ name: "approval-asked-then-moved", openEnded: true })(
      ...askedThenMoved,
      ...later,
      botAnswers(bea, requestId, "accept", /can accept it/),
      Story.projection(worker, ({ runtimeRequests }) =>
        assert.strictEqual(runtimeRequests.find(({ id }) => id === requestId)?.status, "pending"),
      ),
      Story.when(Thread.respond(worker, requestId, { decision: "accept" })),
      workerReceives(requestId, "accept"),
    ),
);

it.effect("the Bot a worker moves to still declines, and accepts what nobody asked about", () =>
  Story.make({ name: "approval-new-bot-answers", openEnded: true })(
    ...askedThenMoved,
    botAnswers(bea, unasked, "accept", /^taken$/),
    workerReceives(unasked, "accept"),
    Story.succeed(Provider.respondToRuntimeRequest),
    botAnswers(bea, requestId, "decline", /^taken$/),
    workerReceives(requestId, "decline"),
  ),
);

it.effect(
  "a question about a linked machine's request says nothing of a local one with its ids",
  () =>
    Story.make({ name: "approval-linked-same-ids", openEnded: true })(
      ...createsBots(ada),
      ...Story.runningTurn(worker, "Release the build"),
      Story.emit(Provider.approvalRequest(worker, { id: requestId })),
      movesTo(ada),
      changes("Ada asks about the linked worker", ada, {
        nukoApprovalQuestions: [
          {
            environmentId: EnvironmentId.make("env:linked-mac"),
            threadId: worker,
            requestId,
            question: "Release it over there? Yes / No",
            askedAt: "2026-12-24T10:00:00Z",
          },
        ],
      }),
      botAnswers(ada, requestId, "accept", /^taken$/),
      workerReceives(requestId, "accept"),
      botsHear("the local approval ends", "resolved"),
      Story.projection(ada, ({ messages, thread }) => {
        assert.lengthOf(messages, 0);
        assert.lengthOf(thread.botConfig?.approvalQuestions ?? [], 1);
      }),
    ),
);

it.effect.each([
  { resolution: "resolved", news: /the approval you asked .+ about was answered/ },
  { resolution: "expired", news: /the approval you asked .+ about lapsed/ },
  { resolution: "cancelled", news: /the approval you asked .+ about was cancelled/ },
] as const)(
  "after a move only the Bot that asked is told, once, that it was $resolution",
  ({ resolution, news }) =>
    Story.make({ name: "approval-asker-is-told", openEnded: true })(
      ...askedThenMoved,
      botsHear("another approval ends", "resolved", unasked),
      botsHear("the approval ends", resolution),
      botsHear("the same news comes again", resolution),
      wasTold(ada, [news]),
      wasTold(bea, []),
    ),
);
