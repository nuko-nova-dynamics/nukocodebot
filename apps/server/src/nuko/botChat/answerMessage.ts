import { MessageId } from "@t3tools/contracts";
import { nukoQuestionAnswerMessageId as answerMessageId } from "@t3tools/shared/nuko/chatCards";

export { nukoIsQuestionAnswerMessage } from "@t3tools/shared/nuko/chatCards";

/** The id of the message that carries a card's answer, as the orchestrator takes it. */
export const nukoQuestionAnswerMessageId = (questionId: string, attempt: number) =>
  MessageId.make(answerMessageId(questionId, attempt));

/** The id of the private server wake that sends a reporting Bot's card to the chief of staff. */
export const nukoChiefQuestionWakeMessageId = (questionId: string) =>
  MessageId.make(`nuko-chief-question:${questionId}`);
