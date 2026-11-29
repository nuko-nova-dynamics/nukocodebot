import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";

/**
 * Julio typed it: not a wake, a scheduled task, a message from another thread or machine, or one
 * the server wrote in his name, such as a new Bot's first message (`creationSource: "server"`).
 */
export const nukoIsJulioMessage = (
  message: Pick<
    OrchestrationV2ConversationMessage,
    | "createdBy"
    | "creationSource"
    | "scheduledTaskId"
    | "senderThreadId"
    | "linkedSender"
    | "context"
  >,
): boolean =>
  message.createdBy === "user" &&
  message.creationSource !== "server" &&
  message.scheduledTaskId === undefined &&
  message.context?.guest === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined;
