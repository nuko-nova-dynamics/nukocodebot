import { beforeEach, assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotQuestionAnswer } from "@t3tools/contracts/nuko/botChat";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../memory/controlRules.ts";
import { setNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { NukoBotChat } from "./BotChatService.ts";
import { mergeQuestions, mergeQuestionsNotFalling, recordCardOutcomes } from "./cardOutcomes.ts";
import { earlierAnswersText } from "./earlierAnswers.ts";
import { chatLayer, draft } from "./questionCards.testkit.ts";
import { swapBotDecidesOffTheRecord } from "../memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const BOT = ThreadId.make("bot:site");
const CHIEF = { botThreadId: ThreadId.make("bot:chief"), name: "Nico" };
const DAY = 24 * 3_600_000;
const START = Date.UTC(2026, 11, 20, 15);
const TWO = [{ label: "Yes" }, { label: "Not yet" }];

const card = Effect.fn("card")(function* (
  question: string,
  settle: NukoBotQuestionAnswer | "discard" | "close",
  at: number,
  options: {
    readonly byChief?: true;
    readonly draft?: true;
    readonly multiSelect?: true;
  } = {},
) {
  const chat = yield* NukoBotChat;
  yield* TestClock.setTime(at);
  const { questionId } = yield* chat.ask({
    botThreadId: BOT,
    question,
    options: options.draft === true ? [{ label: "Send" }, { label: "Discard" }] : TWO,
    ...(options.draft === true ? { draft } : {}),
    ...(options.multiSelect === true ? { multiSelect: true } : {}),
    runId: null,
  });
  if (settle === "discard") yield* chat.dismissQuestion({ threadId: BOT, questionId });
  else if (settle === "close")
    yield* chat.closeQuestion({ botThreadId: BOT, questionId, reason: "No longer needed" });
  else
    yield* chat.recordAnswer({
      threadId: BOT,
      questionId,
      answer: settle,
      source: "web",
      ...(options.byChief === true ? { answeredBy: CHIEF } : {}),
    });
  return questionId;
});

const run = <A, E>(test: Effect.Effect<A, E, NukoBotChat | SqlClient.SqlClient>) =>
  Effect.suspend(() => {
    setNukoOwner(TEST_OWNER);
    return test;
  }).pipe(Effect.provide(chatLayer()));

it.effect("records once how each card ended, and nothing from a private one", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = (hour: number) => START - DAY + hour * 3_600_000;
      const ended = [
        [yield* card("PR #12 is green. Merge it?", { option: 0 }, at(1)), "first_option", 1],
        [yield* card("Blue header?", { option: 1 }, at(2)), "other_option", 0],
        [
          yield* card("Which pages?", { options: [0, 1] }, at(3), { multiSelect: true }),
          "several",
          0,
        ],
        [yield* card("Merge the menu fix?", { text: "after lunch" }, at(4)), "own_words", 1],
        [yield* card("Keep the old logo?", "discard", at(5)), "discarded", 0],
        [yield* card("Merge the font fix?", "close", at(6)), "closed_unanswered", 1],
        [
          yield* card("Merge PR 13?", { option: 0 }, at(7), { byChief: true }),
          "answered_by_chief",
          1,
        ],
        [
          yield* card("Send the pull request note?", { option: 1 }, at(8), { draft: true }),
          "discarded",
          0,
        ],
      ];
      yield* card("Keep this private: merge the surprise page?", { option: 0 }, at(9));
      assert.strictEqual(yield* recordCardOutcomes(sql, START), ended.length);
      assert.strictEqual(yield* recordCardOutcomes(sql, START), 0);
      const rows = yield* sql<{
        readonly question_id: string;
        readonly outcome: string;
        readonly about_merge: number;
      }>`SELECT question_id, outcome, about_merge FROM nuko_card_outcomes ORDER BY asked_at`;
      assert.deepEqual(
        rows.map(({ question_id, outcome, about_merge }) => [question_id, outcome, about_merge]),
        ended,
      );
      assert.deepEqual(yield* mergeQuestions(sql, START - DAY, START), { asked: 2, first: 1 });
    }),
  ),
);

