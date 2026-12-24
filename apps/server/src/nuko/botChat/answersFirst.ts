import type { OrchestrationV2ConversationMessage, OrchestrationV2Run } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { nukoIsQuestionAnswerMessage } from "./answerMessage.ts";

export const nukoOwnersAnswersFirst = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  queued: ReadonlyArray<OrchestrationV2Run>,
): ReadonlyArray<OrchestrationV2Run> => {
  const owners = new Set(messages.filter(nukoIsOwnerMessage).map((message) => message.id));
  const byOwner = (run: OrchestrationV2Run) => owners.has(run.userMessageId);
  const lastAnswer = queued.findLast(
    (run) => byOwner(run) && nukoIsQuestionAnswerMessage(run.userMessageId),
  );
  if (lastAnswer === undefined) return queued;
  const goesFirst = (run: OrchestrationV2Run) =>
    byOwner(run) && !DateTime.isGreaterThan(run.requestedAt, lastAnswer.requestedAt);
  return [...queued.filter(goesFirst), ...queued.filter((run) => !goesFirst(run))];
};
