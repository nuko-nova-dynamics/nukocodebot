import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";

/** A pause this long between two messages starts a new group under its own time. */
const NUKO_BOT_CHAT_GAP_MS = 30 * 60 * 1000;

// Kept beside the rows instead of on them, so the shared timeline row type stays upstream's.
const opensGroup = new WeakSet<MessagesTimelineRow>();

/**
 * Marks the messages of a Bot's chat that open a group: the first one, and each that comes after
 * a pause of `NUKO_BOT_CHAT_GAP_MS` or more. The chat shows the time above each of them.
 */
export function nukoMarkTimeGaps(rows: MessagesTimelineRow[]): MessagesTimelineRow[] {
  let previousAt: number | null = null;
  for (const row of rows) {
    if (row.kind !== "message") continue;
    const at = Date.parse(row.createdAt);
    if (Number.isNaN(at)) continue;
    if (previousAt === null || at - previousAt >= NUKO_BOT_CHAT_GAP_MS) opensGroup.add(row);
    previousAt = at;
  }
  return rows;
}

/** Whether the time shows above this row of a Bot's chat. */
export function nukoOpensTimeGroup(row: MessagesTimelineRow): boolean {
  return opensGroup.has(row);
}

/** "Today", "Yesterday", a weekday within the week, or the date, before the time of day. */
export function nukoChatDayKey(at: Date, now: Date): "today" | "yesterday" | "week" | "date" {
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.round((day(now).getTime() - day(at).getTime()) / (24 * 60 * 60 * 1000));
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return days < 7 ? "week" : "date";
}
