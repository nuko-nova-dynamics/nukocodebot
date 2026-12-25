import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import {
  answers,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  ownerStarts,
  SEND_NOW,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("guide");
const other = Thread.ref("hotels");
const story = (name: string) => Story.make({ name, continueThreadsAfterServerUpdate: true });

const isStarting = (text: RegExp) => Story.call(Provider.startTurn, { threadId: bot, text });
const crashes: ReadonlyArray<Steps> = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];
const crashesWhileStarting = (text: RegExp): ReadonlyArray<Steps> => [isStarting(text), ...crashes];
const updatesWhileStarting = (text: RegExp): ReadonlyArray<Steps> => [
  isStarting(text),
  Story.reconcile("shutdown", { abortInFlightCalls: true }),
  ...crashesWhileStarting(text),
];
const reachesOnce = (text: RegExp): ReadonlyArray<Steps> => [
  ...Story.turnStarts(bot, text),
  Story.emit(Provider.turnCompleted(bot)),
  ...crashes,
];
const lastRun = ({ runs }: OrchestrationV2ThreadProjection) => runs.at(-1)?.status;

// Regression for 469b07436d
describe("what a Bot was about to read when the server restarted", () => {
  it.effect.each([
    { how: "a crash", restarts: crashesWhileStarting },
    { how: "a planned update", restarts: updatesWhileStarting },
  ])("469b07436d the end of its worker reaches the Bot once after $how", ({ restarts }) =>
    story("worker")(
      ...createsBots(bot),
      ...ownerStarts(bot, "Launch a worker"),
      ...answers(bot, "Launched."),
      linkedTurnEnds(bot, "worker-1"),
      ...restarts(/worker-1 completed/),
      ...reachesOnce(/worker-1 completed/),
      Story.projection(bot, (projection) => assert.equal(lastRun(projection), "completed")),
    ),
  );

  it.effect("469b07436d another Bot's answer reaches the Bot that asked", () =>
    story("answer")(
      ...createsBots(bot, other),
      ...ownerStarts(bot, "Ask Hotels for the total"),
      ...messagesBot(bot, other, "What is the total?", SEND_NOW, true),
      ...Story.turnStarts(other),
      ...answers(bot, "Asked."),
      ...answers(other, "The total is 42."),
      ...crashesWhileStarting(/The total is 42/),
      ...reachesOnce(/The total is 42/),
      Story.projection(bot, (projection) => assert.equal(lastRun(projection), "completed")),
    ),
  );

  it.effect(
    "469b07436d the owner's correction reaches the turn it stopped, which then goes on",
    () =>
      story("correction")(
        ...createsBots(bot),
        ...ownerStarts(bot, "Book the red hotel"),
        Story.when(Thread.restart(bot, "No, the blue one")),
        Story.call(Provider.interruptTurn, { threadId: bot }),
        ...crashes,
        ...reachesOnce(/the blue one/),
        Story.projection(bot, ({ runs, providerTurns }) => {
          assert.deepEqual(
            runs.map(({ status }) => status),
            ["completed"],
          );
          assert.notInclude(
            providerTurns.map(({ status }) => status),
            "running",
          );
        }),
      ),
  );
});
