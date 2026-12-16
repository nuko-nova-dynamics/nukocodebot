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

export function nukoCardAnswerEqual(
  left: NukoFeedCardAnswer | undefined,
  right: NukoFeedCardAnswer | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (!left.folded || !right.folded) return left.folded === right.folded;
  return left.id === right.id && left.runId === right.runId && left.ordinal === right.ordinal;
}

export function nukoCardAnswersEqual(
  left: ReadonlyMap<string, NukoFeedCardAnswer>,
  right: ReadonlyMap<string, NukoFeedCardAnswer>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (!right.has(key) || !nukoCardAnswerEqual(value, right.get(key))) return false;
  }
  return true;
}

export function nukoCardAnswerOf(
  item: OrchestrationV2ProjectedTurnItem["item"],
  answers: ReadonlyMap<string, NukoFeedCardAnswer>,
): NukoFeedCardAnswer | undefined {
  return item.type === "user_input_request" && item.questionAnswer
    ? answers.get(`async-answer:${item.questionAnswer.requestId}`)
    : undefined;
}

export function nukoWithCardAnswer<T extends object>(
  activity: T,
  cardAnswer: NukoFeedCardAnswer | undefined,
): T | (T & { readonly nukoCardAnswer: NukoFeedCardAnswer }) {
  return cardAnswer === undefined ? activity : { ...activity, nukoCardAnswer: cardAnswer };
}
