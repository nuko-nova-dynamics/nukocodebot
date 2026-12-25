import { nukoIsBot, type NukoBotCandidate } from "@t3tools/contracts/nuko";
import {
  nukoCardCameWithMessage,
  nukoBotMessageKind,
  nukoBotMessageListOnly,
  nukoBotMessageUrgent,
  type NukoNotifyBotConfig,
  type NukoNotifyKind,
  nukoNotifyDecision,
} from "@t3tools/contracts/nuko/notifications";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

export interface NotifyThread extends NukoBotCandidate<
  NukoNotifyBotConfig & { readonly standbyOf?: unknown }
> {
  readonly id: string;
  readonly groupedUnderThreadId?: string | null | undefined;
  readonly archivedAt?: unknown;
}

const isStandIn = (thread: NotifyThread) =>
  nukoIsBot(thread, true) && thread.botConfig.standbyOf !== undefined;

/** Which setting governs a Bot's or its worker's notification; null when none does. */
function notifyKind(
  bot: NotifyThread,
  notification: "input" | "completion",
  status: string,
): NukoNotifyKind | null {
  if (notification === "completion") return nukoBotMessageKind(bot.botConfig);
  if (status === "approval") return "approval";
  if (status === "input") return "question";
  return null;
}

/**
 * Whether a thread's notification reaches the owner after its Bot's notification settings.
 * - A standby's stand-in for a Bot is hidden like in the lists, so it raises nothing.
 * - A thread with no live Bot (none, archived, or a stand-in) notifies as before.
 * - A worker's approval or finished run never notifies here: its needs-you row or Bot does.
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
  if (bot.id !== thread.id && (notification === "completion" || status === "approval"))
    return false;
  const kind = notifyKind(bot, notification, status);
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
 * A Bot's notification names the Bot: its message shows the start of what it said, and its own
 * approval or question says which it waits on. Null leaves any other notification as it was.
 * `body` is null when the server kept no preview of a message (empty, or it opened with a secret).
 */
export function nukoBotMessageWords(
  thread: NukoBotCandidate<{ readonly messagePreview?: string | undefined }> & {
    readonly title: string;
  },
  notification: "input" | "completion",
  status?: string,
):
  | { readonly kind: "message"; readonly title: string; readonly body: string | null }
  | { readonly kind: "approval" | "question"; readonly bot: string }
  | null {
  if (!nukoIsBot(thread)) return null;
  if (notification === "completion")
    return { kind: "message", title: thread.title, body: thread.botConfig.messagePreview ?? null };
  if (status === "approval") return { kind: "approval", bot: thread.title };
  if (status === "input") return { kind: "question", bot: thread.title };
  return null;
}

export const nukoAnsweredPastCard = (
  thread: Pick<
    OrchestrationV2ThreadShell,
    "botConfig" | "latestRunStartedAt" | "pendingRuntimeRequest"
  >,
): boolean =>
  thread.botConfig?.messagedAt !== undefined &&
  thread.pendingRuntimeRequest !== null &&
  !nukoCardCameWithMessage(
    thread.pendingRuntimeRequest,
    thread.latestRunStartedAt,
    thread.botConfig.messagedAt,
  );

export function nukoCountedCompletionAt(input: {
  readonly settled: boolean;
  readonly firstSight: boolean;
  readonly completedAt: number | null;
  readonly latestRun: {
    readonly startedAt: string | null;
    readonly requestedAt: string | null;
  } | null;
}): number | null {
  const { completedAt, latestRun } = input;
  if (input.settled) return completedAt;
  const runStartedAt = Date.parse(latestRun?.startedAt ?? latestRun?.requestedAt ?? "");
  return input.firstSight && completedAt !== null && completedAt < runStartedAt
    ? completedAt
    : null;
}
