import {
  nukoBotMessageKind,
  type NukoNotifyBotConfig,
  type NukoNotifyKind,
  nukoNotifyDecision,
} from "@t3tools/contracts";

export interface NotifyThread {
  readonly id: string;
  readonly botConfig?: (NukoNotifyBotConfig & { readonly standbyOf?: unknown }) | null | undefined;
  readonly groupedUnderThreadId?: string | null | undefined;
  readonly archivedAt?: unknown;
}

const isStandIn = (thread: NotifyThread) => thread.botConfig?.standbyOf !== undefined;

/** Which setting governs a thread's notification; null when none does. */
function notifyKind(
  thread: NotifyThread,
  bot: NotifyThread,
  notification: "input" | "completion",
  status: string,
): NukoNotifyKind | null {
  if (notification === "completion")
    return thread.id === bot.id ? nukoBotMessageKind(bot.botConfig) : null;
  if (status === "approval") return "approval";
  if (status === "input") return "question";
  return null;
}

/**
 * Whether a thread's notification reaches Julio after its Bot's notification settings.
 * - A standby's stand-in for a Bot is hidden like in the lists, so it raises nothing.
 * - A thread with no live Bot (none, archived, or a stand-in) notifies as before.
 * - A worker's approval never notifies here: its needs-you row does, once it is Julio's.
 */
export function nukoPresentsWith(
  thread: NotifyThread,
  findThread: (threadId: string) => NotifyThread | undefined,
  notification: "input" | "completion",
  status: string,
  now: number,
): boolean {
  if (isStandIn(thread)) return false;
  const bot =
    thread.botConfig != null
      ? thread
      : thread.groupedUnderThreadId == null
        ? undefined
        : findThread(thread.groupedUnderThreadId);
  if (bot?.botConfig == null || bot.archivedAt != null || isStandIn(bot)) return true;
  if (bot.id !== thread.id && notification === "input" && status === "approval") return false;
  const kind = notifyKind(thread, bot, notification, status);
  if (kind === null) return true;
  return nukoNotifyDecision({ settings: bot.botConfig.notifications, kind, now }) === "notify";
}
