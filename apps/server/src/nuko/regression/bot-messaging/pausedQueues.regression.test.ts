import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import { backgroundWorkReports, createsBots } from "./ownerChat.testkit.ts";

const worker = Thread.ref("worker");
const lead = Thread.ref("bot-guide");
const other = Thread.ref("other-worker");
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

  it.effect("#313 hears it again when the same queue is paused again", () =>
    Story.make({ name: "paused-twice", openEnded: true })(
      ...createsBots(lead).flat(),
      ...Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.queue(worker, "And the footer", fromLead)),
      Story.when(Thread.interrupt(worker, { holdQueue: true })),
      Story.advance("1 second"),
      Story.when(Thread.resumeQueue(worker)),
      Story.advance("1 second"),
      Story.when(Thread.interrupt(worker, { holdQueue: true })),
      Story.advance("1 second"),
      assertTold(/And the footer/u, /And the footer/u),
    ),
  );

  it.effect("#313 hears nothing new when someone moves a message in the paused queue", () =>
    Story.make({ name: "moved-while-paused", openEnded: true })(
      ...createsBots(lead).flat(),
      ...Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.queue(worker, "And the footer", fromLead)),
      Story.when(Thread.queue(worker, "And the menu", fromLead)),
      Story.when(Thread.interrupt(worker, { holdQueue: true })),
      Story.advance("1 second"),
      Story.when(Thread.reorderQueued(worker, 1, 0)),
      Story.advance("1 second"),
      assertTold(/And the footer.*And the menu/su),
    ),
  );

  it.effect("#313 hears nothing new when a later turn fails while its message is still held", () =>
    Story.make({ name: "fails-while-paused", openEnded: true })(
      ...createsBots(lead).flat(),
      ...Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.queue(worker, "And the footer", fromLead)),
      Story.when(Thread.interrupt(worker, { holdQueue: true })),
      Story.call(Provider.interruptTurn, { threadId: worker }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(worker)),
      Story.advance("1 second"),
      Story.when(Thread.send(worker, "Check the deploy", { ...fromLead, senderThreadId: other })),
      ...Story.turnStarts(worker, /Check the deploy/),
      backgroundWorkReports(worker, "Check the deploy", "BUILD_DONE"),
      ...fails,
      assertTold(/And the footer/u),
    ),
  );

  it.effect("#313 hears only of the restart when that took over the hold of a moved folder", () =>
    Story.make({ name: "restart-takes-over", openEnded: true })(
      ...createsBots(lead).flat(),
      ...Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.queue(worker, "And the footer", fromLead)),
      Story.perform(
        "the message waits for the old folder",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            UPDATE orchestration_v2_projection_runs
            SET payload_json = json_set(
              payload_json, '$.queueHeld', json('true'), '$.nukoWorkspaceHeld', json('true')
            )
            WHERE status = 'queued'
          `,
        ),
      ),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("5 seconds"),
      assertTold(/server restarted.*And the footer/su),
      Story.when(Thread.send(worker, "Check the deploy", { ...fromLead, senderThreadId: other })),
      ...Story.turnStarts(worker),
      backgroundWorkReports(worker, "Check the deploy", "BUILD_DONE"),
      ...fails,
      assertTold(/server restarted/u),
    ),
  );

  // Regression for #320
  it.effect("#320 hears nothing while a restart holds a message in its own queue", () =>
    Story.make({ name: "held-by-a-restart-itself", openEnded: true })(
      ...createsBots(lead).flat(),
      ...Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.queue(worker, "And the footer", fromLead)),
      Story.when(Thread.send(lead, "Check the deploy")),
      ...Story.turnStarts(lead, /Check the deploy/),
      Story.when(Thread.queue(lead, "A worker is done", { ...fromLead, senderThreadId: worker })),
      Story.perform(
        "a restart held that message",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            UPDATE orchestration_v2_projection_runs
            SET payload_json = json_set(
              payload_json, '$.queueHeld', json('true'), '$.nukoHeldByRestart', json('true')
            )
            WHERE status = 'queued' AND thread_id = ${lead}
          `,
        ),
      ),
      ...fails,
      Story.projection(lead, ({ messages }) =>
        assert.isFalse(messages.some(({ id }) => id.startsWith("nuko-paused-queue:"))),
      ),
    ),
  );

  // Regression for #320
  it.effect("#320 still hears it once when the server stopped before it could tell", () =>
    Story.make({ name: "crash-before-the-notice", openEnded: true })(
      ...createsBots(lead).flat(),
      ...Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.queue(worker, "And the footer", fromLead)),
      Story.perform(
        "the server stops before it can save the notice",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            CREATE TRIGGER stopped_before_the_notice
            BEFORE INSERT ON orchestration_v2_projection_messages
            WHEN NEW.message_id LIKE 'nuko-paused-queue:%'
            BEGIN SELECT RAISE(ABORT, 'stopped'); END
          `,
        ),
      ),
      ...fails,
      assertTold(),
      Story.perform(
        "the server starts again",
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql`DROP TRIGGER stopped_before_the_notice`),
      ),
      Story.reconcile("startup"),
      Story.advance("5 seconds"),
      assertTold(/And the footer/u),
      Story.reconcile("startup"),
      Story.advance("5 seconds"),
      assertTold(/And the footer/u),
    ),
  );

  it.effect("#313 hears nothing while its own queue is paused, so its Stop stands", () =>
    Story.make({ name: "stopped-itself", openEnded: true })(
      ...createsBots(lead).flat(),
      ...Story.runningTurn(worker, "Build the page"),
      Story.when(Thread.queue(worker, "And the footer", fromLead)),
      Story.when(Thread.send(lead, "Check the deploy")),
      ...Story.turnStarts(lead, /Check the deploy/),
      Story.when(Thread.queue(lead, "A worker is done", { ...fromLead, senderThreadId: worker })),
      Story.when(Thread.interrupt(lead, { holdQueue: true })),
      Story.call(Provider.interruptTurn, { threadId: lead }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(lead)),
      ...fails,
      Story.projection(lead, ({ messages, runs }) => {
        assert.isFalse(messages.some(({ id }) => id.startsWith("nuko-paused-queue:")));
        assert.deepEqual(
          runs.map((run) => [run.status, run.queueHeld === true]),
          [
            ["interrupted", false],
            ["queued", true],
          ],
        );
      }),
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
