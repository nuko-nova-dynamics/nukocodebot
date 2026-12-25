import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { NukoBotQuestionAnswer } from "@t3tools/contracts/nuko/botChat";
import {
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2RunJson,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { nukoQuestionAnswerMessageId } from "./answerMessage.ts";
import { nukoCompletedRunTookPrompt } from "./answerTaken.ts";

const legacyPrefix = nukoQuestionAnswerMessageId("", 0);
const encodeQuestionIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(NukoBotQuestionAnswer), {
  onExcessProperty: "error",
});
const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeRun = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestrationV2RunJson));

interface EvidenceRow {
  readonly question_id: string;
  readonly question: string;
  readonly answer_json: string;
  readonly message_json: string;
  readonly run_json: string;
  readonly run_id: string;
}

function matchesHistoricalTypedEnvelope(question: string, typed: string, envelope: string) {
  const matches = (lineBreaks: RegExp) => {
    const quoted = question
      .split(lineBreaks)
      .map((line) => `> ${line}`.trimEnd())
      .join("\n");
    return envelope === `${quoted}\n\n${typed}`;
  };
  // Both writers preceded delivery records: 8de78390 split CR/LF; 5fe1df97 also
  // split Unicode separators. Match an exact envelope, never approximate a quote.
  return (
    matches(/\r\n|[\r\n]/u) ||
    (/[\u0085\u2028\u2029]/u.test(question) && matches(/\r\n|[\r\n\u0085\u2028\u2029]/u))
  );
}

// Only a same-Bot completed run's original prompt can attest a legacy answer.
// Return the typed owner text, never the quoted question or a Bot-authored option label.
export const readLegacyTypedAnswers = Effect.fn("Nuko.readLegacyTypedAnswers")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  messageIds: ReadonlyArray<string>,
) {
  const questionIds = messageIds.flatMap((id) => {
    if (!id.startsWith(legacyPrefix)) return [];
    const questionId = id.slice(legacyPrefix.length);
    return questionId === "" || questionId.includes(":") ? [] : [questionId];
  });
  const answers = new Map<string, string>();
  if (questionIds.length === 0) return answers;

  // SQLite can otherwise reorder the joins to start with every message on this Bot. Walking
  // the caller's bounded candidate IDs first keeps the work proportional to one page or window.
  const rows = yield* sql<EvidenceRow>`
    SELECT card.question_id, card.question, card.answer_json,
           message.payload_json AS message_json, run.payload_json AS run_json, run.run_id
    FROM json_each(${encodeQuestionIds(questionIds)}) AS wanted
    CROSS JOIN nuko_bot_questions AS card ON card.question_id = wanted.value
    CROSS JOIN orchestration_v2_projection_messages AS message
      ON message.message_id = (${legacyPrefix} || card.question_id)
      AND message.thread_id = card.bot_thread_id
    CROSS JOIN orchestration_v2_projection_runs AS run
      ON run.run_id = message.run_id AND run.thread_id = card.bot_thread_id
    WHERE card.bot_thread_id = ${botThreadId}
      AND card.status = 'answered' AND card.answered_at IS NOT NULL
      AND card.delivery IS NULL AND card.delivery_attempt = 0 AND card.answer_source IS NULL
      AND message.role = 'user' AND message.streaming = 0
      AND run.status = 'completed' AND run.completed_at IS NOT NULL
  `.pipe(Effect.orElseSucceed(() => []));
  for (const row of rows) {
    const decodedAnswer = decodeAnswer(row.answer_json);
    const decodedMessage = decodeMessage(row.message_json);
    const decodedRun = decodeRun(row.run_json);
    if (
      Option.isNone(decodedAnswer) ||
      !("text" in decodedAnswer.value) ||
      "options" in decodedAnswer.value ||
      Option.isNone(decodedMessage) ||
      Option.isNone(decodedRun)
    ) {
      continue;
    }
    const messageId = nukoQuestionAnswerMessageId(row.question_id, 0);
    const message = decodedMessage.value;
    const run = decodedRun.value;
    if (
      message.id !== messageId ||
      message.threadId !== botThreadId ||
      message.runId !== row.run_id ||
      message.role !== "user" ||
      message.streaming ||
      !nukoIsOwnerMessage(message) ||
      (message.creationSource !== "web" && message.creationSource !== "mobile") ||
      message.notification !== undefined ||
      message.delegatedCompletion !== undefined ||
      message.attachments.length > 0 ||
      run.id !== row.run_id ||
      run.threadId !== botThreadId ||
      run.userMessageId !== messageId ||
      run.completedAt === null ||
      !nukoCompletedRunTookPrompt(run)
    ) {
      continue;
    }
    const typed = decodedAnswer.value.text.trim();
    if (typed !== "" && matchesHistoricalTypedEnvelope(row.question, typed, message.text)) {
      answers.set(messageId, typed);
    }
  }
  return answers;
});
