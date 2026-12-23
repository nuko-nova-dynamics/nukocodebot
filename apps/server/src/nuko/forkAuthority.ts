import type { HandoffHistoryItem } from "../orchestration-v2/ProjectionStore.ts";

type UnreadToolRow = Extract<HandoffHistoryItem, { readonly unread: true }>;

const isUnreadToolRow = (item: HandoffHistoryItem): item is UnreadToolRow => "unread" in item;

const nukoTypedByPerson = (item: HandoffHistoryItem): boolean =>
  isUnreadToolRow(item) ||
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
