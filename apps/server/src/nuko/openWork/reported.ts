/**
 * An item is reported only when its Bot marks it with the item's id, and the server checks that
 * something reached Julio in that same turn after the item ended: a send_to_user, or the reply of
 * a turn his own message started. Nothing is inferred from wording.
 */
export interface SentToJulio {
  readonly text: string;
  readonly atMs: number;
}

/** Whether anything in `toJulio` reached Julio after the item ended. */
export const reachedJulioAfter = (endedAtMs: number, toJulio: ReadonlyArray<SentToJulio>) =>
  toJulio.some((sent) => sent.atMs >= endedAtMs);
