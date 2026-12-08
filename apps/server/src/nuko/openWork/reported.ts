/**
 * An item is reported when its Bot marks it with the item's id and the server finds something
 * that reached Julio from the Bot after the item ended: a send_to_user, or the reply of a turn his
 * own message started. A delegated task's result that reached the Bot in such a turn reports its
 * item with no mark. Nothing is inferred from wording.
 */
export interface SentToJulio {
  readonly text: string;
  readonly atMs: number;
}

/** Whether anything in `toJulio` reached Julio after the item ended. */
export const reachedJulioAfter = (endedAtMs: number, toJulio: ReadonlyArray<SentToJulio>) =>
  toJulio.some((sent) => sent.atMs >= endedAtMs);
