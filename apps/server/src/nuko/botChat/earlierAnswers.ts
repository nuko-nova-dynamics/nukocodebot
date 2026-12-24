import type { NukoBotQuestionAnswer, NukoBotQuestionOption, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { maskActivityText } from "../alreadyHandled/masking.ts";
import { GRAY_ZONE_LOW_THRESHOLD, scoreUserActivity } from "../alreadyHandled/scorer.ts";
import { formatOwnerTime } from "../dayReview/time.ts";
import { ownerWords } from "../owner.ts";
import { type CardSource, withoutHeldCards } from "./heldCards.ts";

const DAYS = 14;
const SHOWN = 3;

interface AnsweredCard extends CardSource {
  readonly answer_json: string;
  readonly answered_at: string;
}

const answerOf = (card: AnsweredCard) =>
  nukoPickedText(
    JSON.parse(card.options_json) as ReadonlyArray<NukoBotQuestionOption>,
    JSON.parse(card.answer_json) as NukoBotQuestionAnswer,
  );

export const nukoPickedText = (
  options: ReadonlyArray<NukoBotQuestionOption>,
  answer: NukoBotQuestionAnswer,
) => {
  const picked = "option" in answer ? [answer.option] : "options" in answer ? answer.options : [];
  const typed = "text" in answer ? (answer.text ?? "") : "";
  return [...picked.map((index) => options[index]?.label ?? ""), typed]
    .filter((part) => part !== "")
    .join("; ");
};

export const earlierAnswersText = Effect.fn("NukoBotChat.earlierAnswersText")(
  function* (
    sql: SqlClient.SqlClient,
    card: { readonly botThreadId: ThreadId; readonly question: string; readonly nowMs: number },
  ) {
    const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
    const rows = yield* sql<AnsweredCard>`
      SELECT question_id, bot_thread_id, question, options_json, answer_json, answered_at,
        asked_run_id, delivery_attempt
      FROM nuko_bot_questions
      WHERE bot_thread_id = ${card.botThreadId} AND status = 'answered'
        AND answer_json IS NOT NULL AND answered_by_bot_id IS NULL AND draft_json IS NULL
        AND answered_at > ${iso(card.nowMs - DAYS * 24 * 3_600_000)}
        AND answered_at <= ${iso(card.nowMs)}
    `;
    const cards = new Map(
      (yield* withoutHeldCards(sql, rows)).map((row) => [row.question_id, row] as const),
    );
    const { candidates } = scoreUserActivity(
      card.question,
      [...cards.values()].map((row) => ({
        id: row.question_id,
        source: "nuko",
        machine: "",
        environmentId: null,
        link: null,
        title: "",
        project: "",
        branch: null,
        pullRequests: [],
        model: null,
        status: "completed",
        settled: true,
        createdAt: row.answered_at,
        updatedAt: row.answered_at,
        firstUser: row.question,
        lastMsg: answerOf(row),
      })),
      { topK: SHOWN, nowMs: card.nowMs },
    );
    const lines = candidates
      .filter(({ score }) => score >= GRAY_ZONE_LOW_THRESHOLD)
      .map(({ entry }) => {
        const asked = JSON.stringify(maskActivityText(entry.firstUser, 400));
        const answered = JSON.stringify(maskActivityText(entry.lastMsg, 300));
        return `- ${formatOwnerTime(entry.updatedAt)}. Asked: ${asked} Answered: ${answered}`;
      });
    return lines.length === 0
      ? ""
      : [
          `${ownerWords().possessive} earlier answers to this Bot on cards that look alike. Check that they are about the same job before you use one:`,
          ...lines,
        ].join("\n");
  },
  Effect.orElseSucceed(() => ""),
);
