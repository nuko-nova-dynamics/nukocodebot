import {
  CommandId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const nukoWaitsInPausedQueue = (run: OrchestrationV2Run) =>
  run.status === "queued" &&
  run.queueHeld === true &&
  run.nukoHeldByRestart !== true &&
  run.nukoWorkspaceHeld !== true;

const whyPaused = (latest: OrchestrationV2Run | null) =>
  latest?.status === "failed"
    ? "The last turn there failed, so the queue is on hold."
    : "The queue there is on hold, for example because someone pressed Stop.";

export const nukoPausedQueueNotices = (
  thread: OrchestrationV2AppThread,
  held: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>,
  latest: OrchestrationV2Run | null,
  since: DateTime.Utc,
) => {
  const bySender = new Map<ThreadId, Array<readonly [OrchestrationV2Run, string]>>();
  for (const run of held.filter(nukoWaitsInPausedQueue)) {
    const message = messages.get(run.userMessageId);
    const sender = message?.senderThreadId;
    if (message === undefined || sender === undefined || sender === thread.id) continue;
    bySender.set(sender, [...(bySender.get(sender) ?? []), [run, message.text.slice(0, 200)]]);
  }
  return [...bySender].map(([threadId, waiting]) => {
    const id = `nuko-paused-queue:${threadId}:${thread.id}:${DateTime.toEpochMillis(since)}`;
    const summary =
      waiting.length === 1
        ? `Your message to "${thread.title}" is waiting`
        : `${waiting.length} of your messages to "${thread.title}" are waiting`;
    return {
      type: "message.dispatch" as const,
      commandId: CommandId.make(id),
      messageId: MessageId.make(id),
      threadId,
      text: [
        `${summary}. ${whyPaused(latest)} What waits runs once a later turn in that thread completes, or once someone continues the queue, so do not send it again. To see what happened, read the thread with t3_thread_read (threadId ${thread.id}). To take a message back, use t3_queue (action cancel, threadId ${thread.id}, queuedRunId as below).`,
        ...waiting.map(([run, text]) => `- queuedRunId ${run.id}: "${text}"`),
      ].join("\n"),
      attachments: [],
      dispatchMode: { type: "queue_after_active" as const },
      createdBy: "agent" as const,
      creationSource: "server" as const,
      notification: {
        source: { kind: "system" as const },
        outcome: "updated" as const,
        summary,
        threads: [{ threadId: thread.id }],
      },
    };
  });
};
