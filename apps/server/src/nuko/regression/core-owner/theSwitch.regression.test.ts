import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import {
  Provider,
  Story,
  type Steps,
  type StoryProviderConfig,
  Thread,
} from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  linkedTurnEnds,
  messagesBot,
  QUEUE,
  wakesFlush,
} from "../bot-messaging/ownerChat.testkit.ts";
import {
  anotherModelRestartsTheSession,
  assertAllRead,
  assertWaits,
  bot,
  crashes,
  done,
  fails,
  joinIsRefused,
  joins,
  joinsUnread,
  later,
  MORE_THAN_THE_CORE_CAN_READ,
  type Nested,
  other,
  ownerAnswersACard,
  ownerStops,
  ownerWorks,
  ownerWrites,
  reaches,
  setTries,
  othersTurnRuns,
  starts,
  story,
  theTurnStops,
} from "./coreOwner.testkit.ts";

const DEPLOY = "Check the deploy";
const POSTER = "And the poster?";
const MENU = "And the menu?";
const poster = /And the poster/;
const card = /Merge it/;
const lostAnswer = /Your answer may not have arrived/;

type Turns = (coreDecides: boolean) => Steps;
const whileItRuns = (
  name: string,
  atFirst: boolean,
  steps: (turns: Turns) => Nested,
  provider: StoryProviderConfig = {},
) =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const options = {
      openEnded: true,
      provider,
      serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
    };
    const turns: Turns = (coreDecides) =>
      Story.perform(
        `the setting is turned ${coreDecides ? "on" : "off"}`,
        settings.updateSettings({ nukoCoreDecidesBotTurns: coreDecides }),
      );
    yield* story(name, options, steps(turns));
  }).pipe(
    Effect.provide(
      ServerSettings.layerTest({
        promptSuggestionsEnabled: false,
        responseStreamingMode: "turn",
        continueThreadsAfterServerUpdate: true,
        nukoCoreDecidesBotTurns: atFirst,
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
          },
        },
      }),
    ),
  );

const bothWays = [
  { turned: "off", before: true, after: false },
  { turned: "on", before: false, after: true },
];
const aMinute = [Story.advance("1 minute"), wakesFlush];
const hearsAnAnswerIsLost = Story.perform(
  "the server says that an answer was lost",
  Effect.flatMap(Orchestrator.OrchestratorV2, ({ dispatch }) =>
    dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("nuko-undelivered:one"),
      messageId: MessageId.make("nuko-undelivered:one"),
      threadId: bot,
      text: "Your answer may not have arrived: the link ended.",
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: "Your answer may not have arrived",
      },
      dispatchMode: { type: "queue_after_active" },
    }),
  ),
);

// Regression for c596b6fa5e3
describe.each(bothWays)("the core's setting turned $turned while messages wait", (way) => {
  const { turned, before, after } = way;

  it.effect(
    "c596b6fa5e3 every message reaches the Bot once, the owner's in the order written",
    () =>
      whileItRuns(`waits-${turned}`, before, (turns) => [
        ownerWorks,
        ownerWrites(POSTER),
        joinsUnread(poster),
        messagesBot(other, bot, "TWO", QUEUE, false),
        later,
        Story.when(Thread.queue(bot, MENU)),
        turns(after),
        done,
        reaches(poster),
        reaches(/And the menu/),
        reaches(/TWO/),
        crashes,
        Story.advance("1 hour"),
        assertAllRead(DEPLOY, POSTER, MENU),
      ]),
  );

  it.effect("c596b6fa5e3 at a usage limit they run once it resets", () =>
    whileItRuns(`limit-${turned}`, before, (turns) => [
      ownerWorks,
      Story.when(Thread.queue(bot, POSTER)),
      messagesBot(other, bot, "TWO", QUEUE, false),
      Story.emit(
        Provider.turnFailed(bot, {
          message: "Usage limit reached",
          class: "usage_limit",
          resetInMs: 60 * 60_000,
        }),
      ),
      turns(after),
      Story.advance("30 minutes"),
      assertWaits(POSTER, "TWO"),
      Story.advance("32 minutes"),
      reaches(poster),
      reaches(/TWO/),
      assertAllRead(DEPLOY, POSTER),
    ]),
  );

  it.effect("c596b6fa5e3 the owner's Stop holds over it and a restart until their next word", () =>
    whileItRuns(`stop-${turned}`, before, (turns) => [
      ownerWorks,
      ownerWrites(POSTER),
      joinsUnread(poster),
      ownerStops,
      theTurnStops,
      turns(after),
      Story.advance("1 hour"),
      crashes,
      turns(before),
      Story.advance("1 hour"),
      Story.projection(bot, ({ runs }) =>
        assert.deepEqual(
          runs.flatMap(({ status, queueHeld }) => (status === "queued" ? [queueHeld] : [])),
          [true],
        ),
      ),
      ownerWrites("Go on"),
      reaches(poster),
      Story.advance("1 minute"),
    ]),
  );
});

