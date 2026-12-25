import { nukoBotMentionSends } from "@t3tools/client-runtime/nuko/bot-mentions";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";

import { makeQueuedMessageMetadata } from "../lib/commandMetadata";
import { readThreadShell } from "./entities";
import { enqueueThreadOutboxMessage } from "./thread-outbox";
import type { QueuedThreadMessage } from "./thread-outbox-model";

/**
 * nuko: queues the person's words for each Bot a sent message mentions, as their own message, so
 * the outbox retries each copy like the original. Resolves to the Bots whose copy was not saved.
 */
export async function enqueueBotMentionCopies(
  sent: QueuedThreadMessage,
  threadTitle: string,
): Promise<ReadonlyArray<string>> {
  const isBot = nukoIsBot(readThreadShell(scopeThreadRef(sent.environmentId, sent.threadId)));
  const failed: Array<string> = [];
  for (const mention of nukoBotMentionSends({
    records: sent.context?.records,
    shellOf: (environmentId, threadId) => readThreadShell(scopeThreadRef(environmentId, threadId)),
    from: { environmentId: sent.environmentId, threadId: sent.threadId, title: threadTitle, isBot },
    messageId: sent.messageId,
    text: sent.text,
  })) {
    const bot = readThreadShell(scopeThreadRef(mention.environmentId, mention.threadId));
    if (bot === null) continue;
    await enqueueThreadOutboxMessage({
      environmentId: mention.environmentId,
      threadId: mention.threadId,
      messageId: mention.messageId,
      commandId: CommandId.make(makeQueuedMessageMetadata().commandId),
      text: mention.text,
      attachments: [],
      ...(mention.context === undefined ? {} : { context: mention.context }),
      modelSelection: bot.modelSelection,
      runtimeMode: mention.runtimeMode,
      interactionMode: mention.interactionMode,
      dispatchMode: "queue",
      createdAt: sent.createdAt,
    }).catch(() => failed.push(bot.title));
  }
  return failed;
}
