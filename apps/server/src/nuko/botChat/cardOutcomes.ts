import type { NukoBotQuestionAnswer } from "@t3tools/contracts/nuko/botChat";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { withoutHeldCards } from "./heldCards.ts";
import type { QuestionRow } from "./store.ts";

const DAY_MS = 24 * 3_600_000;
const DAYS_BEFORE = 14;
const DAYS_AFTER = 7;
const MUST_FALL_TO = 0.75;
const FEW_A_DAY = 1;
const BOTS_NAMED = 5;
const ASKS_ABOUT_A_MERGE = /\bmerg(?:e|ing)\b/iu;

export type CardOutcome =
  | "first_option"
  | "other_option"
  | "several"
  | "own_words"
  | "discarded"
  | "closed_unanswered"
  | "answered_by_chief";

type SettledCard = Pick<
  QuestionRow,
  | "question_id"
  | "bot_thread_id"
  | "created_at"
  | "question"
  | "options_json"
  | "status"
  | "answer_json"
  | "answered_at"
  | "closed_by"
  | "draft_json"
  | "answered_by_bot_id"
  | "asked_run_id"
  | "delivery_attempt"
>;

const outcomeOf = (card: SettledCard): CardOutcome => {
  if (card.status === "closed")
    return card.closed_by === "owner" ? "discarded" : "closed_unanswered";
  if (card.answered_by_bot_id !== null) return "answered_by_chief";
  const answer = JSON.parse(card.answer_json ?? "{}") as NukoBotQuestionAnswer;
  if ("text" in answer && (answer.text ?? "").trim() !== "") return "own_words";
  if ("options" in answer) return "several";
  if ("option" in answer && answer.option === 0) return "first_option";
  return card.draft_json === null ? "other_option" : "discarded";
};

const settledCards = Effect.fn("CardOutcomes.settled")(function* (
  sql: SqlClient.SqlClient,
  which: Statement.Fragment,
) {
  const cards = yield* sql<SettledCard>`
    SELECT question_id, bot_thread_id, created_at, question, options_json, status, answer_json, answered_at,
      closed_by, draft_json, answered_by_bot_id, asked_run_id, delivery_attempt
    FROM nuko_bot_questions q
    WHERE status IN ('answered', 'closed') AND bot_thread_id <> ''
      AND NOT (status = 'closed' AND shared_json IS NOT NULL) AND ${which}
    ORDER BY created_at, question_id
  `;
  const kept = yield* withoutHeldCards(sql, cards);
  const ids = new Set(kept.map(({ question_id }) => question_id));
  return { kept, held: cards.filter(({ question_id }) => !ids.has(question_id)) };
});

export const countSettledCards = Effect.fn("CardOutcomes.countSettled")(function* (
  sql: SqlClient.SqlClient,
  from: string,
  to: string,
) {
  return (yield* settledCards(sql, sql`answered_at > ${from} AND answered_at <= ${to}`)).kept
    .length;
});

