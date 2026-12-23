import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";

const worker = Thread.ref("worker");
const lead = Thread.ref("bot-guide");
const fromLead = { createdBy: "agent", creationSource: "mcp", senderThreadId: lead } as const;

const sends = (text: string, status: "pending" | "completed") => [
  Story.when(Thread.steer(worker, text, fromLead)),
  Story.call(Provider.steerTurn, { threadId: worker }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(worker, { status })),
];
const joins = (text: RegExp) => [
  Story.call(Provider.steerTurn, { threadId: worker, text }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(worker, { status: "completed" })),
];
const restarts = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];

// Regression for #266
describe("a message caught by a restart", () => {
  it.effect("#266 goes into the resumed turn once, in order, marked as possibly seen", () =>
    Story.make({ name: "restart-steer", continueThreadsAfterServerUpdate: true })(
      Story.runningTurn(worker, "Build the page"),
      ...sends("CONFIRMED", "completed"),
      ...sends("FIRST", "pending"),
      ...sends("SECOND", "pending"),
      ...restarts,
      ...Story.turnStarts(worker, /Continue where you left off/),
      ...joins(/FIRST.*may have seen it/su),
      ...joins(/SECOND.*may have seen it/su),
      Story.emit(Provider.turnCompleted(worker)),
      Story.projection(worker, ({ runs }) =>
        assert.deepEqual(
          runs.filter((run) => run.status !== "cancelled").map((run) => run.status),
          ["completed"],
        ),
      ),
    ),
  );

  it.effect("#266 a message sent before the turn resumed goes into it, not ahead of it", () =>
    Story.make({ name: "restart-between", continueThreadsAfterServerUpdate: false })(
      Story.runningTurn(worker, "Build the page"),
      ...restarts,
      Story.runs(worker, ["cancelled"]),
      Story.perform(
        "whether the turn resumes is still to be decided",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            INSERT INTO orchestration_v2_effect_outbox
              (effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
                available_at, created_at, updated_at)
            SELECT 'effect:restart-continuation:later', command_id, thread_id,
              'provider-runtime.continue', payload_json, 'pending', 0, '2999-01-01T00:00:00.000Z',
              created_at, updated_at
            FROM orchestration_v2_effect_outbox WHERE thread_id = ${worker} LIMIT 1
          `,
        ),
      ),
      Story.when(Thread.send(worker, "And the footer", fromLead)),
      Story.projection(worker, ({ runs }) =>
        assert.deepEqual(
          runs.map((run) => [run.status, run.queueHeld === true]),
          [
            ["cancelled", false],
            ["queued", false],
          ],
        ),
      ),
    ),
  );

  it.effect("#266 when the turn is not resumed, the next one takes all of them", () =>
    Story.make({ name: "restart-off", continueThreadsAfterServerUpdate: false })(
      Story.when(Thread.create(lead, { title: "Guide", bot: true })),
      Story.runningTurn(worker, "Build the page"),
      ...sends("FIRST", "pending"),
      ...sends("SECOND", "pending"),
      ...restarts,
      Story.runs(worker, ["cancelled", "queued:held", "queued:held"]),
      Story.projection(worker, ({ turnItems }) =>
        assert.lengthOf(
          turnItems.filter(
            (item) => item.type === "system_notice" && item.title === "A message is waiting",
          ),
          2,
        ),
      ),
      ...Story.turnStarts(lead, /Your message to .* is waiting/),
      Story.emit(Provider.turnCompleted(lead)),
      ...Story.turnStarts(lead, /Your message to .* is waiting/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.when(Thread.send(worker, "Go on")),
      ...Story.turnStarts(worker, /Go on/),
      ...joins(/FIRST.*may have seen it/su),
      ...joins(/SECOND.*may have seen it/su),
      Story.emit(Provider.turnCompleted(worker)),
      Story.projection(worker, ({ runs }) =>
        assert.isFalse(runs.some((run) => run.status === "queued")),
      ),
    ),
  );

  it.effect("#266 Stop still wins: nothing resumes, and the message is not sent on by itself", () =>
    Story.make({ name: "restart-stop", continueThreadsAfterServerUpdate: true, openEnded: true })(
      Story.runningTurn(worker, "Build the page"),
      ...sends("FIRST", "pending"),
      Story.when(Thread.interrupt(worker)),
      Story.call(Provider.interruptTurn, { threadId: worker }),
      ...restarts,
      Story.projection(worker, ({ runs, turnItems }) => {
        assert.lengthOf(runs, 1);
        assert.isTrue(
          turnItems.some((item) => item.type === "system_notice" && item.message.includes("FIRST")),
        );
      }),
    ),
  );
});