it.effect(
  "keeps nothing of a card answered or dismissed while incognito, before its delivery",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* addMemoryControlRule(
          {
            botThreadId: BOT,
            mode: "incognito",
            createdAtMs: START - DAY,
            expiresAtMs: START - DAY / 2,
          },
          sql,
        );
        const inside = START - DAY + 3_600_000;
        yield* card("Merge the quiet page?", { option: 0 }, inside);
        yield* card("Keep the quiet page?", "discard", inside + 1);
        yield* card("Merge the loud page?", { option: 0 }, START - 3_600_000);
        yield* TestClock.setTime(START);
        assert.strictEqual(yield* recordCardOutcomes(sql, START), 1);
        const text = yield* earlierAnswersText(sql, {
          botThreadId: BOT,
          question: "Merge the quiet page now?",
          nowMs: START,
        });
        assert.notInclude(text, "quiet");
      }),
    ).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
);

it.effect("leaves out a card whose option is private, and one that only names a pull request", () =>
  run(
    Effect.gen(function* () {
      const chat = yield* NukoBotChat;
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(START - DAY);
      const { questionId } = yield* chat.ask({
        botThreadId: BOT,
        question: "What should the Riverside page say?",
        options: [{ label: "Keep this private: the acquisition" }, { label: "Nothing" }],
        runId: null,
      });
      yield* chat.recordAnswer({ threadId: BOT, questionId, answer: { option: 0 }, source: "web" });
      yield* card("Which screenshot belongs on PR #123?", { option: 0 }, START - DAY + 1);
      yield* TestClock.setTime(START);
      assert.strictEqual(yield* recordCardOutcomes(sql, START), 1);
      assert.strictEqual((yield* mergeQuestions(sql, START - 2 * DAY, START)).asked, 0);
    }),
  ),
);

it.effect("follows a card whose answer could not be delivered and was then dismissed", () =>
  run(
    Effect.gen(function* () {
      const chat = yield* NukoBotChat;
      const sql = yield* SqlClient.SqlClient;
      const questionId = yield* card("Merge the menu fix?", { option: 0 }, START - DAY);
      yield* recordCardOutcomes(sql, START - DAY + 1);
      yield* chat.delivery.move((yield* chat.delivery.find(questionId))!, ["pending"], "failed");
      yield* TestClock.setTime(START);
      yield* chat.dismissQuestion({ threadId: BOT, questionId });
      yield* recordCardOutcomes(sql, START);
      assert.deepEqual(
        yield* sql`SELECT outcome, recorded_at < settled_at AS kept FROM nuko_card_outcomes`,
        [{ outcome: "discarded", kept: 1 }],
      );
      const quiet = yield* card("Merge the quiet fix?", { option: 0 }, START + 1);
      yield* recordCardOutcomes(sql, START + 2);
      yield* chat.delivery.move((yield* chat.delivery.find(quiet))!, ["pending"], "failed");
      yield* addMemoryControlRule(
        { botThreadId: BOT, mode: "incognito", createdAtMs: START + 3, expiresAtMs: START + DAY },
        sql,
      );
      yield* TestClock.setTime(START + 4);
      yield* chat.dismissQuestion({ threadId: BOT, questionId: quiet });
      yield* recordCardOutcomes(sql, START + 5);
      assert.lengthOf(yield* sql`SELECT 1 FROM nuko_card_outcomes WHERE question_id = ${quiet}`, 0);
    }),
  ).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
);

const mergesOver = Effect.fn("mergesOver")(function* (from: number, days: number, each: number) {
  for (let index = 0; index < days * each; index += 1)
    yield* card(`Merge PR ${index + 1}?`, { option: 0 }, from + ((index + 0.5) * DAY) / each);
});

