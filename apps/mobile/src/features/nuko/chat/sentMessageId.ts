import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";

import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";

/**
 * The tool item id of a `send_to_user` row (`sent-message:<visibility>:<thread>:<item>`), which
 * the server pages to and the web finds the bubble by. Thread and item ids may both hold colons,
 * so only a row of the chat's own thread is read back; for any other the result is null.
 */
export function nukoSentMessageItemId(entryId: string, threadId: ThreadId): MessageId | null {
  const prefix = `sent-message:local:${threadId}:`;
  return entryId.startsWith(prefix) && entryId.length > prefix.length
    ? MessageId.make(entryId.slice(prefix.length))
    : null;
}

/** Whether the feed holds the `send_to_user` row a quote of `messageId` points at. */
export function nukoFeedHoldsSentMessage(
  feed: ReadonlyArray<ThreadFeedEntry>,
  threadId: ThreadId,
  messageId: string,
): boolean {
  return feed.some(
    (entry) =>
      entry.type === "sent-message" && nukoSentMessageItemId(entry.id, threadId) === messageId,
  );
}

/** The `send_to_user` messages of Bots' chats, by their message object, which feed rows share. */
const sentMessages = new WeakSet<object>();

export function nukoMarkSentMessage(message: object): void {
  sentMessages.add(message);
}

export const nukoIsSentMessage = (message: object | undefined): boolean =>
  message !== undefined && sentMessages.has(message);
