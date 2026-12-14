/**
 * An item is reported when its Bot marks it with the item's id and the server finds something
 * that reached the owner from the Bot after the item ended: a send_to_user, or the reply of a turn the owner's
 * own message started. A delegated task's result that reached the Bot in such a turn reports its
 * item with no mark. Nothing is inferred from wording.
 */
export interface SentToOwner {
  readonly text: string;
  readonly atMs: number;
}

/** Whether anything in `toOwner` reached the owner after the item ended. */
export const reachedOwnerAfter = (endedAtMs: number, toOwner: ReadonlyArray<SentToOwner>) =>
  toOwner.some((sent) => sent.atMs >= endedAtMs);
