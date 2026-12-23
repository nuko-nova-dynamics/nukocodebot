import { MessageId } from "@t3tools/contracts";
import {
  nukoQuestionAnswerMessageId as answerMessageId,
  nukoQuestionAnswerQuestionId,
} from "@t3tools/shared/nuko/chatCards";

export { nukoIsQuestionAnswerMessage } from "@t3tools/shared/nuko/chatCards";

/** The id of the message that carries a card's answer, as the orchestrator takes it. */
export const nukoQuestionAnswerMessageId = (questionId: string, attempt: number) =>
  MessageId.make(answerMessageId(questionId, attempt));

export const nukoChiefQuestionWakeMessageId = (questionId: string) =>
  MessageId.make(`nuko-chief-question:${questionId}`);

export const nukoDraftReplyPrefix = (questionId: string) => `nuko-draft-reply:${questionId}:`;

export const nukoDraftReplyMessageId = (questionId: string, atMs: number) =>
  MessageId.make(`${nukoDraftReplyPrefix(questionId)}${atMs}`);

export const nukoCardOfMessage = (messageId: string): string | null =>
  nukoQuestionAnswerQuestionId(messageId) ??
  /^nuko-draft-reply:(.+):\d+$/u.exec(messageId)?.[1] ??
  null;
