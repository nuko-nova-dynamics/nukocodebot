import { MessageId } from "@t3tools/contracts";

/** Starts the id of the message that carries Julio's answer to a question card. */
const NUKO_QUESTION_ANSWER_MESSAGE_PREFIX = "nuko-question-answer:";

/**
 * The message that carries a card's answer to its Bot. The id is fixed per card and attempt, so a
 * send repeated after a restart is the same command and the Bot's thread tells whether it arrived.
 * A later attempt (Send again) is its own message.
 */
export const nukoQuestionAnswerMessageId = (questionId: string, attempt: number) =>
  MessageId.make(
    `${NUKO_QUESTION_ANSWER_MESSAGE_PREFIX}${questionId}${attempt === 0 ? "" : `:${attempt}`}`,
  );

/** The card stores the answer; its message only carries it, so nothing may change the message. */
export const nukoIsQuestionAnswerMessage = (messageId: string) =>
  messageId.startsWith(NUKO_QUESTION_ANSWER_MESSAGE_PREFIX);
