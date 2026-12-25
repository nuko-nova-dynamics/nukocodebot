import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

type Message = OrchestrationV2ConversationMessage;
type Sent = Pick<Message, "nukoNeedsAnswer" | "senderThreadId" | "linkedSender">;

export const nukoToOwnWorker = { nukoNeedsAnswer: false } as const;

const isNoAnswerLineOf = (botThreadId: ThreadId, message: Sent) =>
  message.nukoNeedsAnswer === nukoToOwnWorker.nukoNeedsAnswer &&
  (message.linkedSender?.threadId ?? message.senderThreadId) === botThreadId;

export const nukoMayTellOwnWorker = <E>(
  botThreadId: ThreadId,
  message: Sent,
  newestInputOfWorker: Effect.Effect<Message | undefined, E>,
) =>
  isNoAnswerLineOf(botThreadId, message)
    ? Effect.map(
        newestInputOfWorker,
        (newest) => newest === undefined || !isNoAnswerLineOf(botThreadId, newest),
      )
    : Effect.succeed(false);
