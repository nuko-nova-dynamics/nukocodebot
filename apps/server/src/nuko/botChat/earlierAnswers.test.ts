import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotQuestionAnswer } from "@t3tools/contracts/nuko/botChat";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { setNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { NukoBotChat } from "./BotChatService.ts";
import { earlierAnswersText } from "./earlierAnswers.ts";
import { chatLayer } from "./questionCards.testkit.ts";

const BOT = ThreadId.make("bot:site");
const NOW = Date.UTC(2026, 11, 20, 15);
const HOUR = 3_600_000;

const answered = Effect.fn("answered")(function* (
  question: string,
  answer: NukoBotQuestionAnswer,
  hoursAgo: number,
  options: { readonly bot?: ThreadId; readonly byChief?: true } = {},
) {
  const chat = yield* NukoBotChat;
  const bot = options.bot ?? BOT;
  yield* TestClock.setTime(NOW - hoursAgo * HOUR);
  const { questionId } = yield* chat.ask({
    botThreadId: bot,
    question,
    options: [{ label: "Yes, all of it" }, { label: "No" }],
    runId: null,
  });
  yield* chat.recordAnswer({
    threadId: bot,
    questionId,
    answer,
    source: "web",
    ...(options.byChief === true
      ? { answeredBy: { botThreadId: ThreadId.make("bot:chief"), name: "Nico" } }
      : {}),
  });
});

it.effect("shows the chief only the owner's own answers to this Bot on cards that look alike", () =>
  Effect.gen(function* () {
    setNukoOwner(TEST_OWNER);
    const sql = yield* SqlClient.SqlClient;
    for (const [index, other] of [
      "Which font for the Maple bakery hours board?",
      "Should the Hopper backup run at 2 AM?",
      "Keep the Oakridge gallery at three columns?",
      "Group the Fernwood sermons by speaker?",
    ].entries())
      yield* answered(other, { option: 0 }, 60 + index);
    yield* answered("Rebuild the Riverside volunteer calendar week view?", { option: 0 }, 30);
    yield* answered(
      "Riverside volunteer calendar week view: start on Monday?",
      { text: "Sunday, like the old one" },
      20,
    );
    yield* answered("Riverside volunteer calendar: print view?", { option: 0 }, 15, {
      byChief: true,
    });
    yield* answered("Riverside volunteer calendar: dark view?", { option: 0 }, 14, {
      bot: ThreadId.make("bot:other"),
    });
    yield* answered("Off the record, Riverside volunteer calendar: party?", { option: 0 }, 13);
    const text = yield* earlierAnswersText(sql, {
      botThreadId: BOT,
      question: "Riverside volunteer calendar: start the week view now?",
      nowMs: NOW,
    });
    assert.include(text, 'Answered: "Yes, all of it"');
    assert.include(text, 'Answered: "Sunday, like the old one"');
    for (const kept of ["print view", "dark view", "party", "Maple"]) assert.notInclude(text, kept);
    assert.strictEqual(
      yield* earlierAnswersText(sql, {
        botThreadId: BOT,
        question: "Which logo should the Willow clinic sign use?",
        nowMs: NOW,
      }),
      "",
    );
  }).pipe(Effect.provide(chatLayer())),
);
