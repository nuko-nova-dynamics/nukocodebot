import { nukoIsBot, type NukoBotCandidate } from "@t3tools/contracts/nuko";
import * as DateTime from "effect/DateTime";

/**
 * The time "mark unread" rewinds a Bot's visit to. A Bot's unread dot follows its last message to
 * the user (`messagedAt`), not its last run: routines and watch updates run silent turns all day,
 * so rewinding to the last run would leave the visit after the message and the dot would not
 * return. Null for a thread that is not a Bot or has not written to the user yet.
 */
export function nukoBotMarkUnreadAfter(
  shell: NukoBotCandidate<{ readonly messagedAt?: string | undefined }> | null | undefined,
): DateTime.Utc | null {
  const messagedAt = nukoIsBot(shell, true) ? shell.botConfig.messagedAt : undefined;
  if (messagedAt === undefined) return null;
  const at = DateTime.make(messagedAt);
  return at._tag === "Some" ? at.value : null;
}
