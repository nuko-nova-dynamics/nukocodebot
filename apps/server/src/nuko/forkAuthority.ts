import type { HandoffHistoryItem } from "../orchestration-v2/ProjectionStore.ts";

// Only tool rows are ever left unread, so an unread row is never a message.
const nukoTypedByPerson = (item: HandoffHistoryItem): boolean =>
  "unread" in item ||
  item.type !== "user_message" ||
  item.idleCompaction !== undefined ||
  (item.createdBy === "user" &&
    (item.creationSource === "web" || item.creationSource === "mobile") &&
    item.scheduledTaskId === undefined &&
    item.senderThreadId === undefined &&
    item.linkedSender === undefined &&
    item.nukoBotTurn === undefined &&
    item.nukoBotGroup === undefined);

export const nukoForcePortableFork = (input: {
  readonly execution: "native_fork" | "portable_context" | null;
  readonly history: ReadonlyArray<HandoffHistoryItem>;
}): boolean => input.execution === "native_fork" && !input.history.every(nukoTypedByPerson);
