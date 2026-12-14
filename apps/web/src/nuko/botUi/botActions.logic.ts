import { nukoBotActionOf, type NukoBotAction } from "@t3tools/shared/nuko/chatEvent";

import type { TimelineEntry } from "../../session-logic";

export { nukoBotActionOf, type NukoBotAction };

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

export {
  type NukoWorkerLineState,
  nukoWorkerLineState,
} from "@t3tools/client-runtime/nuko/bot-transcript";