it.effect.each([
  { a_day: 3, told: true },
  { a_day: 2, told: false },
])("a week after it starts, says whether merge questions fell: $a_day a day", ({ a_day, told }) =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, payload_json, provider_instance_id)
        VALUES (${BOT}, 'project', 'Site Bot', 'codex', 'full-access', 'default', '', '', '{}', 'codex')`;
      yield* mergesOver(START - 14 * DAY, 14, 3);
      yield* recordCardOutcomes(sql, START);
      yield* mergesOver(START, 7, a_day);
      yield* recordCardOutcomes(sql, START + 7 * DAY);
      assert.isNull(yield* mergeQuestionsNotFalling(sql, START + 6 * DAY));
      assert.deepEqual(
        yield* mergeQuestionsNotFalling(sql, START + 7 * DAY),
        told
          ? {
              perDay: { before: 3, after: 3 },
              asked: 21,
              first: 21,
              bots: [{ title: "Site Bot", asked: 21 }],
            }
          : null,
      );
    }),
  ),
);

it.effect("drops the record of a card the owner later asks to forget", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* card("Use the lighthouse photo for Mira?", { option: 0 }, START - DAY);
      const other = yield* card("Blue header?", { option: 0 }, START - DAY + 1);
      yield* recordCardOutcomes(sql, START);
      yield* addMemoryControlRule(
        {
          botThreadId: BOT,
          mode: "forget",
          claim: "the lighthouse photo for Mira",
          createdBy: "owner",
          reason: "The owner asked to forget it",
          createdAtMs: START + DAY,
        },
        sql,
      );
      yield* recordCardOutcomes(sql, START + DAY);
      const left = yield* sql<{ readonly question_id: string }>`
        SELECT question_id FROM nuko_card_outcomes`;
      assert.deepEqual(
        left.map(({ question_id }) => question_id),
        [other],
      );
    }).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
  ),
);

it.effect("reads an answer's own text, not how it is stored, when it looks for private words", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* card("Which day?", { text: "Friday\nkeep this private" }, START - DAY);
      yield* card("Which color?", { text: "blue" }, START - DAY + 1);
      assert.strictEqual(yield* recordCardOutcomes(sql, START), 1);
    }),
  ),
);

it.effect("drops the record of a shared card once a Bot with a copy of it must forget it", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const other = ThreadId.make("bot:other");
      const id = yield* card("Use the lighthouse photo for Mira?", { option: 0 }, START - DAY);
      yield* sql`INSERT INTO nuko_bot_questions (question_id, bot_thread_id, created_at, question,
          options_json, status, shared_json)
        SELECT 'copy', ${other}, created_at, question, options_json, 'shared',
          ${JSON.stringify({ questionId: id })} FROM nuko_bot_questions WHERE question_id = ${id}`;
      const count = Effect.map(sql`SELECT 1 FROM nuko_card_outcomes`, (rows) => rows.length);
      yield* recordCardOutcomes(sql, START);
      assert.strictEqual(yield* count, 1);
      yield* addMemoryControlRule(
        {
          botThreadId: other,
          mode: "forget",
          claim: "the lighthouse photo for Mira",
          createdBy: "owner",
          reason: "The owner asked to forget it",
          createdAtMs: START + DAY,
        },
        sql,
      );
      yield* recordCardOutcomes(sql, START + DAY);
      assert.strictEqual(yield* count, 0);
    }).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
  ),
);

it.effect("keeps a draft card out when its subject, text or address is held", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const parts = [
        { subject: "Keep this private: the offer" },
        { body: "Off the record, the offer is final." },
        { to: "lighthouse@acme.example" },
      ];
      for (const [index, part] of parts.entries()) {
        const id = yield* card("Send this?", { option: 1 }, START - DAY + index, { draft: true });
        yield* sql`UPDATE nuko_bot_questions SET draft_json = ${JSON.stringify({ ...draft, ...part })}
          WHERE question_id = ${id}`;
      }
      const sent = yield* card("Send that?", { option: 0 }, START - DAY + 5, { draft: true });
      yield* sql`UPDATE nuko_bot_questions SET answer_json = ${JSON.stringify({
        option: 0,
        draft: { ...draft, body: "Keep this confidential." },
      })} WHERE question_id = ${sent}`;
      yield* card("Send the plain one?", { option: 1 }, START - DAY + 6, { draft: true });
      yield* addMemoryControlRule(
        { botThreadId: BOT, mode: "forget", claim: "lighthouse@acme.example", createdBy: "owner" },
        sql,
      );
      assert.strictEqual(yield* recordCardOutcomes(sql, START), 1);
    }).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
  ),
);
