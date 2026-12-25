import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";

const worker = Thread.ref("worker");
const lead = Thread.ref("bot-guide");
const settled = Thread.ref("bot-settled");
const other = Thread.ref("other-worker");
const from = (senderThreadId: typeof lead) =>
  ({ createdBy: "agent", creationSource: "mcp", senderThreadId }) as const;

const sends = (text: string, sender = lead) => [
  Story.when(Thread.steer(worker, text, from(sender))),
  Story.call(Provider.steerTurn, { threadId: worker }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(worker, { status: "pending" })),
];
const restarts = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];
const resumes = Story.turnStarts(worker, /Continue where you left off/);
const resumeFails = [
  ...resumes,
  Story.emit(
    Provider.turnFailed(worker, {
      message: "The provider timed out.",
      class: "transport_error",
      promptDropped: true,
    }),
  ),
  Story.advance("5 seconds"),
];
const resumesInAMinute = [...restarts, ...resumeFails];
const aMinuteLater = Story.advance("1 minute");
const runs = (text: RegExp) => [
  ...Story.turnStarts(worker, text),
  Story.emit(Provider.turnCompleted(worker)),
];
const states = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`);
const waitingNotices = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.flatMap((item) =>
    item.type === "system_notice" && item.title?.endsWith("waiting") ? [item.title] : [],
  );

// Regression for #266
describe("messages caught by a restart", () => {
  it.effect("#266 a message sent before the cut turn resumed runs after it, by itself", () =>
    Story.make({ name: "restart-between", continueThreadsAfterServerUpdate: true })(
      Story.runningTurn(worker, "Build the page"),
      ...resumesInAMinute,
      Story.when(Thread.send(worker, "And the footer", from(lead))),
      Story.projection(worker, ({ runs }) =>
        assert.deepEqual(states(runs), ["cancelled", "failed", "queued"]),
      ),
      aMinuteLater,
      ...resumes,
      Story.emit(Provider.turnCompleted(worker)),
      ...runs(/And the footer/),
    ),
  );

  it.effect("#266 when every try to resume fails, the waiting message still runs by itself", () =>
    Story.make({ name: "restart-gives-up", continueThreadsAfterServerUpdate: true })(
      Story.runningTurn(worker, "Build the page"),
      ...resumesInAMinute,
      Story.when(Thread.send(worker, "And the footer")),
      aMinuteLater,
      ...resumeFails,
      Story.advance("3 minutes"),
      ...resumeFails,
      ...runs(/And the footer/),
      Story.projection(worker, ({ runs }) => assert.notInclude(states(runs), "queued:held")),
    ),
  );

  it.effect("#266 'send now' on a waiting message goes first, but after the resumed turn", () =>
    Story.make({ name: "restart-send-now", continueThreadsAfterServerUpdate: true })(
      Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.queue(worker, "FIRST")),
      Story.when(Thread.queue(worker, "SECOND")),
      ...resumesInAMinute,
      Story.when(Thread.startQueued(worker, 1)),
      Story.projection(worker, ({ runs }) =>
        assert.deepEqual(states(runs), ["cancelled", "queued", "queued", "failed"]),
      ),
      aMinuteLater,
      ...resumes,
      Story.emit(Provider.turnCompleted(worker)),
      ...runs(/SECOND/),
      ...runs(/FIRST/),
    ),
  );

  it.effect("#266 when Stop comes before the resume, the next message runs at once", () =>
    Story.make({ name: "restart-stop", continueThreadsAfterServerUpdate: true })(
      Story.runningTurn(worker, "Build the page"),
      ...resumesInAMinute,
      Story.when(Thread.stop(worker)),
      Story.when(Thread.send(worker, "Only the footer")),
      Story.advance("1 second"),
      ...runs(/Only the footer/),
      Story.projection(worker, ({ runs }) =>
        assert.deepEqual(states(runs), ["cancelled", "failed", "completed"]),
      ),
    ),
  );

  it.effect("#266 what a restart holds says so once, in its thread and to a Bot that sent it", () =>
    Story.make({ name: "restart-holds", continueThreadsAfterServerUpdate: true })(
      Story.when(Thread.create(lead, { title: "Guide", bot: true })),
      Story.when(Thread.create(settled, { title: "Settled", bot: true })),
      Story.when(Thread.settle(settled)),
      Story.when(Thread.create(other, { title: "Another worker" })),
      Story.runningTurn(worker, "Build the page"),
      ...sends("FIRST"),
      Story.when(Thread.queue(worker, "SECOND", from(lead))),
      Story.when(Thread.queue(worker, "THIRD", from(settled))),
      Story.when(Thread.queue(worker, "FOURTH", from(other))),
      ...restarts,
      ...Story.turnStarts(worker, /Continue where you left off/),
      Story.projection(worker, ({ turnItems }) =>
        assert.deepEqual(waitingNotices(turnItems), ["4 messages are waiting"]),
      ),
      ...Story.turnStarts(lead, /is waiting.*FIRST/su),
      Story.emit(Provider.turnCompleted(lead)),
      ...Story.turnStarts(lead, /is waiting.*SECOND/su),
      Story.emit(Provider.turnCompleted(lead)),
      Story.runs(settled, []),
      Story.runs(other, []),
      ...restarts,
      ...Story.turnStarts(worker, /Continue where you left off/),
      Story.projection(worker, ({ turnItems }) =>
        assert.deepEqual(waitingNotices(turnItems), [
          "4 messages are waiting",
          "4 messages are waiting",
        ]),
      ),
      Story.emit(Provider.turnCompleted(worker)),
      ...["FIRST", "SECOND", "THIRD", "FOURTH"].flatMap((text) => [
        ...Story.turnStarts(worker, new RegExp(text, "u")),
        Story.emit(Provider.turnCompleted(worker)),
      ]),
    ),
  );

  it.effect("#266 a held message is reported while the thread's own prompt is sent again", () =>
    Story.make({ name: "restart-resend", continueThreadsAfterServerUpdate: true })(
      Story.when(Thread.create(lead, { title: "Guide", bot: true })),
      Story.when(Thread.create(worker)),
      Story.when(Thread.send(worker, "Build the page", from(lead))),
      Story.call(Provider.startTurn, { threadId: worker, text: /Build the page/ }),
      Story.when(Thread.queue(worker, "And the footer", from(lead))),
      ...restarts,
      ...Story.turnStarts(worker, /Build the page/),
      Story.projection(worker, ({ runs, turnItems }) => {
        assert.deepEqual(states(runs), ["running", "queued:held"]);
        assert.deepEqual(waitingNotices(turnItems), ["A message is waiting"]);
      }),
      ...Story.turnStarts(lead, /is waiting.*And the footer/su),
      Story.emit(Provider.turnCompleted(lead)),
      Story.emit(Provider.turnCompleted(worker)),
      ...Story.turnStarts(worker, /And the footer/),
      Story.emit(Provider.turnCompleted(worker)),
    ),
  );
});
