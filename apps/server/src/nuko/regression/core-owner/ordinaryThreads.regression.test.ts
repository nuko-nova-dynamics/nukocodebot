import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import { assertWaitsOn } from "./coreOwner.testkit.ts";

const thread = Thread.ref("ordinary");
const POSTER = "And the poster?";
const poster = /And the poster/;
const story = (name: string) =>
  Story.make({
    name,
    continueThreadsAfterServerUpdate: true,
    providers: { codex: { reportsSteerAcceptance: true } },
  });
const joinsUnread = [
  Story.when(Thread.send(thread, POSTER, { deliveryIntent: "auto" })),
  Story.call(Provider.steerTurn, { threadId: thread, text: poster }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
];
const runsWhenResumed = [
  Story.advance("1 hour"),
  assertWaitsOn(thread, POSTER),
  Story.when(Thread.resumeQueue(thread)),
  ...Story.turnStarts(thread, poster),
  Story.emit(Provider.turnCompleted(thread)),
];

// Regression for c596b6fa5e3
describe("a thread that is not a Bot keeps its own rules", () => {
  it.effect(
    "c596b6fa5e3 a failed turn holds an unread message until someone resumes the queue",
    () =>
      story("ordinary-fails")(
        ...Story.runningTurn(thread, "Build the page"),
        ...joinsUnread,
        Story.emit(Provider.turnFailed(thread, { message: "Timed out" })),
        ...runsWhenResumed,
        assertWaitsOn(thread),
      ),
  );

  it.effect("c596b6fa5e3 a restart holds an unread message until the resumed turn is over", () =>
    story("ordinary-restart")(
      ...Story.runningTurn(thread, "Build the page"),
      ...joinsUnread,
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("5 seconds"),
      ...Story.turnStarts(thread, /Continue where you left off/),
      Story.emit(Provider.turnCompleted(thread)),
      ...runsWhenResumed,
      assertWaitsOn(thread),
    ),
  );

  it.effect("c596b6fa5e3 Stop drops an unread message and says so", () =>
    story("ordinary-stop")(
      ...Story.runningTurn(thread, "Build the page"),
      ...joinsUnread,
      Story.when(Thread.interrupt(thread, { holdQueue: true })),
      ...Story.turnInterrupts(thread),
      assertWaitsOn(thread),
      Story.projection(thread, ({ turnItems }) =>
        assert.lengthOf(
          turnItems.filter(
            (item) =>
              item.type === "system_notice" && item.title === "Steer delivery not confirmed",
          ),
          1,
        ),
      ),
    ),
  );
});
