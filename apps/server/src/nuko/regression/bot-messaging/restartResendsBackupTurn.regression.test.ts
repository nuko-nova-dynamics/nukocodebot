import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";

const bot = Thread.ref("bot");
const cutAtItsStart = (messageId: string) => [
  Story.when(Thread.create(bot, { title: "Guide", bot: true })),
  Story.when(
    Thread.send(bot, "Read the report", {
      messageId,
      createdBy: "system",
      creationSource: "server",
    }),
  ),
  Story.call(Provider.startTurn, { threadId: bot, text: /Read the report/ }),
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];

// Regression for #523
describe("a restart cuts the start of a Bot's turn that the server wrote", () => {
  it.effect("#523 the turn its backup model took over is sent again", () =>
    Story.make({ name: "restart-backup-turn", continueThreadsAfterServerUpdate: true })(
      ...cutAtItsStart("nuko-backup:run:news"),
      ...Story.turnStarts(bot, /Read the report/),
      Story.emit(Provider.turnCompleted(bot)),
      Story.projection(bot, ({ runs }) =>
        assert.deepEqual(
          runs.map(({ status }) => status),
          ["completed"],
        ),
      ),
    ),
  );

  it.effect("#523 the message of a workflow that ended is not", () =>
    Story.make({ name: "restart-ended-workflow", continueThreadsAfterServerUpdate: true })(
      ...cutAtItsStart("workflow:ended"),
      Story.projection(bot, ({ runs }) => {
        assert.lengthOf(runs, 1);
        assert.notInclude(["starting", "running", "queued"], runs[0]?.status);
      }),
    ),
  );
});
