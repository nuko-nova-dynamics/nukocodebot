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
  const last = queued.findLastIndex(
    (run) =>
      byOwner(run) &&
      nukoIsQuestionAnswerMessage(run.userMessageId) &&
      run.nukoPlacedByHand !== true,
  );
  const answer = queued[last];
  if (answer === undefined) return queued;
  const first = new Set(
    queued.filter((run, index) =>
      run.nukoPlacedByHand === true
        ? index < last
        : byOwner(run) && !DateTime.isGreaterThan(run.requestedAt, answer.requestedAt),
    ),
  );
  return [...first, ...queued.filter((run) => !first.has(run))];
};
