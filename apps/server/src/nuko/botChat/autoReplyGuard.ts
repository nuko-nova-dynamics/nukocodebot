import {
  CommandId,
  type EnvironmentId,
  MessageId,
  nukoIsBot,
  type OrchestrationV2AppThread,
  type ThreadId,
} from "@t3tools/contracts";

const SKIPPED = "Skipped automatic Bot reply:";

export const nukoAutoReplySkipped = (message: string) => message.startsWith(SKIPPED);

export const nukoAutoReplyRefusal = (
  thread: Pick<
    OrchestrationV2AppThread,
    | "id"
    | "archivedAt"
    | "settledOverride"
    | "settledAt"
    | "nukoSettledBySweep"
    | "botConfig"
    | "lineage"
    | "groupedUnderThreadId"
    | "linkOrigin"
  >,
  answer: { readonly senderBotId: ThreadId | undefined; readonly whole: boolean },
) => {
  const refusal = (why: string) => `${SKIPPED} thread ${thread.id} is ${why}.`;
  if (thread.archivedAt != null) return refusal("archived");
  if (thread.settledOverride === "settled" || thread.settledAt != null)
    return answer.whole && thread.nukoSettledBySweep === true ? undefined : refusal("settled");
  const ownWorker =
    answer.senderBotId !== undefined &&
    !nukoIsBot(thread) &&
    (thread.groupedUnderThreadId === answer.senderBotId ||
      thread.linkOrigin?.nukoBotThreadId === answer.senderBotId);
  return ownWorker && !answer.whole ? refusal("owned by this Bot") : undefined;
};

export const nukoRefusedAnswerNotice = (answer: {
  readonly requestId: string;
  readonly botThreadId: ThreadId;
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly here: EnvironmentId | undefined;
  readonly refusal: string;
}) => {
  const id = `refused:${answer.requestId}`;
  const why = answer.refusal.includes("archived") ? "archived" : "settled";
  const fromOlderVersion = answer.refusal.includes("settled or owned by this Bot");
  const where =
    answer.environmentId === answer.here ? "" : `, environmentId ${answer.environmentId}`;
  const summary = fromOlderVersion
    ? "Your answer was not delivered: the thread is settled, or its machine runs an older Nuko"
    : `Your answer was not delivered: the thread is ${why}`;
  return {
    threadId: answer.botThreadId,
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    text: `${summary}. It asked you something and has not seen your answer. If it still needs it, send it with t3_thread_send (threadId ${answer.threadId}${where})${why === "archived" ? " after you unarchive it" : ", which also reopens a settled thread"}. Otherwise do nothing.`,
    attachments: [],
    createdBy: "agent" as const,
    creationSource: "server" as const,
    notification: {
      source: { kind: "system" as const },
      outcome: "failed" as const,
      summary,
    },
    mode: "queue" as const,
  };
};
