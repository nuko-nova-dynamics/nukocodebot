import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { SteerNotReadYet } from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { answers, createsBots, linkedTurnEnds } from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const worker = Thread.ref("worker");
const story = (name: string) =>
  Story.make({
    name,
    openEnded: true,
    continueThreadsAfterServerUpdate: true,
    providers: { codex: { reportsSteerAcceptance: false } },
  });

const restarts: ReadonlyArray<Steps> = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];
const resumes = (thread: typeof bot): ReadonlyArray<Steps> => [
  ...Story.turnStarts(thread, /Continue where you left off/),
  Story.emit(Provider.turnCompleted(thread)),
];
const fails = (thread: typeof bot) =>
  Story.emit(
    Provider.turnFailed(thread, { message: "The provider broke.", class: "provider_error" }),
  );

const handsPoster = Story.call(Provider.steerTurn, { threadId: bot, text: /And the poster/ });
const ownerJoins: ReadonlyArray<Steps> = [
  ...createsBots(bot),
  Story.when(Thread.send(bot, "Check the deploy")),
  ...Story.turnStarts(bot, /Check the deploy/),
  Story.when(Thread.send(bot, "And the poster?", { deliveryIntent: "auto" })),
  handsPoster,
];
const personAnswers: ReadonlyArray<Steps> = [
  Story.runningTurn(worker, "Build the page"),
  Story.emit(Provider.userInputRequest(worker, { id: "ask", question: "Which color?" })),
  Story.when(Thread.respond(worker, "ask", { answers: { question: "Blue" }, createdBy: "user" })),
  Story.call(Provider.respondToRuntimeRequest, { threadId: worker, requestId: /^ask$/ }),
];

const inChat = ({ turnItems }: OrchestrationV2ThreadProjection, text: RegExp) =>
  turnItems.flatMap((item) =>
    item.type === "user_message" && text.test(item.text) ? [item.status] : [],
  );
const assertShown = (thread: typeof bot, text: RegExp, status: "pending" | "completed") =>
  Story.projection(thread, (projection) => assert.deepEqual(inChat(projection, text), [status]));
const assertStillWaits = (thread: typeof bot, text: RegExp) =>
  Story.projection(thread, ({ messages, runs }) => {
    const message = messages.find((candidate) => text.test(candidate.text));
    const run = runs.find((candidate) => candidate.userMessageId === message?.id);
    assert.include(["queued", "starting", "running"], run?.status);
  });
const assertRunsNext = (thread: typeof bot, text: RegExp) => Story.turnStarts(thread, text);
const assertRuns = (thread: typeof bot, statuses: ReadonlyArray<string>) =>
  Story.projection(thread, ({ runs }) =>
    assert.deepEqual(
      runs.map((run) => run.status),
      statuses,
    ),
  );

