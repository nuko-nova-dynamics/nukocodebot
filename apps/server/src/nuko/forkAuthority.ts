import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type {
  HandoffHistoryItem,
  ProjectionStoreV2Shape,
} from "../orchestration-v2/ProjectionStore.ts";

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

export const nukoForkIsTypedByPerson = Effect.fn("Nuko.forkIsTypedByPerson")(
  function* (
    projectionStore: Pick<
      ProjectionStoreV2Shape,
      "getForkSourceRunIds" | "getBoundedHandoffItems" | "getThread"
    >,
    fork: OrchestrationV2AppThread,
  ) {
    if (fork.forkedFrom?.type !== "run") return false;
    const seen = new Set([fork.id]);
    let current = fork;
    while (current.forkedFrom?.type === "run") {
      const { threadId } = current.forkedFrom;
      if (seen.has(threadId)) return false;
      seen.add(threadId);
      const runIds = yield* projectionStore.getForkSourceRunIds(current.id);
      const items = yield* projectionStore.getBoundedHandoffItems(threadId, [...runIds, null]);
      if (!items.every(nukoTypedByPerson)) return false;
      current = yield* projectionStore.getThread(threadId);
    }
    return true;
  },
  Effect.orElseSucceed(() => false),
);
