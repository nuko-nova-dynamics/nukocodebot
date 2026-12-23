import { MessageId } from "@t3tools/contracts";
import { nukoQuestionAnswerMessageId as answerMessageId } from "@t3tools/shared/nuko/chatCards";

export { nukoIsCardMessage, nukoIsQuestionAnswerMessage } from "@t3tools/shared/nuko/chatCards";

/** The id of the message that carries a card's answer, as the orchestrator takes it. */
export const nukoQuestionAnswerMessageId = (questionId: string, attempt: number) =>
  MessageId.make(answerMessageId(questionId, attempt));

export const nukoChiefQuestionWakeMessageId = (questionId: string) =>
  MessageId.make(`nuko-chief-question:${questionId}`);
