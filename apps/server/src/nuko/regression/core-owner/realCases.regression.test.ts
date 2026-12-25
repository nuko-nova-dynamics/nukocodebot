import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Story, Thread } from "../../../../testkit/story/Story.ts";
import { messagesBot, QUEUE, SEND_NOW } from "../bot-messaging/ownerChat.testkit.ts";
import {
  assertWaits,
  bot,
  done,
  joins,
  later,
  other,
  othersTurnRuns,
  ownerAnswersACard,
  ownerWrites,
  starts,
  story,
} from "./coreOwner.testkit.ts";

const card = /Merge it/;
const noticeWaits = (text: string) =>
  Story.when(
    Thread.queue(bot, text, {
      createdBy: "agent",
      creationSource: "server",
      notification: { source: { kind: "system" }, outcome: "completed", summary: text },
    }),
  );
const agentQueues = (text: string) => messagesBot(other, bot, text, QUEUE, false);
const agentSendsNow = (text: string) => messagesBot(other, bot, text, SEND_NOW, false);
const savingFilesTakesAMinute = Story.perform(
  "saving a turn's files takes a minute",
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      CREATE TRIGGER saving_takes_a_minute AFTER INSERT ON orchestration_v2_effect_outbox
      WHEN NEW.effect_type = 'checkpoint.capture'
      BEGIN
        UPDATE orchestration_v2_effect_outbox
        SET available_at = strftime('%Y-%m-%dT%H:%M:%fZ', NEW.available_at, '+60 seconds')
        WHERE effect_id = NEW.effect_id;
      END
    `,
  ),
);

// Regression for c596b6fa5e3
describe("what happened to four real messages of the owner's before the core", () => {
  it.effect(
    "c596b6fa5e3 a card's answer that waited 334 s joins the turn at once, before an older report",
    () =>
      story(
        "card-behind-five",
        {},
        othersTurnRuns,
        agentQueues("The report is ready"),
        later,
        ownerAnswersACard,
        joins(card),
        assertWaits("The report is ready"),
        agentSendsNow("Two tests are red"),
        joins(/Two tests are red/),
        ownerWrites("And the poster?"),
        joins(/And the poster/),
      ),
  );

  it.effect("c596b6fa5e3 a card's answer that waited 244 s lets no agent in before it", () =>
    story(
      "card-and-one-agent",
      { provider: { reportsSteerAcceptance: false } },
      othersTurnRuns,
      ownerAnswersACard,
      later,
      noticeWaits("The build is green"),
      Story.advance("2 minutes"),
      agentSendsNow("Two tests are red"),
      later,
      assertWaits("Merge it?", "The build is green", "Two tests are red"),
      done,
      starts(card),
    ),
  );

  it.effect("c596b6fa5e3 a typed message that waited 343 s behind older ones is next", () =>
    story(
      "typed-at-the-end-of-the-line",
      {},
      othersTurnRuns,
      agentQueues("The first report"),
      agentQueues("The second report"),
      noticeWaits("The build is green"),
      later,
      Story.when(Thread.queue(bot, "And the poster?")),
      later,
      agentSendsNow("Two tests are red"),
      later,
      assertWaits(
        "The first report",
        "The second report",
        "The build is green",
        "And the poster?",
        "Two tests are red",
      ),
      done,
      starts(/And the poster/),
    ),
  );

  it.effect("c596b6fa5e3 a message right after a turn goes before two notices that waited", () =>
    story(
      "typed-while-files-are-saved",
      {},
      othersTurnRuns,
      noticeWaits("The build is green"),
      savingFilesTakesAMinute,
      done,
      noticeWaits("The deploy is done"),
      Story.advance("4 seconds"),
      Story.when(Thread.queue(bot, "And the poster?")),
      assertWaits("The build is green", "The deploy is done", "And the poster?"),
      Story.advance("1 minute"),
      starts(/And the poster/),
    ),
  );
});
