import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";

export const isServerNoticeMessage = (
  message: Pick<
    OrchestrationV2ConversationMessage,
    | "id"
    | "createdBy"
    | "creationSource"
    | "scheduledTaskId"
    | "senderThreadId"
    | "notification"
    | "delegatedCompletion"
    | "linkedSender"
    | "nukoBotGroup"
    | "context"
  >,
): boolean =>
  message.creationSource === "server" &&
  (message.createdBy === "agent" || message.createdBy === "system") &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  message.nukoBotGroup === undefined &&
  message.context?.guest === undefined &&
  !message.id.startsWith("nuko-bot-reply:") &&
  (message.delegatedCompletion !== undefined || message.notification !== undefined);
