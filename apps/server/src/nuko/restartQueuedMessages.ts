import {
  CommandId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  nukoIsBot,
  type NukoBotCandidate,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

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

/**
 * With restart continuation enabled, queued messages that were not already held
 * before a server restart (and were not stopped by the user) stay unheld so they run automatically
 * after the restart continuation or startup recovery.
 */
export const nukoShouldHoldQueuedBotRunOnRestart = (
  continueAfterRestart: boolean,
  alreadyHeld: boolean,
  stoppedByUser: boolean,
): boolean => alreadyHeld || stoppedByUser || !continueAfterRestart;

/**
 * An unread steer requeued after a server restart cancelled its run runs automatically when
 * restart continuation is enabled; otherwise it preserves the restart hold. User Stop already drops
 * unread steers before requeuing.
 */
export const nukoShouldHoldRequeuedSteerOnRestart = (
  sourceStatus: string | undefined,
  continueAfterRestart: boolean,
): boolean => sourceStatus === "cancelled" && !continueAfterRestart;

export const nukoJoinsRun = (running: OrchestrationV2Run, queued: OrchestrationV2Run) =>
  queued.queueHeld !== true &&
  (queued.nukoJoinsNextTurn === true ||
    (running.restartContinuationOfRunId !== undefined && queued.explicitQueue !== true));

export const nukoWaitsAfterRestartNotice = {
  title: "A message is waiting",
  message:
    "The server restarted before the agent confirmed reading it, and this thread does not continue by itself after a restart. Your next message here sends it along, or resume the queue.",
};

export const nukoTellSenderItWaits = (
  waiting: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage,
  title: string,
) => {
  if (message.senderThreadId === undefined || message.senderThreadId === waiting.threadId) return;
  const id = `nuko-waits-after-restart:${message.id}`;
  const summary = `Your message to "${title}" is waiting`;
  return {
    type: "message.dispatch" as const,
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    threadId: message.senderThreadId,
    text: `${summary}: the server restarted before the agent there confirmed reading it, and that thread does not continue by itself after a restart. It goes in with that thread's next turn. If it cannot wait, cancel it with t3_queue (action cancel, threadId ${waiting.threadId}, queuedRunId ${waiting.id}) and send it again.`,
    attachments: [],
    dispatchMode: { type: "queue_after_active" as const },
    createdBy: "agent" as const,
    creationSource: "server" as const,
    notification: {
      source: { kind: "system" as const },
      outcome: "updated" as const,
      summary,
    },
  };
};
