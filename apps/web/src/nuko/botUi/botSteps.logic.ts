import { type NukoBotStep, nukoBotStepOf } from "@t3tools/client-runtime/nuko/bot-transcript";

import type { TimelineEntry } from "../../session-logic";
import { nukoBotActionEventRow } from "./botActions.logic";

export { type NukoBotStep, nukoSameBotSteps } from "@t3tools/client-runtime/nuko/bot-transcript";

/**
 * The steps of the Bot's running turn: its tool calls and failures in order. Thoughts, wakes and
 * the actions the chat already shows as their own lines stay out.
 */
export function nukoBotRunSteps(
  entries: ReadonlyArray<TimelineEntry>,
  runId: string,
): ReadonlyArray<NukoBotStep> {
  const steps: NukoBotStep[] = [];
  for (const entry of entries) {
    if (entry.kind !== "work" || entry.entry.runId !== runId) continue;
    if (nukoBotActionEventRow(entry) !== null) continue;
    const step = nukoBotStepOf(entry.id, entry.entry);
    if (step !== null) steps.push(step);
  }
  return steps;
}
