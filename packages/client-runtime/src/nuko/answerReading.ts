import { type NukoBotQuestion, nukoQuestionOptions } from "@t3tools/contracts";
import { nukoQuestionCardView } from "@t3tools/shared/nuko/chatCards";
import { nukoDraftCardView } from "@t3tools/shared/nuko/draftCard";

import { nukoOptionLabel } from "./homeBrief.ts";

export type NukoAnswerReading =
  | { readonly kind: "send" }
  | { readonly kind: "discard" }
  | { readonly kind: "text"; readonly text: string };

const said = (text: string | undefined): NukoAnswerReading | null =>
  text === undefined || text.trim() === "" ? null : { kind: "text", text };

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
