import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type NukoBotIdentity, nukoLinkedBotIdentity } from "@t3tools/contracts/bots";

import { scopedThreadKey } from "../../lib/scopedEntities";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";

/** Who wrote a message, and the Bot its linked server said it is, for when no shell is here. */
export type BotSenderRef = readonly [EnvironmentId, ThreadId, NukoBotIdentity | null];

/** The agents whose messages are in the feed, once each by scoped thread key. */
export function botSenderRefs(
  environmentId: EnvironmentId,
  feed: ReadonlyArray<ThreadFeedEntry>,
): ReadonlyArray<BotSenderRef> {
  const refs = new Map<string, BotSenderRef>();
  for (const entry of feed) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const { linkedSender, senderThreadId } = entry.message;
    const ref: BotSenderRef | null = linkedSender
      ? [linkedSender.environmentId, linkedSender.threadId, nukoLinkedBotIdentity(linkedSender)]
      : senderThreadId
        ? [environmentId, senderThreadId, null]
        : null;
    if (ref === null) continue;
    const key = scopedThreadKey(ref[0], ref[1]);
    // A message from before linked senders said they were Bots does not undo another one's word.
    if (ref[2] !== null || refs.get(key)?.[2] == null) refs.set(key, ref);
  }
  return [...refs.values()];
}