// Regression for bb4628c421c
describe("the owner's message to a running turn of an agent that confirms nothing", () => {
  it.effect("bb4628c421c joins the resumed turn when a restart came before the agent took it", () =>
    story("message-restart")(
      ...ownerJoins,
      ...restarts,
      ...Story.turnStarts(bot, /Continue where you left off/),
      handsPoster,
      Story.succeed(Provider.steerTurn),
      assertShown(bot, /And the poster/, "completed"),
    ),
  );

  it.effect("bb4628c421c still waits when the turn fails before the agent took it", () =>
    story("message-fails")(...ownerJoins, fails(bot), assertStillWaits(bot, /And the poster/)),
  );

  it.effect("bb4628c421c still waits when the turn fails before the agent reports reading it", () =>
    story("message-unread")(
      ...ownerJoins,
      Story.succeed(Provider.steerTurn, SteerNotReadYet),
      assertShown(bot, /And the poster/, "pending"),
      fails(bot),
      assertStillWaits(bot, /And the poster/),
    ),
  );

  it.effect("bb4628c421c shows as unread when handing it over failed, and runs next", () =>
    story("message-refused")(
      ...ownerJoins,
      Story.fail(Provider.steerTurn, Provider.steerError("socket closed")),
      Story.advance("10 minutes"),
      assertShown(bot, /And the poster/, "pending"),
      ...answers(bot, "Deploy checked."),
      handsPoster,
      Story.fail(Provider.steerTurn, Provider.steerError("turn is not active")),
      ...assertRunsNext(bot, /And the poster/),
    ),
  );

  it.effect("bb4628c421c shows as delivered once the agent took it, and never runs again", () =>
    story("message-taken")(
      ...ownerJoins,
      Story.succeed(Provider.steerTurn),
      assertShown(bot, /And the poster/, "completed"),
      ...restarts,
      ...resumes(bot),
      assertRuns(bot, ["cancelled", "completed"]),
    ),
  );

  it.effect("bb4628c421c runs once when the turn ends while the agent takes it", () =>
    story("message-last-moment")(
      ...ownerJoins,
      Story.emit(Provider.turnCompleted(bot)),
      Story.when(Thread.send(bot, "And the footer?")),
      Story.succeed(Provider.steerTurn),
      ...Story.turnStarts(bot, /And the footer/),
      assertShown(bot, /And the poster/, "completed"),
      Story.emit(Provider.turnCompleted(bot)),
      assertRuns(bot, ["completed", "completed"]),
    ),
  );
});

// Regression for bb4628c421c
describe("a person's message to a running worker", () => {
  it.effect("bb4628c421c runs next when the agent reports that it dropped it unread", () =>
    story("worker-dropped")(
      Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.steer(worker, "Add a footer")),
      Story.call(Provider.steerTurn, { threadId: worker }),
      Story.succeed(Provider.steerTurn, SteerNotReadYet),
      Story.emit(Provider.steerUpdated(worker, { status: "cancelled" })),
      assertShown(worker, /Add a footer/, "pending"),
      Story.emit(Provider.turnCompleted(worker)),
      ...assertRunsNext(worker, /Add a footer/),
    ),
  );
});

// Regression for bb4628c421c
describe("a person's answer to a worker's blocking question", () => {
  it.effect("bb4628c421c reaches the worker after a restart when the agent had not taken it", () =>
    story("answer-restart")(
      ...personAnswers,
      ...restarts,
      ...resumes(worker),
      ...assertRunsNext(worker, /Which color\?\s+Blue/),
    ),
  );

  it.effect("bb4628c421c still waits when the turn fails before the agent took it", () =>
    story("answer-fails")(...personAnswers, fails(worker), assertStillWaits(worker, /Blue/)),
  );

  it.effect("bb4628c421c never runs again once the agent took it", () =>
    story("answer-taken")(
      ...personAnswers,
      Story.succeed(Provider.respondToRuntimeRequest),
      assertShown(worker, /Blue/, "completed"),
      Story.emit(Provider.turnCompleted(worker)),
      assertRuns(worker, ["completed"]),
    ),
  );
});

// Regression for 58bf3875ca
describe("the end of a turn while a later turn is handed a message", () => {
  it.effect("58bf3875ca does not wait for that message", () => {
    const task = Thread.ref("bot-guide-task");
    return story("later-turn")(
      ...createsBots(bot),
      Story.when(Thread.send(bot, "Check the halls")),
      ...Story.turnStarts(bot, /Check the halls/),
      Story.when(Thread.delegate(bot, "List the halls", { as: task, completionWake: "always" })),
      ...Story.turnStarts(task),
      ...answers(bot, "Started."),
      linkedTurnEnds(bot, "WORKER_NEWS"),
      ...Story.turnStarts(bot, /WORKER_NEWS/),
      ...answers(task, "Three halls are free."),
      Story.call(Provider.steerTurn, { threadId: bot, text: /Three halls are free/ }),
      Story.advance("1 second"),
      Story.succeed(Provider.steerTurn),
      ...answers(bot, "Three halls."),
      assertRuns(bot, ["completed", "completed"]),
    );
  });
});