export const recordCardOutcomes = Effect.fn("CardOutcomes.record")(function* (
  sql: SqlClient.SqlClient,
  nowMs: number,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_card_outcomes (
      question_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      about_merge INTEGER NOT NULL,
      asked_at TEXT NOT NULL,
      settled_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      checked_at_ms INTEGER NOT NULL DEFAULT 0
    )
  `;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(nuko_card_outcomes)`;
  if (!columns.some(({ name }) => name === "checked_at_ms"))
    yield* sql`ALTER TABLE nuko_card_outcomes
      ADD COLUMN checked_at_ms INTEGER NOT NULL DEFAULT 0`;
  const { kept, held } = yield* settledCards(
    sql,
    sql`NOT EXISTS (SELECT 1 FROM nuko_card_outcomes o WHERE o.question_id = q.question_id
      AND o.settled_at = COALESCE(q.answered_at, q.created_at))`,
  );
  const now = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  const forgotten = yield* settledCards(
    sql,
    sql`q.question_id IN (
      SELECT o.question_id FROM nuko_bot_questions c
      JOIN nuko_card_outcomes o
        ON o.question_id = COALESCE(json_extract(c.shared_json, '$.questionId'), c.question_id)
      JOIN nuko_memory_control_rules r ON r.bot_thread_id = c.bot_thread_id AND r.active = 1
      WHERE r.created_at_ms >= o.checked_at_ms)`,
  ).pipe(Effect.orElseSucceed(() => ({ kept: [], held: [] })));
  for (const { question_id } of forgotten.kept)
    yield* sql`UPDATE nuko_card_outcomes SET checked_at_ms = ${nowMs}
      WHERE question_id = ${question_id}`;
  for (const { question_id } of [...held, ...forgotten.held])
    yield* sql`DELETE FROM nuko_card_outcomes WHERE question_id = ${question_id}`;
  for (const card of kept)
    yield* sql`
      INSERT INTO nuko_card_outcomes (question_id, bot_thread_id, outcome, about_merge,
        asked_at, settled_at, recorded_at, checked_at_ms)
      VALUES (${card.question_id}, ${card.bot_thread_id}, ${outcomeOf(card)},
        ${card.draft_json === null && ASKS_ABOUT_A_MERGE.test(card.question) ? 1 : 0},
        ${card.created_at}, ${card.answered_at ?? card.created_at}, ${now}, ${nowMs})
      ON CONFLICT (question_id) DO UPDATE SET outcome = excluded.outcome,
        settled_at = excluded.settled_at, checked_at_ms = excluded.checked_at_ms
    `;
  return kept.length;
});

const settledMerges = (sql: SqlClient.SqlClient, fromMs: number, toMs: number) => sql`
  about_merge = 1 AND outcome NOT IN ('answered_by_chief', 'closed_unanswered')
  AND settled_at > ${DateTime.formatIso(DateTime.makeUnsafe(fromMs))}
  AND settled_at <= ${DateTime.formatIso(DateTime.makeUnsafe(toMs))}`;

export const mergeQuestions = Effect.fn("CardOutcomes.mergeQuestions")(function* (
  sql: SqlClient.SqlClient,
  fromMs: number,
  toMs: number,
) {
  const [row] = yield* sql<{ readonly asked: number; readonly first: number }>`
    SELECT COUNT(*) AS asked, COALESCE(SUM(outcome = 'first_option'), 0) AS first
    FROM nuko_card_outcomes WHERE ${settledMerges(sql, fromMs, toMs)}
  `;
  return row!;
});

export const mergeQuestionsNotFalling = Effect.fn("CardOutcomes.mergeQuestionsNotFalling")(
  function* (sql: SqlClient.SqlClient, nowMs: number) {
    const [started] = yield* sql<{ readonly at: string | null }>`
      SELECT MIN(recorded_at) AS at FROM nuko_card_outcomes`;
    if (started?.at == null) return null;
    const startedMs = Date.parse(started.at);
    if (nowMs < startedMs + DAYS_AFTER * DAY_MS) return null;
    const before = yield* mergeQuestions(sql, startedMs - DAYS_BEFORE * DAY_MS, startedMs);
    const after = yield* mergeQuestions(sql, nowMs - DAYS_AFTER * DAY_MS, nowMs);
    const perDay = { before: before.asked / DAYS_BEFORE, after: after.asked / DAYS_AFTER };
    if (perDay.after < FEW_A_DAY || perDay.after <= perDay.before * MUST_FALL_TO) return null;
    const bots = yield* sql<{ readonly title: string; readonly asked: number }>`
      SELECT t.title, COUNT(*) AS asked FROM nuko_card_outcomes o
      JOIN orchestration_v2_projection_threads t ON t.thread_id = o.bot_thread_id
      WHERE ${settledMerges(sql, nowMs - DAYS_AFTER * DAY_MS, nowMs)}
      GROUP BY o.bot_thread_id ORDER BY asked DESC LIMIT ${BOTS_NAMED}
    `;
    return { perDay, asked: after.asked, first: after.first, bots };
  },
);
