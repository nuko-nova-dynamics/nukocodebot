import { nukoIsBot, type OrchestrationV2AppThread, type ThreadId } from "@t3tools/contracts";

export const nukoRefusesAutoReply = (
  thread: OrchestrationV2AppThread,
  answer: { readonly senderBotId: ThreadId | undefined; readonly whole: boolean },
) => {
  if (thread.archivedAt != null) return true;
  const settled = thread.settledOverride === "settled" || thread.settledAt != null;
  if (settled) return !(answer.whole && thread.nukoSettledBySweep === true);
  return (
    !answer.whole &&
    answer.senderBotId !== undefined &&
    !nukoIsBot(thread) &&
    (thread.groupedUnderThreadId === answer.senderBotId ||
      thread.linkOrigin?.nukoBotThreadId === answer.senderBotId)
  );
};
