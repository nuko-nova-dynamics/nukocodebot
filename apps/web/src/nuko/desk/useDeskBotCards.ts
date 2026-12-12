import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { botChatEnvironment } from "~/nuko/botUi/state";

import type { DeskBotCards } from "./desk.logic";

/**
 * Each Bot's chat state and pending suggestions, from the same subscriptions its chat renders.
 * Keyed by the Bots' refs so the same list reuses the atom.
 */
const botCardsAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyMap<string, DeskBotCards> => {
    const refs = key === "" ? [] : (JSON.parse(key) as Array<ScopedThreadRef>);
    return new Map(
      refs.map((ref) => {
        const chat = get(
          botChatEnvironment.live({
            environmentId: ref.environmentId,
            input: { threadId: ref.threadId },
          }),
        );
        const suggestions = get(
          botChatEnvironment.listProactiveProposals({
            environmentId: ref.environmentId,
            input: { threadId: ref.threadId, includeDecided: false },
          }),
        );
        return [
          scopedThreadKey(ref),
          {
            chat: AsyncResult.getOrElse(chat, () => null),
            suggestions: AsyncResult.getOrElse(suggestions, () => null)?.proposals ?? null,
          },
        ] as const;
      }),
    );
  }).pipe(Atom.withLabel(`web-desk-bot-cards:${key}`)),
);

export function useDeskBotCards(
  bots: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyMap<string, DeskBotCards> {
  const key =
    bots.length === 0
      ? ""
      : JSON.stringify(bots.map((bot) => scopeThreadRef(bot.environmentId, bot.id)));
  return useAtomValue(botCardsAtom(key));
}
