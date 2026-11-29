import type { NukoBotChatEvent, OrchestrationV2TurnItem, ThreadId } from "@t3tools/contracts";
import { nukoChatEventFromToolItem } from "@t3tools/shared/nuko/chatEvent";

import type { TimelineEntry } from "../../session-logic";

/** Something a Bot did that its chat shows as one line: a tool's chat event, or a worker it started. */
export type NukoBotAction =
  | NukoBotChatEvent
  | { readonly kind: "worker"; readonly threadId: ThreadId; readonly title: string | null };

/**
 * The line a turn item of a Bot's own thread draws, or null. The server marks which tool results
 * are chat lines; a worker the Bot started is its own turn item.
 */
export function nukoBotActionOf(item: OrchestrationV2TurnItem): NukoBotAction | null {
  if (item.type === "thread_created") {
    return { kind: "worker", threadId: item.targetThreadId, title: item.title ?? null };
  }
  if (item.type !== "dynamic_tool" || item.status !== "completed") return null;
  return nukoChatEventFromToolItem(item) ?? null;
}

/**
 * A Bot chat's work entry that is an action line, as the event row the timeline already draws;
 * the event row hands it to Nuko's renderer. Null for every other work entry.
 */
export function nukoBotActionEventRow(entry: Extract<TimelineEntry, { kind: "work" }>) {
  const projectedItem = entry.entry.projectedItem;
  if (projectedItem === undefined || nukoBotActionOf(projectedItem.item) === null) return null;
  return {
    kind: "event" as const,
    id: entry.id,
    createdAt: entry.createdAt,
    projectedItem,
  };
}
