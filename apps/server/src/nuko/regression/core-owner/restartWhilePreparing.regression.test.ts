import { describe, it } from "@effect/vitest";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import { assertAllRead, bot, crashes, done, joins, ownerWrites, starts, updates } from "./coreOwner.testkit.ts";

const FIRST = "Check the deploy";
const create = Thread.create(bot, { title: bot, bot: true });
const startsWithAMessage = Story.when({
  ...create,
  build: (ctx, threadId) =>
    Effect.map(create.build(ctx, threadId), (command) => ({
      ...command,
      initialMessage: {
        messageId: MessageId.make("message:first"),
        text: FIRST,
        attachments: [],
        workspaceStrategy: { type: "root" as const },
      },
    })) as ReturnType<typeof create.build>,
});
const stillPrepares = Story.projection(bot, ({ runs }) => {
  if (runs[0]?.status !== "preparing") throw new Error(`the run is ${runs[0]?.status}`);
});

const onlyRuns = (count: number) =>
  Story.projection(bot, ({ runs, providerTurns }) => {
    if (runs.length !== count || providerTurns.length !== count)
      throw new Error(`${runs.length} runs, ${providerTurns.length} turns`);
  });

// Regression for c596b6fa5e3
describe.each([
  { core: "on", decides: true },
  { core: "off", decides: false },
])("the owner's first message, while its workspace is prepared, core $core", ({ core, decides }) => {
  const story = (name: string, ...steps: ReadonlyArray<ReadonlyArray<never> | object>) =>
    Story.make({
      name: `${name}-${core}`,
      continueThreadsAfterServerUpdate: true,
      settings: { nukoCoreDecidesBotTurns: decides },
      providers: { codex: { reportsSteerAcceptance: true } },
    })(...(steps.flat(9) as never));

  it.effect.each([
    { how: "a crash", restarts: crashes },
    { how: "a planned update", restarts: updates },
    { how: "two crashes in a row", restarts: [
        crashes,
        Story.call(Provider.startTurn, { threadId: bot, text: /Check the deploy/ }),
        crashes,
      ].flat(),
    },
  ])("c596b6fa5e3 runs once by itself after $how", ({ how, restarts }) =>
    story(
      how,
      startsWithAMessage,
      stillPrepares,
      restarts,
      starts(/Check the deploy/),
      done,
      Story.advance("1 hour"),
      onlyRuns(1),
      assertAllRead(FIRST),
    ),
  );

  it.effect("c596b6fa5e3 runs before what the owner wrote after it", () =>
    story(
      "two",
      startsWithAMessage,
      stillPrepares,
      ownerWrites("And the poster?"),
      crashes,
      starts(/Check the deploy/),
      joins(/And the poster/),
      done,
      Story.advance("1 hour"),
      assertAllRead(FIRST, "And the poster?"),
    ),
  );
});
