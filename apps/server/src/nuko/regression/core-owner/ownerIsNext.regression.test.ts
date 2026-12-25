import { describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import { messagesBot, QUEUE, SEND_NOW } from "../bot-messaging/ownerChat.testkit.ts";
import {
  agentIsDone,
  anotherModelRestartsTheSession,
  assertAllRead,
  assertWaits,
  bot,
  crashes,
  done,
  ends,
  joinIsRefused,
  joins,
  later,
  other,
  ownerAnswersACard,
  othersTurnRuns,
  ownerStops,
  ownerStory,
  ownerWorks,
  ownerWrites,
  phoneWrites,
  resumes,
  starts,
  story,
  theTurnStops,
  threadSend,
} from "./coreOwner.testkit.ts";

const DEPLOY = "Check the deploy";
const POSTER = "And the poster?";
const MENU = "And the menu?";
const poster = /And the poster/;
const menu = /And the menu/;

// Regression for c596b6fa5e3
describe.each([
  { from: "the web", writes: ownerWrites },
  { from: "a phone", writes: phoneWrites },
])("what the owner writes from $from", ({ from, writes }) => {
  it.effect("c596b6fa5e3 starts an idle Bot", () =>
    ownerStory(`idle ${from}`, {}, writes(POSTER), starts(poster), done, assertAllRead(POSTER)),
  );

  it.effect("c596b6fa5e3 joins a turn that was opening, once it runs", () =>
    story(
      `opening ${from}`,
      {},
      messagesBot(other, bot, "ONE", QUEUE, false),
      Story.call(Provider.startTurn, { threadId: bot, text: /ONE/ }),
      later,
      writes(POSTER),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(bot)),
      joins(poster),
      done,
      assertAllRead(POSTER),
    ),
  );

  it.effect("c596b6fa5e3 joins a running turn", () =>
    story(
      `running ${from}`,
      {},
      othersTurnRuns,
      writes(POSTER),
      joins(poster),
      done,
      assertAllRead(POSTER),
    ),
  );

  it.effect("c596b6fa5e3 is the next turn when the agent is done and the turn is closing", () =>
    story(
      `closing ${from}`,
      {},
      othersTurnRuns,
      messagesBot(other, bot, "TWO", QUEUE, false),
      agentIsDone,
      writes(POSTER),
      assertWaits("TWO", POSTER),
      ends,
      starts(poster),
    ),
  );

  it.effect("c596b6fa5e3 runs after a turn that the owner is stopping", () =>
    ownerStory(
      `stopping ${from}`,
      {},
      ownerWorks,
      ownerStops,
      writes(POSTER),
      assertWaits(POSTER),
      theTurnStops,
      starts(poster),
      done,
    ),
  );

  it.effect("c596b6fa5e3 waits for the turn that a restart cut, and joins it", () =>
    ownerStory(
      `resuming ${from}`,
      {},
      ownerWorks,
      crashes,
      resumes,
      Story.emit(
        Provider.turnFailed(bot, {
          message: "Timed out",
          class: "transport_error",
          promptDropped: true,
        }),
      ),
      Story.advance("5 seconds"),
      writes(POSTER),
      assertWaits(POSTER),
      Story.advance("1 minute"),
      resumes,
      joins(poster),
      done,
      assertAllRead(DEPLOY, POSTER),
    ),
  );

  it.effect("c596b6fa5e3 runs after a compaction", () =>
    ownerStory(
      `compacting ${from}`,
      {},
      ownerWorks,
      done,
      ownerWrites("/compact"),
      Story.call(Provider.compactThread, { threadId: bot }),
      Story.succeed(Provider.compactThread),
      Story.emit(Provider.turnRunning(bot)),
      writes(POSTER),
      assertWaits(POSTER),
      ends,
      starts(poster),
      done,
      assertAllRead(DEPLOY, POSTER),
    ),
  );
});

// Regression for c596b6fa5e3
describe("two messages of the owner in a row", () => {
  it.effect("c596b6fa5e3 both join a turn that was opening, in their order", () =>
    ownerStory(
      "both-join",
      {},
      ownerWrites(DEPLOY),
      Story.call(Provider.startTurn, { threadId: bot }),
      ownerWrites(POSTER),
      ownerWrites(MENU),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(bot)),
      joins(poster),
      joins(menu),
      done,
      assertAllRead(DEPLOY, POSTER, MENU),
    ),
  );

  it.effect("c596b6fa5e3 keep their order when the agent refused the first one", () =>
    ownerStory(
      "first-refused",
      { openEnded: true },
      ownerWorks,
      ownerWrites(POSTER),
      joinIsRefused(poster),
      ownerWrites(MENU),
      assertWaits(POSTER, MENU),
      done,
      starts(poster),
      joins(menu),
      done,
      assertAllRead(DEPLOY, POSTER, MENU),
    ),
  );

  it.effect("c596b6fa5e3 keep their order when the first one asks for another model", () =>
    ownerStory(
      "first-other-model",
      { openEnded: true },
      ownerWorks,
      Story.when(
        Thread.send(bot, POSTER, {
          creationSource: "mobile",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "other" },
        }),
      ),
      ownerWrites(MENU),
      assertWaits(POSTER, MENU),
      done,
      Story.turnStarts(bot, poster, { model: "other" }),
    ),
  );
});

// Regression for c596b6fa5e3
describe.each([
  { tool: "t3_bot_message", sends: messagesBot(other, bot, "TWO", SEND_NOW, false) },
  { tool: "t3_thread_send", sends: threadSend("TWO", SEND_NOW) },
])("an agent's message sent now with $tool", ({ tool, sends }) => {
  it.effect("c596b6fa5e3 does not go before the owner's waiting one", () =>
    story(
      tool,
      {},
      othersTurnRuns,
      messagesBot(other, bot, "QUEUED", QUEUE, false),
      ownerWrites(POSTER),
      joinIsRefused(poster),
      sends,
      assertWaits("QUEUED", POSTER, "TWO"),
      done,
      starts(poster),
    ),
  );
});

// Regression for c596b6fa5e3
describe("an agent's 'stop and send'", () => {
  it.effect.each([0, 21])(
    "c596b6fa5e3 joins a turn the owner waits on, with %s in line",
    (waiting) =>
      story(
        `agent-restart-${waiting}`,
        { openEnded: waiting > 0 },
        ownerWorks,
        Array.from({ length: waiting }, (_, index) =>
          messagesBot(other, bot, `QUEUED ${index}`, QUEUE, false),
        ),
        threadSend("Do this instead", "restart"),
        joins(/Do this instead/),
        waiting > 0 ? [] : [done, assertAllRead(DEPLOY)],
      ),
  );
});

const turnRunsOnAnotherModel = Story.perform(
  "the running turn has another model than the thread",
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      UPDATE orchestration_v2_projection_runs
      SET payload_json = json_set(payload_json, '$.modelSelection.model', 'the-turns-model')
      WHERE thread_id = ${bot} AND status = 'running'
    `,
  ),
);

// Regression for c596b6fa5e3
describe("a card answer during a running turn, and what the owner writes next", () => {
  it.effect("c596b6fa5e3 both join that turn at once, in their order", () =>
    story(
      "card-then-message",
      { provider: anotherModelRestartsTheSession },
      othersTurnRuns,
      turnRunsOnAnotherModel,
      ownerAnswersACard,
      joins(/Merge it/),
      later,
      ownerWrites(POSTER),
      joins(poster),
      done,
      assertWaits(),
      assertAllRead(POSTER),
    ),
  );
});
