import { assert, it } from "@effect/vitest";
import { type NukoBotQuestionAnswer, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { setNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { NukoBotChat } from "./BotChatService.ts";
import { mergeQuestions, mergeQuestionsNotFalling, recordCardOutcomes } from "./cardOutcomes.ts";
import { chatLayer, draft } from "./questionCards.testkit.ts";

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
