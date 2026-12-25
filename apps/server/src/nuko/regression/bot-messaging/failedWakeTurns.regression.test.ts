import { CommandId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { Step } from "../../../../testkit/story/Step.ts";
import {
  Provider,
  Story,
  type Steps,
  type StoryOptions,
  Thread,
} from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { WITHDRAW_COMMAND_PREFIX } from "../../botWakeBatch.ts";
import { NUKO_UPDATE_PREFIX } from "../../waitingUpdate.ts";
import {
  answers,
  createsBots,
  linkedTurnEnds,
  stopsBot,
  usageLimitSweep,
  wakesFlush,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const other = Thread.ref("bot-other");
const worker = Thread.ref("worker-one");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];

const newsWaitsBehindATurn = (
  options: Omit<StoryOptions, "openEnded">,
  news: Steps,
  ...steps: ReadonlyArray<Nested>
) =>
  Story.make({ ...options, openEnded: true })(
    ...flat([
      createsBots(bot, other),
      Story.when(Thread.send(bot, "Check the deploy")),
      Story.turnStarts(bot, /Check the deploy/),
      news,
      answers(bot, "Deployed."),
      steps,
    ]),
  );

const failure = linkedTurnEnds(bot, "ONE", worker, { outcome: "failed" });
const question = linkedTurnEnds(bot, "ONE", worker, {
  text: "ONE asks: which branch?",
  asks: true,
});

const after = (minutes: number) => [Story.advance(`${minutes} minutes`), wakesFlush];
const turnFails = Story.emit(Provider.turnFailed(bot, { message: "Connection lost" }));
const limitReached = Story.emit(
  Provider.turnFailed(bot, {
    message: "You've hit your usage limit.",
    class: "usage_limit",
    resetInMs: 3 * 60 * 60_000,
  }),
);
const cannotStart = (text: RegExp) => [
  Story.call(Provider.startTurn, { threadId: bot, text }),
  Story.fail(Provider.startTurn, Provider.startError("The login expired.")),
];
const assertTurns = (expected: number) =>
  Story.projection(bot, ({ runs }) =>
    assert.lengthOf(runs, expected, runs.map(({ status }) => status).join()),
  );
const assertRuns = (expected: string) =>
  Story.projection(bot, ({ runs }) =>
    assert.strictEqual(runs.map(({ status }) => status).join(), expected),
  );
const assertTold = (times: number) =>
  Story.projection(bot, ({ messages }) =>
    assert.lengthOf(
      messages.filter(
        ({ id, text }) => text.includes("ONE") && !id.startsWith("message:restart-continuation:"),
      ),
      times,
    ),
  );

// Regression for 1f2d2e4ec1
describe("a worker's news in a Bot turn that did not complete", () => {
  it.effect.each([
    { news: "end", sent: failure, says: /ONE failed/ },
    { news: "question", sent: question, says: /which branch/ },
  ])(
    "1f2d2e4ec1 a worker's $news starts another turn when the first one failed",
    ({ news, sent, says }) =>
      newsWaitsBehindATurn(
        { name: `failed-${news}` },
        sent,
        Story.turnStarts(bot, says),
        turnFails,
        after(1),
        assertTurns(2),
        after(1),
        Story.turnStarts(bot, says),
        answers(bot, "Read."),
        after(600),
        assertTurns(3),
      ),
  );

  it.effect(
    "1f2d2e4ec1 a worker's end starts another turn when the first one could not start",
    () =>
      newsWaitsBehindATurn(
        { name: "failed-start" },
        failure,
        cannotStart(/ONE failed/),
        after(2),
        Story.turnStarts(bot, /ONE failed/),
        answers(bot, "Read."),
        after(600),
        assertTurns(3),
      ),
  );

  it.effect.each([
    { how: "nothing went wrong", options: {}, rest: [] },
    {
      how: "a restart cut the turn and the server resumed it",
      options: { continueThreadsAfterServerUpdate: true },
      rest: [
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.advance("5 seconds"),
        Story.turnStarts(bot, /Continue where you left off.*ONE failed.*check what took effect/su),
      ],
    },
    {
      how: "a usage limit cut the turn and the server resumed it hours later",
      options: {},
      rest: [
        limitReached,
        usageLimitSweep(bot),
        after(120),
        Story.advance("61 minutes"),
        usageLimitSweep(bot),
        Story.turnStarts(bot, /Continue where you left off/),
      ],
    },
    {
      how: "the failed turn was continued by hand",
      options: { providers: { codex: { supportsResumeTurn: true } } },
      rest: [
        limitReached,
        Story.when(Thread.continue(bot)),
        Story.call(Provider.resumeTurn, { threadId: bot }),
        Story.succeed(Provider.resumeTurn),
        Story.emit(Provider.turnRunning(bot)),
      ],
    },
  ])("1f2d2e4ec1 the news comes once when $how", ({ how, options, rest }) =>
    newsWaitsBehindATurn(
      { name: how.replaceAll(/\W+/gu, "-"), ...options },
      failure,
      Story.turnStarts(bot, /ONE failed/),
      rest,
      after(10),
      answers(bot, "Read."),
      after(600),
      assertTold(1),
    ),
  );

  it.effect("1f2d2e4ec1 the news does not come back when its waiting message was taken out", () =>
    Story.make({ name: "taken-out", openEnded: true })(
      ...flat([
        createsBots(bot),
        Story.when(Thread.send(bot, "Check the deploy")),
        Story.turnStarts(bot, /Check the deploy/),
        failure,
        Story.when(Thread.cancelQueued(bot)),
        answers(bot, "Deployed."),
        after(600),
        assertTold(1),
      ]),
    ),
  );

  it.effect(
    "1f2d2e4ec1 a worker's end survives a restart that cut its start and resumes nothing",
    () =>
      newsWaitsBehindATurn(
        { name: "restart-before-start", continueThreadsAfterServerUpdate: false },
        failure,
        Story.call(Provider.startTurn, { threadId: bot, text: /ONE failed/ }),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        after(2),
        Story.turnStarts(bot, /ONE failed/),
        answers(bot, "Read."),
        after(600),
        assertRuns("completed,completed"),
      ),
  );

  it.effect("1f2d2e4ec1 news that failed together goes on at its own pace", () =>
    newsWaitsBehindATurn(
      { name: "own-pace" },
      failure,
      Story.turnStarts(bot, /ONE failed/),
      turnFails,
      after(2),
      Story.turnStarts(bot, /ONE failed/),
      turnFails,
      after(2),
      linkedTurnEnds(bot, "TWO", Thread.ref("worker-two"), { outcome: "failed" }),
      Story.turnStarts(bot, /TWO failed/),
      turnFails,
      after(2),
      Story.turnStarts(bot, /ONE failed.*TWO failed/su),
      turnFails,
      after(4),
      Story.turnStarts(bot, /^(?!.*ONE failed).*TWO failed/su),
      answers(bot, "Read."),
      after(3),
      assertTurns(6),
      after(1),
      Story.turnStarts(bot, /ONE failed/),
    ),
  );

  const newsWaits = (options: Omit<StoryOptions, "openEnded">, ...steps: ReadonlyArray<Nested>) =>
    Story.make({ ...options, openEnded: true })(
      ...flat([
        createsBots(bot),
        Story.when(Thread.send(bot, "Check the deploy")),
        Story.turnStarts(bot, /Check the deploy/),
        failure,
        steps,
      ]),
    );

  const aFailedTurnHolds = { nukoCoreDecidesBotTurns: false };

  it.effect("1f2d2e4ec1 news behind a turn that failed starts a turn a minute later, once", () =>
    newsWaits(
      { name: "behind-a-failure" },
      turnFails,
      assertRuns("failed,queued"),
      after(1),
      Story.turnStarts(bot, /ONE failed/),
      answers(bot, "Read."),
      after(600),
      assertRuns("failed,completed"),
    ),
  );

  it.effect("1f2d2e4ec1 news held behind a turn that failed starts a turn of its own, once", () =>
    newsWaits(
      { name: "held-by-a-failure", settings: aFailedTurnHolds },
      turnFails,
      after(1),
      assertRuns("failed,queued"),
      after(1),
      Story.turnStarts(bot, /ONE failed/),
      turnFails,
      after(3),
      assertRuns("failed,cancelled,failed"),
      after(1),
      Story.turnStarts(bot, /ONE failed/),
      answers(bot, "Read."),
      after(600),
      assertRuns("failed,cancelled,failed,completed"),
    ),
  );

  it.effect("1f2d2e4ec1 held news survives a server that stops right after it withdrew it", () =>
    newsWaits(
      { name: "withdrawn-then-stopped", settings: aFailedTurnHolds },
      turnFails,
      Story.advance("1 minute"),
      Story.perform(
        "the server withdraws the held update and stops",
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const held = (yield* orchestrator.getThreadProjection(bot)).runs.at(-1)!;
          const batchId = held.userMessageId.slice(NUKO_UPDATE_PREFIX.length);
          yield* orchestrator.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`${WITHDRAW_COMMAND_PREFIX}${batchId}`),
            threadId: bot,
            runId: held.id,
          });
        }),
      ),
      after(1),
      Story.turnStarts(bot, /ONE failed/),
      answers(bot, "Read."),
      after(600),
      assertRuns("failed,cancelled,completed"),
    ),
  );

  it.effect("1f2d2e4ec1 news that Stop holds stays held", () =>
    newsWaits(
      { name: "held-by-a-stop" },
      Story.when(Thread.interrupt(bot, { holdQueue: true })),
      Story.turnInterrupts(bot),
      after(600),
      assertRuns("interrupted,queued"),
    ),
  );

  it.effect("1f2d2e4ec1 a turn an agent stopped does not start again at once", () =>
    newsWaitsBehindATurn(
      { name: "stopped" },
      failure,
      Story.turnStarts(bot, /ONE failed/),
      stopsBot(other, bot),
      Story.turnInterrupts(bot),
      after(29),
      assertTurns(2),
      after(2),
      Story.turnStarts(bot, /ONE failed/),
    ),
  );

  const BEFORE_THE_STOP = /From before the owner's Stop: .*ONE failed/su;
  const ownerStops = [Story.when(Thread.stop(bot)), Story.turnInterrupts(bot)];

  it.effect("1f2d2e4ec1 news in a turn the owner stopped waits for the Bot's next turn", () =>
    newsWaitsBehindATurn(
      { name: "owner-stopped" },
      failure,
      Story.turnStarts(bot, /ONE failed/),
      ownerStops,
      after(600),
      assertTurns(2),
      Story.when(Thread.send(bot, "Plan the party")),
      Story.turnStarts(bot, BEFORE_THE_STOP),
      answers(bot, "Planned."),
      Story.when(Thread.send(bot, "Book the hall")),
      Story.turnStarts(bot, /^(?!.*ONE failed).*Book the hall/su),
      answers(bot, "Booked."),
      after(600),
      assertTurns(4),
    ),
  );

  it.effect("1f2d2e4ec1 news after the owner's Stop that needs the Bot still starts a turn", () =>
    newsWaitsBehindATurn(
      { name: "news-after-the-stop" },
      failure,
      Story.turnStarts(bot, /ONE failed/),
      ownerStops,
      after(5),
      assertTurns(2),
      linkedTurnEnds(bot, "TWO", Thread.ref("worker-two"), {
        text: "TWO asks: which branch?",
        asks: true,
      }),
      after(1),
      Story.turnStarts(bot, /^(?=.*From before the owner's Stop: .*ONE failed).*which branch/su),
      answers(bot, "The main branch."),
      after(600),
      assertTurns(3),
    ),
  );

  it.effect(
    "1f2d2e4ec1 each try waits twice as long as the last while the provider stays broken",
    () =>
      newsWaitsBehindATurn(
        { name: "broken-provider" },
        failure,
        Story.turnStarts(bot, /ONE failed/),
        turnFails,
        [2, 4, 8, 16, 32, 64, 128, 240, 240].map((pause, tries) => [
          after(pause - 1),
          assertTurns(2 + tries),
          after(1),
          Story.turnStarts(bot, /ONE failed/),
          turnFails,
        ]),
      ),
  );
});
