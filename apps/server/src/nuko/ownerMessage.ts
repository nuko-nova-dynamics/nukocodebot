import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { renderOwnerText } from "./owner.ts";

/**
 * The owner typed it: not a wake, a scheduled task, a message from another thread or machine, or one
 * the server wrote in his name, such as a new Bot's first message (`creationSource: "server"`).
 */
export const nukoIsOwnerMessage = (
  message: Pick<
    OrchestrationV2ConversationMessage,
    | "createdBy"
    | "creationSource"
    | "scheduledTaskId"
    | "senderThreadId"
    | "linkedSender"
    | "nukoBotGroup"
    | "context"
  >,
): boolean =>
  message.createdBy === "user" &&
  message.creationSource !== "server" &&
  message.scheduledTaskId === undefined &&
  message.context?.guest === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  message.nukoBotGroup === undefined;

/**
 * Refuses an agent's edit of a queued message the owner wrote. An edit replaces the text and keeps
 * who sent it, so a Bot would read the agent's words as his, approvals included. An agent can
 * still cancel or reorder the message, which changes no words. Fails when the message cannot be
 * read, so an unknown sender is never edited.
 */
export const nukoKeepOwnerWords = Effect.fn("Nuko.keepOwnerWords")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementServiceShape,
    "getThreadRecords" | "getMessagesById"
  >,
  threadId: ThreadId,
  queuedRunId: RunId,
) {
  const unreadable = () =>
    new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "The queued message could not be read.",
    });
  const { runs } = yield* threads
    .getThreadRecords(threadId, ["runs"], { runIds: [queuedRunId] })
    .pipe(Effect.mapError(unreadable));
  const messageId = runs.find((run) => run.id === queuedRunId)?.userMessageId;
  if (messageId === undefined) return;
  const message = (yield* threads
    .getMessagesById(threadId, [messageId])
    .pipe(Effect.mapError(unreadable))).get(messageId);
  if (message !== undefined && nukoIsOwnerMessage(message)) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: renderOwnerText(
        "{{Owner}} wrote this queued message, so its words stay {{theirs}}. Cancel it, or leave it and send your own message.",
      ),
    });
  }
});
