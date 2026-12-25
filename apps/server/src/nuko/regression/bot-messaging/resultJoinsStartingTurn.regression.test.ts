import { assert, describe, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";

const lead = Thread.ref("lead");
const review = Thread.ref("review");
const secondReview = Thread.ref("second-review");
const story = (name: string) => Story.make({ name, openEnded: true });

const reviewRunsWhileTheLeadRests: ReadonlyArray<Steps> = [
  ...Story.runningTurn(lead, "Fix the queue"),
  Story.when(Thread.delegate(lead, "Review the fix", { as: review, completionWake: "always" })),
  ...Story.turnStarts(review, /Review the fix/),
  Story.emit(Provider.assistantMessage(lead, "Fixed. The review runs.")),
  Story.emit(Provider.turnCompleted(lead)),
];
const nextTurnIsStarting: ReadonlyArray<Steps> = [
  Story.when(Thread.send(lead, "Check the docs")),
  Story.call(Provider.startTurn, { threadId: lead, text: /Check the docs/ }),
];
const ends = (thread: typeof review, result: string): ReadonlyArray<Steps> => [
  Story.emit(Provider.assistantMessage(thread, result)),
  Story.emit(Provider.turnCompleted(thread)),
];
const reviewApproves: ReadonlyArray<Steps> = [
  ...ends(review, "APPROVED"),
  Story.advance("10 seconds"),
];
const resultIsSentTooEarly = Story.perform(
  "the result is sent into a turn that ended meanwhile",
  Effect.gen(function* () {
    const { dispatch, getThreadProjection } = yield* Orchestrator.OrchestratorV2;
    const parent = (yield* getThreadProjection(lead)).runs[0]!;
    const { messageId, generation, taskIds } = parent.delegatedCompletion!.delivery!;
    const refused = yield* dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:sent-too-early"),
      threadId: lead,
      messageId,
      text: "APPROVED",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      delegatedCompletion: { parentRunId: parent.id, generation, taskIds },
    }).pipe(Effect.flip);
    assert.strictEqual(refused._tag, "OrchestratorDispatchError");
  }),
);
const nextTurnRuns: ReadonlyArray<Steps> = [
  Story.succeed(Provider.startTurn),
  Story.emit(Provider.turnRunning(lead)),
  Story.advance("1 second"),
];
const joins = (text: RegExp): ReadonlyArray<Steps> => [
  Story.call(Provider.steerTurn, { threadId: lead, text }),
  Story.succeed(Provider.steerTurn),
];
const assertTurns = (statuses: ReadonlyArray<string>) =>
  Story.projection(lead, ({ runs }) =>
    assert.deepEqual(
      runs.map(({ status }) => status),
      statuses,
    ),
  );

// Regression for 52aa6addfd8
describe("a delegated result that arrives while the next turn starts", () => {
  it.effect("52aa6addfd8 joins that turn once it runs, after what the owner sent for it", () =>
    story("result-joins")(
      ...reviewRunsWhileTheLeadRests,
      ...nextTurnIsStarting,
      Story.when(Thread.steer(lead, "And the changelog")),
      Story.when(Thread.queue(lead, "Then publish it")),
      ...reviewApproves,
      ...nextTurnRuns,
      ...joins(/changelog/),
      ...joins(/APPROVED/),
      Story.emit(Provider.turnCompleted(lead)),
      ...Story.turnStarts(lead, /Then publish it/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("2 minutes"),
      Story.projection(lead, ({ messages }) =>
        assert.lengthOf(
          messages.filter(({ delegatedCompletion }) => delegatedCompletion !== undefined),
          1,
        ),
      ),
    ),
  );

  it.effect("52aa6addfd8 joins it too when the turn it was sent into has just ended", () =>
    story("result-sent-too-early")(
      ...reviewRunsWhileTheLeadRests,
      ...nextTurnIsStarting,
      ...reviewApproves,
      resultIsSentTooEarly,
      ...nextTurnRuns,
      ...joins(/APPROVED/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("2 minutes"),
      assertTurns(["completed", "completed"]),
    ),
  );

  it.effect("52aa6addfd8 joins the turn that an earlier result opened", () =>
    story("two-results")(
      ...reviewRunsWhileTheLeadRests,
      Story.when(Thread.send(lead, "Check the docs")),
      ...Story.turnStarts(lead, /Check the docs/),
      Story.when(
        Thread.delegate(lead, "Review the docs", { as: secondReview, completionWake: "always" }),
      ),
      ...Story.turnStarts(secondReview, /Review the docs/),
      Story.emit(Provider.turnCompleted(lead)),
      ...ends(review, "APPROVED"),
      Story.call(Provider.startTurn, { threadId: lead, text: /APPROVED/ }),
      Story.advance("300 millis"),
      ...ends(secondReview, "DOCS_FINE"),
      Story.advance("10 seconds"),
      ...nextTurnRuns,
      ...joins(/DOCS_FINE/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("2 minutes"),
      assertTurns(["completed", "completed", "completed"]),
    ),
  );

  it.effect("52aa6addfd8 gets one turn of its own when that turn never runs", () =>
    story("result-after-failed-start")(
      ...reviewRunsWhileTheLeadRests,
      ...nextTurnIsStarting,
      ...reviewApproves,
      Story.fail(Provider.startTurn, Provider.startError("no agent")),
      Story.advance("1 second"),
      ...Story.turnStarts(lead, /APPROVED/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("2 minutes"),
      assertTurns(["completed", "failed", "completed"]),
    ),
  );

  const whileAMessageWaits = (
    name: string,
    resetInMs: number,
    ...steps: ReadonlyArray<Steps | ReadonlyArray<Steps>>
  ) =>
    story(name)(
      Story.when(Thread.create(lead, { title: "Lead", bot: true })),
      Story.when(Thread.send(lead, "Fix the queue")),
      ...Story.turnStarts(lead, /Fix the queue/),
      Story.when(Thread.delegate(lead, "Review the fix", { as: review, completionWake: "always" })),
      ...Story.turnStarts(review, /Review the fix/),
      Story.when(Thread.queue(lead, "And the poster?")),
      Story.emit(
        Provider.turnFailed(lead, {
          message: "You've hit your usage limit.",
          class: "usage_limit",
          resetInMs,
        }),
      ),
      ...ends(review, "APPROVED"),
      Story.advance("20 seconds"),
      assertTurns(["failed", "queued"]),
      Story.advance("1 minute"),
      ...steps.flat(),
    );

  it.effect("52aa6addfd8 joins the turn the queue starts within a minute", () =>
    whileAMessageWaits(
      "result-while-a-message-waits",
      30_000,
      Story.turnStarts(lead, /And the poster/),
      Story.advance("1 second"),
      joins(/APPROVED/),
      assertTurns(["failed", "running"]),
    ),
  );

  it.effect.each([
    { between: "nothing", steps: [] },
    {
      between: "a restart",
      steps: [
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.advance("5 seconds"),
        assertTurns(["failed", "queued", "queued"]),
      ],
    },
  ])(
    "52aa6addfd8 after a longer usage limit comes once, right after the owner's message, with $between in between",
    ({ between, steps }) =>
      whileAMessageWaits(
        `result-at-a-limit-${between}`,
        600_000,
        assertTurns(["failed", "queued", "queued"]),
        steps,
        Story.advance("10 minutes"),
        Story.turnStarts(lead, /And the poster/),
        ends(lead, "Poster done."),
        Story.turnStarts(lead, /APPROVED/),
        ends(lead, "Read."),
        Story.advance("1 hour"),
        assertTurns(["failed", "completed", "completed"]),
      ),
  );
});
