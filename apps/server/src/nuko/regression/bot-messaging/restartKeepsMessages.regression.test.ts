import type { OrchestrationV2Run, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";

const worker = Thread.ref("worker");
const lead = Thread.ref("bot-guide");
const finished = Thread.ref("finished-worker");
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
const resumeIs = (status: "due" | "tried") =>
  Story.perform(
    `the resume of the cut turn is ${status}`,
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      status === "due"
        ? sql`
            INSERT INTO orchestration_v2_effect_outbox
              (effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
                available_at, created_at, updated_at)
            SELECT 'effect:restart-continuation:later', 'restart', thread_id,
              'provider-runtime.continue',
              json_object('type', 'provider-runtime.continue', 'sourceRunId', run_id), 'pending', 0,
              '2999-01-01T00:00:00.000Z', requested_at, requested_at
            FROM orchestration_v2_projection_runs WHERE thread_id = ${worker} AND ordinal = 1`
        : sql`
            UPDATE orchestration_v2_effect_outbox SET available_at = '1970-01-01T00:00:00.000Z'
            WHERE effect_id = 'effect:restart-continuation:later'`,
    ),
  );
const states = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`);
const waitingNotices = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.flatMap((item) =>
    item.type === "system_notice" && item.title?.endsWith("waiting") ? [item.title] : [],
  );

// Regression for #266
describe("messages caught by a restart", () => {
  it.effect("#266 a message sent before the cut turn resumed waits for it", () =>
    Story.make({ name: "restart-between", continueThreadsAfterServerUpdate: false })(
      Story.runningTurn(worker, "Build the page"),
      ...restarts,
      resumeIs("due"),
      Story.when(Thread.send(worker, "And the footer", from(lead))),
      Story.projection(worker, ({ runs }) =>
        assert.deepEqual(states(runs), ["cancelled", "queued"]),
      ),
    ),
  );

  it.effect(
    "#266 'send now' waits for the resume too, and goes on when the turn is not resumed",
    () =>
      Story.make({ name: "restart-send-now", continueThreadsAfterServerUpdate: false })(
        Story.runningTurn(worker, "Build the page"),
        Story.when(Thread.queue(worker, "FIRST")),
        Story.when(Thread.queue(worker, "SECOND")),
        ...restarts,
        Story.projection(worker, ({ runs }) =>
          assert.deepEqual(states(runs), ["cancelled", "queued:held", "queued:held"]),
        ),
        resumeIs("due"),
        Story.when(Thread.startQueued(worker, 1)),
        Story.projection(worker, ({ runs }) =>
          assert.deepEqual(states(runs), ["cancelled", "queued", "queued"]),
        ),
        resumeIs("tried"),
        Story.advance("1 minute"),
        ...Story.turnStarts(worker, /SECOND/),
        Story.emit(Provider.turnCompleted(worker)),
        ...Story.turnStarts(worker, /FIRST/),
        Story.emit(Provider.turnCompleted(worker)),
      ),
  );

  it.effect("#266 what a restart holds says so once, in its thread and to a Bot that sent it", () =>
    Story.make({ name: "restart-holds", continueThreadsAfterServerUpdate: true })(
      Story.when(Thread.create(lead, { title: "Guide", bot: true })),
      Story.when(Thread.create(finished, { title: "Finished worker" })),
      Story.runningTurn(worker, "Build the page"),
      ...sends("FIRST"),
      Story.when(Thread.queue(worker, "SECOND", from(lead))),
      Story.when(Thread.queue(worker, "THIRD", from(finished))),
      ...restarts,
      ...Story.turnStarts(worker, /Continue where you left off/),
      Story.projection(worker, ({ turnItems }) =>
        assert.deepEqual(waitingNotices(turnItems), ["3 messages are waiting"]),
      ),
      ...Story.turnStarts(lead, /is waiting.*FIRST/su),
      Story.emit(Provider.turnCompleted(lead)),
      ...Story.turnStarts(lead, /is waiting.*SECOND/su),
      Story.emit(Provider.turnCompleted(lead)),
      Story.runs(finished, []),
      ...restarts,
      ...Story.turnStarts(worker, /Continue where you left off/),
      Story.projection(worker, ({ turnItems }) =>
        assert.deepEqual(waitingNotices(turnItems), [
          "3 messages are waiting",
          "3 messages are waiting",
        ]),
      ),
      Story.emit(Provider.turnCompleted(worker)),
      ...["FIRST", "SECOND", "THIRD"].flatMap((text) => [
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
