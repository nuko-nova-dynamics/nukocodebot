/** A pause this long between two messages of a Bot's chat starts a new group under its own time. */
const NUKO_BOT_CHAT_GAP_MS = 30 * 60 * 1000;

/** Whether a message written at `at` opens a group, given when the message before it was written. */
export function nukoOpensTimeGap(at: string, previousAt: string | null): boolean {
  const time = Date.parse(at);
  if (Number.isNaN(time)) return false;
  if (previousAt === null) return true;
  const previous = Date.parse(previousAt);
  return Number.isNaN(previous) || time - previous >= NUKO_BOT_CHAT_GAP_MS;
}

/** "Today", "Yesterday", a weekday within the week, or the date, before the time of day. */
export function nukoChatDayKey(at: Date, now: Date): "today" | "yesterday" | "week" | "date" {
  // Local calendar days, counted as whole UTC days so a daylight-saving change cannot skew them.
  const day = (date: Date) =>
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / (24 * 60 * 60 * 1000);
  const days = day(now) - day(at);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return days < 7 ? "week" : "date";
}
