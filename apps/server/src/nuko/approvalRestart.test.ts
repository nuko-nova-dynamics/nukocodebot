import { assert, it } from "@effect/vitest";
import { CommandId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { NukoApprovalLapse } from "@t3tools/contracts/nuko/approvalRules";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import { nukoBackfillApprovalLapses } from "./approvalWake.ts";
import { createsBots } from "./regression/bot-messaging/ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const worker = Thread.ref("worker");
const requestId = RuntimeRequestId.make("release-approval");

const askedTheOwner = [
  ...createsBots(bot).flat(),
  ...Story.runningTurn(worker, "Release the build"),
  Story.emit(Provider.approvalRequest(worker, { id: requestId })),
  Story.perform(
    "the Bot asks the owner",
    Effect.gen(function* () {
      const { dispatch } = yield* Orchestrator.OrchestratorV2;
      yield* dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("group"),
        threadId: worker,
        groupedUnderThreadId: bot,
      });
      yield* dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("ask"),
        threadId: bot,
        nukoApprovalQuestions: [
          {
            threadId: worker,
            requestId,
            question: "Release the build? Yes / No",
            askedAt: "2026-12-24T10:00:00Z",
          },
        ],
      });
    }),
  ),
];

const stops = [
  Story.perform(
    "the server closes its provider sessions",
    Effect.flatMap(
      ProviderSessionManager.ProviderSessionManagerV2,
      (sessions) => sessions.shutdown,
    ),
  ),
  Story.reconcile("shutdown"),
];

const starts = [
  Story.reconcile("startup"),
  Story.perform(
    "the Bots catch up",
    Effect.gen(function* () {
      yield* nukoBackfillApprovalLapses(
        yield* SqlClient.SqlClient,
        yield* ProjectionStore.ProjectionStoreV2,
        yield* Orchestrator.OrchestratorV2,
      );
    }),
  ),
];

const ownerSees = (lapsed: ReadonlyArray<NukoApprovalLapse["requestId"]>, on = bot) =>
  Story.projection(on, ({ thread }) => {
    assert.deepEqual(
      (thread.botConfig?.approvalLapses ?? []).map((lapse) => lapse.requestId),
      lapsed,
    );
    assert.deepEqual(thread.botConfig?.approvalQuestions ?? [], []);
  });

const requestIs = (status: OrchestrationV2RuntimeRequest["status"]) =>
  Story.projection(worker, ({ runtimeRequests }) =>
    assert.deepEqual(
      runtimeRequests.map((request) => request.status),
      [status],
    ),
  );

const ownerClearsTheNotice = Story.perform(
  "the owner clears the notice",
  Effect.flatMap(Orchestrator.OrchestratorV2, ({ dispatch }) =>
    dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("clear"),
      threadId: bot,
      nukoBotChain: { removeApprovalLapse: requestId },
    }),
  ),
);

it.effect.each([
  { after: "a crash", down: [] },
  { after: "a planned stop of three days", down: [...stops, Story.advance("3 days")] },
  {
    after: "a start that failed before the Bots caught up",
    down: [Story.reconcile("startup"), Story.advance("1 day")],
  },
])("tells the owner once that an approval lapsed after $after, and grants nothing", ({ down }) =>
  Story.make({ name: "approval-cut-by-a-stop", openEnded: true })(
    ...askedTheOwner,
    ...down,
    ...starts,
    requestIs("expired"),
    ownerSees([requestId]),

    Story.when(Thread.respond(worker, requestId, { decision: "accept" })),
    Story.rejected("OrchestratorDispatchError", /is expired/),
    requestIs("expired"),

    ownerClearsTheNotice,
    ...starts,
    ownerSees([]),
  ),
);

it.effect("tells nothing of an approval someone cancelled before the server stopped", () =>
  Story.make({ name: "approval-cancelled-on-purpose", openEnded: true })(
    ...askedTheOwner,
    Story.when(Thread.interrupt(worker)),
    ...Story.turnInterrupts(worker),
    requestIs("cancelled"),
    ...stops,
    ...starts,
    requestIs("cancelled"),
    ownerSees([]),
  ),
);

it.effect("closes the question of a Bot the worker has left, and tells of the lapse once", () => {
  const nextBot = Thread.ref("bot-next");
  return Story.make({ name: "approval-moved-then-cut-by-a-stop", openEnded: true })(
    ...askedTheOwner,
    ...createsBots(nextBot),
    Story.perform(
      "the worker moves to another Bot",
      Effect.flatMap(Orchestrator.OrchestratorV2, ({ dispatch }) =>
        dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("move"),
          threadId: worker,
          groupedUnderThreadId: nextBot,
        }),
      ),
    ),
    ...stops,
    Story.advance("3 days"),
    ...starts,
    ...starts,
    requestIs("expired"),
    ownerSees([], bot),
    ownerSees([requestId], nextBot),
  );
});
