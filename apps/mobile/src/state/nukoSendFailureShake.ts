import { nukoReportSendFailed } from "@t3tools/shared/nuko/sendFailures";

/** Messages whose failed send already shook the Bot's avatar, while they stay in the queue. */
const shaken = new Set<string>();

/**
 * A queued message's send failed: the server rejected it or never answered it in time (both
 * hand it back), or its connection dropped on the way and the outbox will retry it. A Bot's avatar shakes on the
 * first failure of each message, not on every retry or reconnect.
 */
export function nukoQueuedSendFailed(input: {
  readonly messageId: string;
  readonly threadId: string;
}): void {
  if (shaken.has(input.messageId)) return;
  shaken.add(input.messageId);
  nukoReportSendFailed(input.threadId);
}

/** True when this message's failed send already shook the avatar. */
export function nukoSendAlreadyShook(messageId: string): boolean {
  return shaken.has(messageId);
}

/** Forgets messages that left the queue (sent, handed back or deleted): a new failure shakes again. */
export function nukoPruneSendShakes(queuedMessageIds: ReadonlySet<string>): void {
  for (const messageId of shaken) if (!queuedMessageIds.has(messageId)) shaken.delete(messageId);
}
