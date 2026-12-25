import { assert, it } from "@effect/vitest";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { Provider, Story, type Steps, Thread } from "../../testkit/story/Story.ts";

const worker = Thread.ref("worker");
const requestId = RuntimeRequestId.make("release-approval");
const answered: ReadonlyArray<Steps> = [
  Story.runningTurn(worker, "Release the build"),
  Story.emit(Provider.approvalRequest(worker, { id: requestId })),
  Story.when(Thread.respond(worker, requestId, { decision: "decline" })),
  Story.call(Provider.respondToRuntimeRequest, { requestId }),
];
const stops: ReadonlyArray<Steps> = [
  Story.when(Thread.stop(worker)),
  Story.call(Provider.interruptTurn, { threadId: worker }),
  Story.succeed(Provider.interruptTurn),
  Story.emit(Provider.turnInterrupted(worker)),
];
const refused = Story.fail(
  Provider.respondToRuntimeRequest,
  ({ driver, requestId }) =>
    new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
      driver,
      requestId,
      cause: "socket closed",
    }),
);
const triedAgain: ReadonlyArray<Steps> = [
  refused,
  Story.advance("1 second"),
  Story.call(Provider.respondToRuntimeRequest, { requestId }),
];
const everyTryFails = [...triedAgain, ...triedAgain, ...triedAgain, ...triedAgain, refused];
const runsWere = (...expected: ReadonlyArray<string>) =>
  Story.projection(worker, ({ runs }) =>
    assert.deepEqual(
      runs.map(({ status }) => status),
      [...expected],
    ),
  );

it.effect("Stop reaches an agent that never confirms the answer to its approval", () =>
  Story.make({ name: "stop-passes-answer", openEnded: true })(
    ...answered,
    ...stops,
    runsWere("interrupted"),
  ),
);

it.effect("an agent that takes neither the answer nor the Stop can be stopped by force", () =>
  Story.make({ name: "stop-passes-answer-unconfirmed", openEnded: true })(
    ...answered,
    Story.when(Thread.stop(worker)),
    Story.call(Provider.interruptTurn, { threadId: worker }),
    Story.advance("20 seconds"),
    Story.projection(worker, ({ turnItems }) =>
      assert.isTrue(
        turnItems.some(
          (item) => item.type === "run_interrupt_request" && item.unresponsiveAt !== undefined,
        ),
      ),
    ),
  ),
);

it.effect("a thread stopped that way works again once the connection closes", () =>
  Story.make({ name: "stop-passes-answer-then-goes-on", openEnded: true })(
    ...answered,
    ...stops,
    ...everyTryFails,
    Story.when(Thread.send(worker, "Try again")),
    Story.turnStarts(worker, /Try again/),
    runsWere("interrupted", "running"),
  ),
);
