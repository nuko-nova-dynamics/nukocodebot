import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

export type NukoCardAnswerMeta =
  | {
      readonly folded: true;
      readonly id: string;
      readonly runId: OrchestrationV2TurnItem["runId"];
      readonly ordinal: number;
    }
  | { readonly folded: false };

export function nukoCardAnswerMeta(
  visibleTurnItems: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
  foldedAnswerRunIdByMessageId: ReadonlyMap<string, OrchestrationV2TurnItem["runId"]>,
): (item: OrchestrationV2TurnItem) => NukoCardAnswerMeta | undefined {
  const answerItemByKey = new Map<string, OrchestrationV2TurnItem>();
  for (const { item } of visibleTurnItems) {
    if (item.type === "user_message") answerItemByKey.set(item.messageId, item);
  }
  return (item) => {
    if (item.type !== "user_input_request" || !item.questionAnswer) return undefined;
    const answer = answerItemByKey.get(`async-answer:${item.questionAnswer.requestId}`);
    if (answer === undefined || answer.type !== "user_message") return undefined;
    if (
      foldedAnswerRunIdByMessageId.get(answer.messageId) === answer.runId &&
      answer.runId === item.runId
    )
      return { folded: true, id: answer.messageId, runId: answer.runId, ordinal: answer.ordinal };
    return { folded: false };
  };
}
