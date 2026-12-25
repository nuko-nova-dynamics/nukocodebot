import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type NukoBotIdentity, nukoSenderBot } from "@t3tools/contracts/bots";
import * as Atom from "effect/reactivity/Atom";

import { scopedThreadKey } from "../../lib/scopedEntities";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import { environmentThreadShells } from "../../state/threads";
import { type BotSenderRef, botSenderRefs } from "./botSenders.logic";

export type BotIdentity = NukoBotIdentity;

const NO_BOT_SENDERS: ReadonlyMap<string, BotIdentity> = new Map();

// Keyed by the senders' thread refs, so a feed subscribes only to the shells of who wrote to it.
const botSendersAtom = Atom.family((key: string) => {
  const refs = JSON.parse(key) as ReadonlyArray<BotSenderRef>;
  let previous = NO_BOT_SENDERS;
  return Atom.make((get) => {
    const next = new Map<string, BotIdentity>();
    for (const [environmentId, threadId, linked] of refs) {
      const shell = get(environmentThreadShells.quietThreadShellAtom({ environmentId, threadId }));
      const bot = nukoSenderBot(shell, linked);
      if (bot !== null) next.set(scopedThreadKey(environmentId, threadId), bot);
    }
    const unchanged =
      next.size === previous.size &&
      [...next].every(([senderKey, bot]) => {
        const old = previous.get(senderKey);
        return (
          old?.name === bot.name &&
          old.avatar?.shape === bot.avatar?.shape &&
          old.avatar?.color === bot.avatar?.color
        );
      });
    if (!unchanged) previous = next.size === 0 ? NO_BOT_SENDERS : next;
    return previous;
  });
});

/**
 * The Bots among the agents whose messages are in the feed, by scoped thread key. Another Bot's
 * message shows in full under its name and avatar instead of the folded agent line.
 */
export function useBotSenders(
  environmentId: EnvironmentId,
  feed: ReadonlyArray<ThreadFeedEntry>,
): ReadonlyMap<string, BotIdentity> {
  return useAtomValue(botSendersAtom(JSON.stringify(botSenderRefs(environmentId, feed))));
}
