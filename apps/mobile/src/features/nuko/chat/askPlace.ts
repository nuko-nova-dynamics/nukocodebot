import type { NukoBotQuestion } from "@t3tools/contracts/nuko/botChat";

export interface AskPlace {
  readonly conversations: boolean;
  readonly deskShows: boolean;
}

export const feedGivesWay = (
  place: AskPlace,
  ask: { readonly waits: boolean; readonly told?: boolean },
): boolean => place.conversations && (ask.told === true || (ask.waits && place.deskShows));

export const deskTakes = (
  question: Pick<NukoBotQuestion, "closed" | "answeredBy" | "delivery"> | undefined,
): boolean =>
  question?.closed === undefined &&
  (question?.answeredBy === undefined || question.delivery === "failed");

const shown = new Map<string, number>();
const listeners = new Set<() => void>();

function count(chat: string, change: 1 | -1) {
  shown.set(chat, (shown.get(chat) ?? 0) + change);
  for (const listener of listeners) listener();
}

export const desksOnScreen = {
  has: (chat: string) => (shown.get(chat) ?? 0) > 0,
  show(chat: string) {
    count(chat, 1);
    return () => count(chat, -1);
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
};
