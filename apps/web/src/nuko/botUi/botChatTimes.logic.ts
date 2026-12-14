import { nukoOpensTimeGap } from "@t3tools/client-runtime/nuko/bot-chat-times";
import { nukoIsFoldedCardAnswerMessage } from "@t3tools/shared/nuko/chatCards";
import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";

export { nukoChatDayKey } from "@t3tools/client-runtime/nuko/bot-chat-times";

// Kept beside the rows instead of on them, so the shared timeline row type stays upstream's.
const opensGroup = new WeakSet<MessagesTimelineRow>();

/**
 * Marks the messages of a Bot's chat that open a group: the first one, and each that comes after
 * a pause of half an hour or more (`nukoOpensTimeGap`). The chat shows the time above each.
 */
export function nukoMarkTimeGaps(rows: MessagesTimelineRow[]): MessagesTimelineRow[] {
  let previousAt: string | null = null;
  for (const row of rows) {
    if (
      row.kind !== "message" ||
      nukoIsFoldedCardAnswerMessage(row.message) ||
      Number.isNaN(Date.parse(row.createdAt))
    )
      continue;
    if (nukoOpensTimeGap(row.createdAt, previousAt)) opensGroup.add(row);
    previousAt = row.createdAt;
  }
  return rows;
}

/** Whether the time shows above this row of a Bot's chat. */
export function nukoOpensTimeGroup(row: MessagesTimelineRow): boolean {
  return opensGroup.has(row);
}
