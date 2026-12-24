import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { formatOwnerTime } from "../dayReview/time.ts";
import { ownerWords } from "../owner.ts";
import { DISMISSED_CARD_NOTICE, noticeForLater } from "../wakeNews.ts";
import { nukoClip } from "./clip.ts";
import type { QuestionRow } from "./store.ts";

const mailText = (state: QuestionRow["mail_state"]) =>
  state === null
    ? ""
    : state === "sent"
      ? " Its email went out: do not send it again."
      : state === "failed"
        ? " Its email did not go out."
        : " Its email may have gone out: check before you send anything.";

const dismissalText = (card: QuestionRow, dismissedAt: string) => {
  const owner = ownerWords();
  const what =
    card.status === "open"
      ? "without answering it. That is neither a yes nor a no."
      : `after ${owner.their} answer to it did not reach you. Do not guess the answer.${mailText(card.mail_state)}`;
  return `${owner.Name} dismissed the card ${JSON.stringify(nukoClip(card.question, 300))} (questionId ${card.question_id}) on ${formatOwnerTime(dismissedAt)} ${what} Do not put the same question on a new card, reworded or under another subject, unless ${owner.they} ${owner.verb("asks", "ask")} for it or something new changes the decision.`;
};

export const tellBotsOfDismissal = Effect.fn("NukoBotChat.tellBotsOfDismissal")(function* (
  sql: SqlClient.SqlClient,
  card: QuestionRow,
  dismissedAt: string,
) {
  const followers = yield* sql<{ readonly bot: ThreadId }>`
    SELECT bot_thread_id AS bot FROM nuko_bot_questions
    WHERE status = 'shared' AND source_state = 'open'
      AND json_extract(shared_json, '$.questionId') = ${card.question_id}
      AND json_extract(shared_json, '$.environmentId') IS NULL
  `;
  for (const bot of new Set([card.bot_thread_id as ThreadId, ...followers.map(({ bot }) => bot)]))
    yield* noticeForLater(
      sql,
      bot,
      `${DISMISSED_CARD_NOTICE}${card.question_id}`,
      dismissalText(card, dismissedAt),
    );
});
