import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotQuestionOption } from "@t3tools/contracts/nuko/botChat";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  addMemoryControlRule,
  detectIncognitoDirective,
  isIncognitoActiveForTurn,
  isMessageSuppressedByControlRules,
  loadActiveControlRulesReadOnly,
  readActiveControlRules,
} from "../memory/controlRules.ts";
import { isPrivateText } from "../memory/privateText.ts";
import {
  nukoCardOfMessage,
  nukoDraftReplyPrefix,
  nukoQuestionAnswerMessageId,
} from "./answerMessage.ts";

export interface CardSource {
  readonly question_id: string;
  readonly bot_thread_id: string;
  readonly question: string;
  readonly options_json: string;
  readonly answer_json: string | null;
  readonly asked_run_id: string | null;
  readonly delivery_attempt: number;
}

interface CardCopy extends CardSource {
  readonly draft_json: string | null;
  readonly closed_reason: string | null;
}

const optionTexts = (card: CardSource) =>
  (JSON.parse(card.options_json) as ReadonlyArray<NukoBotQuestionOption>).map(
    ({ label, detail }) => `${label} ${detail ?? ""}`,
  );

const answerIds = (questionId: string, attempts: number) =>
  Array.from({ length: attempts + 1 }, (_, attempt) =>
    nukoQuestionAnswerMessageId(questionId, attempt),
  );

export const withholdIncognitoAnswer = Effect.fn("NukoBotChat.withholdIncognitoAnswer")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  questionId: string,
  text: string,
) {
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const rules = yield* loadActiveControlRulesReadOnly(sql, botThreadId);
  if (!isIncognitoActiveForTurn(botThreadId, text, nowMs, rules)) return;
  yield* addMemoryControlRule(
    {
      botThreadId,
      mode: "withhold",
      excludedMessageIds: answerIds(questionId, 0),
      createdBy: "owner",
      reason: "Card answered while incognito",
      createdAtMs: nowMs,
    },
    sql,
  );
});

export const askedOffTheRecord = Effect.fn("NukoBotChat.askedOffTheRecord")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  askedAt: string,
  asking: ReadonlyArray<{ readonly id: string; readonly text: string }>,
) {
  const nowMs = Date.parse(askedAt);
  const rules = (yield* readActiveControlRules(sql, botThreadId, {
    modes: ["incognito", "withhold"],
    nowMs,
  })).filter((rule) => rule.mode === "withhold" || rule.createdAtMs <= nowMs);
  return (
    isIncognitoActiveForTurn(botThreadId, "", nowMs, rules) ||
    asking.some(
      ({ id, text }) =>
        detectIncognitoDirective(text) ||
        rules.some(({ excludedMessageIds }) => excludedMessageIds.includes(id)),
    )
  );
});

const textsIn = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : value !== null && typeof value === "object"
      ? Object.values(value).flatMap(textsIn)
      : [];

const writtenOn = (card: CardCopy) => [
  ...[card.draft_json, card.answer_json].flatMap((json) => textsIn(JSON.parse(json ?? "null"))),
  ...textsIn(card.closed_reason),
];

type Rules = Effect.Success<ReturnType<typeof loadActiveControlRulesReadOnly>>;

const isHeld = Effect.fn("NukoBotChat.isHeldCard")(function* (
  sql: SqlClient.SqlClient,
  card: CardCopy,
  rulesOf: Map<string, Rules>,
) {
  const rules =
    rulesOf.get(card.bot_thread_id) ??
    (yield* loadActiveControlRulesReadOnly(sql, ThreadId.make(card.bot_thread_id)));
  rulesOf.set(card.bot_thread_id, rules);
  const replies = nukoDraftReplyPrefix(card.question_id);
  const messages = yield* sql<{ readonly message_id: string; readonly text: string | null }>`
    SELECT message_id, json_extract(payload_json, '$.text') AS text
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${card.bot_thread_id} AND role = 'user' AND run_id = ${card.asked_run_id}
    UNION
    SELECT message_id, json_extract(payload_json, '$.text') AS text
    FROM orchestration_v2_projection_messages
    WHERE ${sql.in("message_id", answerIds(card.question_id, card.delivery_attempt))}
      AND thread_id = ${card.bot_thread_id} AND role = 'user'
    UNION
    SELECT message_id, json_extract(payload_json, '$.text') AS text
    FROM orchestration_v2_projection_messages
    WHERE message_id >= ${replies} AND message_id < ${`${replies.slice(0, -1)};`}
      AND thread_id = ${card.bot_thread_id} AND role = 'user'
  `.pipe(NodeSqliteClient.readOnly);
  const held = (messageId: string | undefined, text: string) =>
    isPrivateText(text) || isMessageSuppressedByControlRules(rules, messageId, text);
  return (
    held(undefined, card.question) ||
    optionTexts(card).some((text) => held(undefined, text)) ||
    writtenOn(card).some((text) => held(undefined, text)) ||
    answerIds(card.question_id, card.delivery_attempt).some((id) => held(id, "")) ||
    messages.some(({ message_id, text }) => held(message_id, text ?? ""))
  );
});

const withCopies = (sql: SqlClient.SqlClient, questionId: string) =>
  sql<CardCopy>`
  WITH original AS (
    SELECT COALESCE((SELECT json_extract(shared_json, '$.questionId') FROM nuko_bot_questions
      WHERE question_id = ${questionId}), ${questionId}) AS id
  )
  SELECT question_id, bot_thread_id, question, options_json, answer_json, asked_run_id,
    delivery_attempt, draft_json, closed_reason
  FROM nuko_bot_questions, original
  WHERE bot_thread_id <> '' AND (question_id IN (${questionId}, original.id)
    OR (shared_json IS NOT NULL AND json_extract(shared_json, '$.questionId') = original.id))
`.pipe(NodeSqliteClient.readOnly);

const isHeldAnywhere = Effect.fn("NukoBotChat.isHeldAnywhere")(function* (
  sql: SqlClient.SqlClient,
  questionId: string,
  rulesOf = new Map<string, Rules>(),
) {
  for (const copy of yield* withCopies(sql, questionId))
    if (yield* isHeld(sql, copy, rulesOf)) return true;
  return false;
});

export const withoutHeldCards = Effect.fn("NukoBotChat.withoutHeldCards")(function* <
  Card extends CardSource,
>(sql: SqlClient.SqlClient, cards: ReadonlyArray<Card>) {
  const rulesOf = new Map<string, Rules>();
  return yield* Effect.filter(cards, ({ question_id }) =>
    Effect.map(isHeldAnywhere(sql, question_id, rulesOf), (held) => !held),
  );
});

export const answersHeldCard = Effect.fn("NukoBotChat.answersHeldCard")(function* (
  sql: SqlClient.SqlClient,
  messageId: string,
) {
  const questionId = nukoCardOfMessage(messageId);
  if (questionId === null) return false;
  const table = yield* sql`SELECT 1 FROM sqlite_master WHERE name = 'nuko_bot_questions'`.pipe(
    NodeSqliteClient.readOnly,
  );
  return table.length > 0 && (yield* isHeldAnywhere(sql, questionId));
});
