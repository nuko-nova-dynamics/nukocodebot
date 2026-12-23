import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  isMessageSuppressedByControlRules,
  loadActiveControlRulesReadOnly,
} from "../memory/controlRules.ts";
import { isPrivateText } from "../memory/privateText.ts";
import { nukoQuestionAnswerMessageId } from "./answerMessage.ts";

export interface CardSource {
  readonly question_id: string;
  readonly bot_thread_id: string;
  readonly question: string;
  readonly answer_json: string | null;
  readonly asked_run_id: string | null;
  readonly delivery_attempt: number;
}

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
      !held(undefined, card.answer_json ?? "") &&
      !messages.some(({ message_id, text }) => held(message_id, text ?? ""))
    )
      kept.push(card);
  }
  return kept;
});