// Regression for c596b6fa5e3
describe("the core's setting turned off", () => {
  it.effect("c596b6fa5e3 a worker's end that waits is told again after a turn that failed", () =>
    whileItRuns("news-waits", true, (turns) => [
      ownerWorks,
      linkedTurnEnds(bot, "ONE", Thread.ref("worker-one"), { outcome: "failed" }),
      turns(false),
      fails,
      aMinute,
      aMinute,
      aMinute,
      starts(/ONE failed/),
      done,
      assertWaits(),
    ]),
  );

  it.effect.each([
    { ends: "completes", steps: done },
    { ends: "is cut by a restart", steps: crashes },
  ])(
    "c596b6fa5e3 a notice reaches the Bot when the turn it joined unread $ends",
    ({ ends, steps }) =>
      whileItRuns(`notice-${ends}`, true, (turns) => [
        ownerWorks,
        hearsAnAnswerIsLost,
        joinsUnread(lostAnswer),
        turns(false),
        steps,
        reaches(lostAnswer),
        assertWaits(),
      ]),
  );

  it.effect("c596b6fa5e3 what the core was to look at again goes on without it", () =>
    whileItRuns("look-again", true, (turns) => [
      ownerWorks,
      Story.when(Thread.queue(bot, MENU)),
      setTries(MORE_THAN_THE_CORE_CAN_READ),
      done,
      assertWaits(MENU),
      turns(false),
      Story.advance("1 minute"),
      reaches(/And the menu/),
      assertAllRead(DEPLOY, MENU),
    ]),
  );
});

const answerIsFromAnOlderServer = Story.perform(
  "the answer was stored with a copied model, and not that nobody picked it",
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`
      UPDATE orchestration_v2_projection_messages
      SET payload_json = json_remove(payload_json, '$.nukoPickedAt', '$.followsThreadSelection')
    `.pipe(
      Effect.andThen(sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.modelSelection.model', 'an-older-model')
        WHERE status = 'queued'
      `),
    ),
  ),
);

// Regression for c596b6fa5e3
describe("a card answer that waits in line when the core starts to decide", () => {
  it.effect("c596b6fa5e3 does not hold back what the owner writes next: both join, in order", () =>
    whileItRuns(
      "card-in-line",
      false,
      (turns) => [
        ownerWorks,
        ownerAnswersACard,
        joinIsRefused(card),
        later,
        assertWaits("Merge it"),
        answerIsFromAnOlderServer,
        turns(true),
        ownerWrites(POSTER),
        joins(card),
        joins(poster),
        done,
        assertWaits(),
        assertAllRead(DEPLOY, POSTER),
      ],
      anotherModelRestartsTheSession,
    ),
  );
});

// Regression for c596b6fa5e3
describe("a message whose turn ended before it opened, and that nobody put back in line", () => {
  it.effect("c596b6fa5e3 reaches the Bot when the server starts, however long it was down", () =>
    whileItRuns("never-put-back", true, (turns) => [
      ownerWrites(POSTER),
      Story.call(Provider.startTurn, { threadId: bot, text: poster }),
      turns(false),
      Story.fail(Provider.startTurn, Provider.startError("connection refused")),
      Story.advance("2 days"),
      turns(true),
      crashes,
      reaches(poster),
      assertAllRead(POSTER),
    ]),
  );
});

// Regression for c596b6fa5e3
describe("a line whose places the older path numbered per kind of message", () => {
  it.effect("c596b6fa5e3 starts with the oldest one when the core begins to decide", () =>
    whileItRuns("numbered-per-kind", false, (turns) => [
      othersTurnRuns,
      Story.when(
        Thread.queue(bot, "The build is red", {
          messageId: "message:oldest",
          createdBy: "agent",
          creationSource: "server",
          notification: { source: { kind: "system" }, outcome: "completed", summary: "Red" },
        }),
      ),
      later,
      messagesBot(other, bot, "TWO", QUEUE, false),
      later,
      Story.perform(
        "the notice is numbered behind the message",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            UPDATE orchestration_v2_projection_runs
            SET payload_json = json_set(payload_json, '$.queuePosition', 9)
            WHERE json_extract(payload_json, '$.userMessageId') = 'message:oldest'
          `,
        ),
      ),
      turns(true),
      done,
      starts(/The build is red/),
      done,
      starts(/TWO/),
      Story.projection(bot, ({ runs }) =>
        assert.isFalse(runs.some(({ status }) => status === "queued")),
      ),
    ]),
  );
});
