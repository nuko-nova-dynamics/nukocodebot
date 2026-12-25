import { assert, it } from "@effect/vitest";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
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

const nothingIsOpen = Story.projection(worker, ({ runtimeRequests, turnItems }) => {
  assert.isFalse(runtimeRequests.some(({ status }) => status === "pending"));
  assert.isFalse(
    turnItems.some(({ type, status }) => type === "approval_request" && status === "waiting"),
  );
});
const minutesPass = Array.from({ length: 5 }, () => Story.advance("1 minute"));

it.effect.each([{ background: false }, { background: true }])(
  "Stop closes an approval that nobody answered (background: $background)",
  ({ background }) =>
    Story.make({ name: `stop-closes-approval-${background}`, openEnded: true })(
      Story.runningTurn(worker, "Release the build"),
      Story.emit(
        Provider.approvalRequest(worker, { id: requestId, ...(background ? { background } : {}) }),
      ),
      ...stops,
      ...minutesPass,
      nothingIsOpen,
      runsWere("interrupted"),
    ),
);

it.effect("an agent that takes the answer after the Stop does not start that turn again", () =>
  Story.make({ name: "late-answer-after-stop", openEnded: true })(
    ...answered,
    ...stops,
    nothingIsOpen,
    Story.succeed(Provider.respondToRuntimeRequest),
    Story.emit(Provider.noWait(Provider.turnRunning(worker))),
    Story.advance("1 minute"),
    runsWere("interrupted"),
    Story.emit(Provider.noWait(Provider.assistantMessage(worker, "It is released."))),
    Story.advance("1 minute"),
    runsWere("interrupted"),
    Story.emit(Provider.noWait(Provider.turnCompleted(worker))),
    ...minutesPass,
    nothingIsOpen,
    runsWere("interrupted"),
  ),
);

it.effect("a forced stop closes the approval of an agent that ignores the Stop", () =>
  Story.make({ name: "forced-stop-closes-approval", openEnded: true })(
    Story.runningTurn(worker, "Release the build"),
    Story.emit(Provider.approvalRequest(worker, { id: requestId })),
    Story.when(Thread.stop(worker)),
    Story.call(Provider.interruptTurn, { threadId: worker }),
    Story.advance("20 seconds"),
    Story.perform(
      "the owner forces the stop",
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const { runs } = yield* threads.getThreadRecords(worker, ["runs"]);
        yield* threads.forceStopThread({ threadId: worker, runId: runs[0]!.id });
      }),
    ),
    ...minutesPass,
    nothingIsOpen,
  ),
);
