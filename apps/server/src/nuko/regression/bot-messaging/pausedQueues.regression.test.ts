import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import { createsBots } from "./ownerChat.testkit.ts";

const worker = Thread.ref("worker");
const lead = Thread.ref("bot-guide");
const fromLead = { createdBy: "agent", creationSource: "mcp", senderThreadId: lead } as const;

const notices = ({ messages }: OrchestrationV2ThreadProjection) =>
  messages.filter(({ notification }) => / (is|are) waiting$/u.test(notification?.summary ?? ""));
const assertTold = (...why: ReadonlyArray<RegExp>) =>
  Story.projection(lead, (projection) => {
    const told = notices(projection);
    assert.lengthOf(told, why.length);
    why.forEach((reason, at) => assert.match(told[at]!.text, reason));
  });
const fails = [
  Story.emit(Provider.turnFailed(worker, { message: "Broken", class: "provider_error" })),
  Story.advance("1 second"),
];

// Regression for #313
describe("a Bot whose message waits in a paused queue", () => {
  it.effect("#313 hears it once for all of them when the turn before them fails", () =>
    Story.make({ name: "paused-by-a-failure", openEnded: true })(
      ...createsBots(lead).flat(),
      ...Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.queue(worker, "And the footer", fromLead)),
      Story.when(Thread.queue(worker, "And the menu")),
      Story.when(Thread.queue(worker, "And the imprint", fromLead)),
      ...fails,
      assertTold(
        /2 of your messages.*last turn there failed.*queuedRunId.*And the footer.*queuedRunId.*And the imprint/su,
      ),
    ),
  );

  it.effect("#313 hears it when someone stops the turn before it", () =>
    Story.make({ name: "paused-by-a-stop", openEnded: true })(
      ...createsBots(lead).flat(),
      ...Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.queue(worker, "And the footer", fromLead)),
      Story.when(Thread.interrupt(worker, { holdQueue: true })),
      Story.advance("1 second"),
      assertTold(/on hold, for example because someone pressed Stop/u),
    ),
  );

  it.effect("#313 hears nothing when the message runs", () =>
    Story.make({ name: "not-paused", openEnded: true })(
      ...createsBots(lead).flat(),
      ...Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.queue(worker, "And the footer", fromLead)),
      Story.emit(Provider.turnCompleted(worker)),
      ...Story.turnStarts(worker, /And the footer/),
      assertTold(),
    ),
  );
});
