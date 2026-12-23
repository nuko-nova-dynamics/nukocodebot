import { type NukoBotQuestionOption, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  addMemoryControlRule,
  isIncognitoActiveForTurn,
  isMessageSuppressedByControlRules,
  loadActiveControlRulesReadOnly,
} from "../memory/controlRules.ts";
import { isPrivateText } from "../memory/privateText.ts";
import { nukoQuestionAnswerMessageId } from "./answerMessage.ts";

export interface CardSource {
  readonly question_id: string;
  readonly bot_thread_id: string;
  readonly question: string;
  readonly options_json: string;
  readonly answer_json: string | null;
  readonly asked_run_id: string | null;
  readonly delivery_attempt: number;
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

export const withoutHeldCards = Effect.fn("NukoBotChat.withoutHeldCards")(function* <
  Card extends CardSource,
>(sql: SqlClient.SqlClient, cards: ReadonlyArray<Card>) {
  const rulesOf = new Map<
    string,
    Effect.Success<ReturnType<typeof loadActiveControlRulesReadOnly>>
  >();
  const kept: Array<Card> = [];
  for (const card of cards) {
    const rules =
      rulesOf.get(card.bot_thread_id) ??
      (yield* loadActiveControlRulesReadOnly(sql, ThreadId.make(card.bot_thread_id)));
    rulesOf.set(card.bot_thread_id, rules);
    const messages = yield* sql<{ readonly message_id: string; readonly text: string | null }>`
      SELECT message_id, json_extract(payload_json, '$.text') AS text
      FROM orchestration_v2_projection_messages
      WHERE thread_id = ${card.bot_thread_id} AND role = 'user'
        AND (run_id = ${card.asked_run_id} OR message_id = ${nukoQuestionAnswerMessageId(card.question_id, card.delivery_attempt)})
    `;
    const held = (messageId: string | undefined, text: string) =>
      isPrivateText(text) || isMessageSuppressedByControlRules(rules, messageId, text);
    if (
      !held(undefined, card.question) &&
      !optionTexts(card).some((text) => held(undefined, text)) &&
      !answerIds(card.question_id, card.delivery_attempt).some((id) =>
        held(id, card.answer_json ?? ""),
      ) &&
      !messages.some(({ message_id, text }) => held(message_id, text ?? ""))
    )
      kept.push(card);
  }
  return kept;
});
