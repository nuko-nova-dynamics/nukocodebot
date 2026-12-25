import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { botChatEnvironment } from "~/nuko/botUi/state";

import type { DeskBotCards } from "@t3tools/client-runtime/nuko/desk";

/**
 * Each Bot's chat state, from the same subscription its chat renders.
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
        return [scopedThreadKey(ref), { chat: AsyncResult.getOrElse(chat, () => null) }] as const;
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
