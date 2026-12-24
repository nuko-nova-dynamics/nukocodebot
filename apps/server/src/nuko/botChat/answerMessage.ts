import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import {
  nukoIsQuestionAnswerMessage,
  nukoQuestionAnswerMessageId as answerMessageId,
  nukoQuestionAnswerQuestionId,
} from "@t3tools/shared/nuko/chatCards";

import { nukoIsOwnerMessage } from "../ownerMessage.ts";

export { nukoIsQuestionAnswerMessage };

type Written = Parameters<typeof nukoIsOwnerMessage>[0];

export const nukoIsOwnersCardAnswer = (message: Written & { readonly id: MessageId }) =>
  nukoIsQuestionAnswerMessage(message.id) && nukoIsOwnerMessage(message);

export const nukoCardAnswerPosition = (
  { runs, messages }: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  answer: Written & { readonly messageId: MessageId },
): number | undefined => {
  if (!nukoIsOwnersCardAnswer({ ...answer, id: answer.messageId })) return undefined;
  const others = messages
    .filter((message) => !message.notification && !message.delegatedCompletion)
    .filter((message) => !nukoIsOwnerMessage(message))
    .map((message) => message.id);
  const positions = runs
    .filter((run) => run.status === "queued" && others.includes(run.userMessageId))
    .map((run) => run.queuePosition ?? run.ordinal);
  return positions.length === 0 ? undefined : Math.min(...positions);
};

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
