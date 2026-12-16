import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

const nukoTypedByPerson = (item: OrchestrationV2TurnItem): boolean =>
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
  readonly history: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean => input.execution === "native_fork" && !input.history.every(nukoTypedByPerson);
