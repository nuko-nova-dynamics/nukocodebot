import { type NukoBotQuestion, nukoQuestionOptions } from "@t3tools/contracts/nuko/botChat";
import { nukoQuestionAnswerQuestionId, nukoQuestionCardView } from "@t3tools/shared/nuko/chatCards";
import { nukoDraftCardView } from "@t3tools/shared/nuko/draftCard";

import type { ThreadStructureVisibleTurnItem } from "../state/models.ts";
import { nukoOptionLabel } from "./homeBrief.ts";

export type NukoAnswerReading =
  | { readonly kind: "send" }
  | { readonly kind: "discard" }
  | { readonly kind: "text"; readonly text: string };

const said = (text: string | undefined): NukoAnswerReading | null =>
  text === undefined || text.trim() === "" ? null : { kind: "text", text };

export function nukoAnswersInChat(
  rows: ReadonlyArray<Pick<ThreadStructureVisibleTurnItem, "item">>,
): ReadonlyArray<string> {
  const shown = new Map<string, boolean>();
  for (const { item } of rows) {
    if (item.type !== "user_message") continue;
    const questionId = nukoQuestionAnswerQuestionId(item.messageId);
    const waits = item.inputIntent === "queued_turn" && item.status === "pending";
    if (questionId !== null) shown.set(questionId, !waits);
  }
  return [...shown].flatMap(([questionId, last]) => (last ? questionId : []));
}

export const nukoChatTellsAnswer = (
  question: Pick<NukoBotQuestion, "questionId" | "delivery"> | undefined,
  answersInChat: ReadonlyArray<string>,
) =>
  question !== undefined &&
  (question.delivery === "delivered" ||
    (question.delivery !== "failed" && answersInChat.includes(question.questionId)));

export function nukoAnswerReading(question: NukoBotQuestion | undefined): NukoAnswerReading | null {
  if (question === undefined) return null;
  if (question.draft !== undefined) {
    const view = nukoDraftCardView(question, question.draft);
    if (view.status === "sent") return { kind: "send" };
    if (view.status === "discarded") return { kind: "discard" };
    return view.status === "answered" ? said(view.text ?? undefined) : null;
  }
  const view = nukoQuestionCardView(question);
  if (view.status !== "answered") return null;
  const options = nukoQuestionOptions(question);
  const picked = view.picked.map((index) => nukoOptionLabel(options[index]?.label ?? "").text);
  return said([picked.join(", "), view.text ?? ""].filter((part) => part.trim() !== "").join(". "));
}
