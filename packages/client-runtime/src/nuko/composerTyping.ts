import type { NukoAnswerChoice } from "@t3tools/shared/nuko/chatCards";

type Listener = (threadId: string) => void;

const listeners = new Set<Listener>();

/** The composer tells a Bot's presence row that the user is typing to it. */
export function nukoNotifyComposerTyping(threadId: string | null) {
  if (threadId === null) return;
  for (const listener of listeners) listener(threadId);
}

export function nukoOnComposerTyping(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Per Bot chat: explicit pre-typing choice for an empty composer (picked "Something else" or "Answer next").
const choices = new Map<string, NukoAnswerChoice>();
const choiceListeners = new Set<() => void>();

export const subscribeNukoAnswerChoice = (listener: () => void) => {
  choiceListeners.add(listener);
  return () => {
    choiceListeners.delete(listener);
  };
};

export const getNukoAnswerChoice = (key: string | null): NukoAnswerChoice | undefined =>
  key === null ? undefined : choices.get(key);

export function setNukoAnswerChoice(key: string, choice: NukoAnswerChoice) {
  choices.set(key, choice);
  for (const listener of choiceListeners) listener();
}

export function clearNukoAnswerChoice(key: string, questionId?: string) {
  const existing = choices.get(key);
  if (existing === undefined) return;
  if (questionId !== undefined && existing.questionId !== questionId) return;
  choices.delete(key);
  for (const listener of choiceListeners) listener();
}
