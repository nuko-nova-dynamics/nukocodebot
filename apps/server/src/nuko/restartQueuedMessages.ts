import { CommandId, MessageId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot, type NukoBotCandidate } from "@t3tools/contracts/nuko";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import { isBufferedProviderNotification } from "../orchestration-v2/NotificationMailbox.ts";

export const nukoContinueAfterRestart = (
  settings: ServerSettings | null | undefined,
  projectId: ProjectId | null | undefined,
): boolean =>
  settings != null &&
  resolveProjectSettings(settings, projectId ?? null).settings.continueThreadsAfterServerUpdate;

/**
 * On a Bot thread with restart continuation enabled, an unstarted user message interrupted before
 * the provider accepted it should be resent automatically after startup rather than sitting stuck
 * in the held queue waiting for a manual Resume click.
 */
export const nukoShouldAutoResendUnstartedBotRun = (
  thread: NukoBotCandidate | null | undefined,
  continueAfterRestart: boolean,
): boolean => continueAfterRestart && nukoIsBot(thread);

const recoveryOffersItAnotherWay = (message: OrchestrationV2ConversationMessage): boolean =>
  message.delegatedCompletion !== undefined ||
  message.id.startsWith("limit-resume:") ||
  message.idleCompaction !== undefined ||
  message.id.startsWith("pre-compact-flush:");

export const nukoResendsUnstartedBotRun = (
  message: OrchestrationV2ConversationMessage | undefined,
): boolean =>
  message !== undefined &&
  !isBufferedProviderNotification(message) &&
  !recoveryOffersItAnotherWay(message);

export const nukoSaysWhatFinished = (
  message: OrchestrationV2ConversationMessage,
): OrchestrationV2ConversationMessage | undefined => {
  const { notification } = message;
  if (
    !isBufferedProviderNotification(message) ||
    notification === undefined ||
    notification.outcome === "updated"
  )
    return undefined;
  const known = new Set(
    [notification.summary, notification.detail, message.text].filter((part) => part?.trim()),
  );
  return {
    ...message,
    creationSource: "server",
    text: `Your background work ended, but the server restarted before you read the result. What is known:\n${[...known].join("\n")}\nRead its output, if it left any, before you report on it.`,
  };
};

/**
 * On a Bot thread with restart continuation enabled, queued messages that were not already held
 * before a server restart (and were not stopped by the user) stay unheld so they run automatically
 * after the restart continuation or startup recovery.
 */
export const nukoShouldHoldQueuedBotRunOnRestart = (
  thread: NukoBotCandidate | null | undefined,
  continueAfterRestart: boolean,
  alreadyHeld: boolean,
  stoppedByUser: boolean,
): boolean => alreadyHeld || stoppedByUser || !(continueAfterRestart && nukoIsBot(thread));

/**
 * An unread steer requeued after a server restart cancelled its Bot run runs automatically when
 * restart continuation is enabled; otherwise it preserves the restart hold. User Stop already drops
 * unread steers before requeuing.
 */
export const nukoShouldHoldRequeuedSteerOnRestart = (
  thread: NukoBotCandidate | null | undefined,
  sourceStatus: string | undefined,
  continueAfterRestart: boolean,
): boolean => sourceStatus === "cancelled" && !(continueAfterRestart && nukoIsBot(thread));

export const nukoWaitsAfterRestart = (run: OrchestrationV2Run) =>
  run.status === "queued" && run.queueHeld === true && run.nukoHeldByRestart === true;

export const nukoWaitsNotice = (count: number) => ({
  nukoBotTool: true as const,
  title: count === 1 ? "A message is waiting" : `${count} messages are waiting`,
  message:
    "The server restarted before the agent confirmed reading. Your next message here or resuming the queue sends on what waits. Messages from other agents also run once a turn here completes.",
});

export const nukoTellSenderItWaits = (
  waiting: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage,
  title: string,
) => {
  const id = `nuko-waits-after-restart:${waiting.id}`;
  const summary = `Your message to "${title}" is waiting`;
  return {
    type: "message.dispatch" as const,
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    text: `${summary}: the server restarted before the agent there confirmed reading it. It runs once the next turn in that thread completes, so you need not send it again. If it cannot wait, read the thread first, because the agent may have seen it already, then cancel it with t3_queue (action cancel, threadId ${waiting.threadId}, queuedRunId ${waiting.id}) and send it again. It began: "${message.text.slice(0, 200)}"`,
    attachments: [],
    dispatchMode: { type: "queue_after_active" as const },
    createdBy: "agent" as const,
    creationSource: "server" as const,
    notification: {
      source: { kind: "system" as const },
      outcome: "updated" as const,
      summary,
      threads: [{ threadId: waiting.threadId }],
    },
  };
};
