import { nukoIsBot, type NukoBotCandidate } from "@t3tools/contracts";
import {
  nukoBotMessageKind,
  nukoBotMessageListOnly,
  nukoBotMessageUrgent,
  type NukoNotifyBotConfig,
  type NukoNotifyKind,
  nukoNotifyDecision,
} from "@t3tools/contracts";

export interface NotifyThread extends NukoBotCandidate<
  NukoNotifyBotConfig & { readonly standbyOf?: unknown }
> {
  readonly id: string;
  readonly groupedUnderThreadId?: string | null | undefined;
  readonly archivedAt?: unknown;
}

const isStandIn = (thread: NotifyThread) =>
  nukoIsBot(thread, true) && thread.botConfig.standbyOf !== undefined;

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
  const bot = nukoIsBot(thread)
    ? thread
    : thread.groupedUnderThreadId == null
      ? undefined
      : findThread(thread.groupedUnderThreadId);
  if (!nukoIsBot(bot) || bot.archivedAt != null) return true;
  if (bot.id !== thread.id && notification === "input" && status === "approval") return false;
  const kind = notifyKind(thread, bot, notification, status);
  if (kind === null) return true;
  return (
    nukoNotifyDecision({
      settings: bot.botConfig.notifications,
      kind,
      now,
      listOnly: notification === "completion" && nukoBotMessageListOnly(bot.botConfig),
      urgent: notification === "completion" && nukoBotMessageUrgent(bot.botConfig),
    }) === "notify"
  );
}

/**
 * A Bot's message notification names the Bot and shows the start of what it said; null leaves any
 * other notification as it was. `body` is null when the server kept no preview (empty, or it
 * opened with a secret).
 */
export function nukoBotMessageWords(
  thread: NukoBotCandidate<{ readonly messagePreview?: string | undefined }> & {
    readonly title: string;
  },
  notification: "input" | "completion",
): { readonly title: string; readonly body: string | null } | null {
  if (notification !== "completion" || !nukoIsBot(thread)) return null;
  return { title: thread.title, body: thread.botConfig.messagePreview ?? null };
}
