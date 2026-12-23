import { setNukoAnswerChoice } from "@t3tools/client-runtime/nuko/composer-typing";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { useComposerDraftStore } from "~/composerDraftStore";

export function answerInComposer(
  page: Document,
  chat: ScopedThreadRef,
  card: { readonly questionId: string; readonly question: string },
) {
  setNukoAnswerChoice(scopedThreadKey(chat), { kind: "card", questionId: card.questionId });
  useComposerDraftStore.getState().setNukoAnswer(chat, {
    kind: "question",
    questionId: card.questionId,
    question: card.question,
    explicit: true,
  });
  page
    .querySelector(`[data-nuko-question-card="${CSS.escape(card.questionId)}"]`)
    ?.closest("[data-chat-column]")
    ?.querySelector<HTMLElement>("[data-chat-composer-stack] [contenteditable=true]")
    ?.focus();
}
