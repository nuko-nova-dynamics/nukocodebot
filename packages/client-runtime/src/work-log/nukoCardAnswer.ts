import type { OrchestrationV2ProjectedTurnItem, OrchestrationV2TurnItem } from "@t3tools/contracts";

export type NukoFeedCardAnswer =
  | {
      readonly folded: true;
      readonly id: string;
      readonly runId: OrchestrationV2TurnItem["runId"];
      readonly ordinal: number;
    }
  | { readonly folded: false };

export function buildNukoCardAnswerMap(
  visibleTurnItems: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
  foldedAnswerRunIdByMessageId: ReadonlyMap<string, OrchestrationV2TurnItem["runId"]>,
): Map<string, NukoFeedCardAnswer> {
  const answerItemByKey = new Map<string, OrchestrationV2TurnItem>();
  for (const { item } of visibleTurnItems) {
    if (item.type === "user_message") answerItemByKey.set(item.messageId, item);
  }
  const answers = new Map<string, NukoFeedCardAnswer>();
  for (const { item } of visibleTurnItems) {
    if (item.type !== "user_input_request" || !item.questionAnswer) continue;
    const key = `async-answer:${item.questionAnswer.requestId}`;
    const answer = answerItemByKey.get(key);
    if (answer?.type !== "user_message") continue;
    answers.set(
      key,
      foldedAnswerRunIdByMessageId.get(answer.messageId) === answer.runId &&
        answer.runId === item.runId
        ? { folded: true, id: answer.messageId, runId: answer.runId, ordinal: answer.ordinal }
        : { folded: false },
    );
  }
  return answers;
}

export function nukoCardAnswersEqual(
  left: ReadonlyMap<string, NukoFeedCardAnswer>,
  right: ReadonlyMap<string, NukoFeedCardAnswer>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    const other = right.get(key);
    if (other === undefined || other.folded !== value.folded) return false;
    if (value.folded && other.folded) {
      if (value.id !== other.id || value.runId !== other.runId || value.ordinal !== other.ordinal)
        return false;
    }
  }
  return true;
}

export function nukoWithCardAnswer<T extends object>(
  activity: T,
  item: OrchestrationV2ProjectedTurnItem["item"],
  answers: ReadonlyMap<string, NukoFeedCardAnswer>,
): T | (T & { readonly nukoCardAnswer: NukoFeedCardAnswer }) {
  const cardAnswer =
    item.type === "user_input_request" && item.questionAnswer
      ? answers.get(`async-answer:${item.questionAnswer.requestId}`)
      : undefined;
  return cardAnswer === undefined ? activity : { ...activity, nukoCardAnswer: cardAnswer };
}
