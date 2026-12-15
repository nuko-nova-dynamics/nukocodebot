import { type NukoBotStep, nukoBotStepOf } from "@t3tools/client-runtime/nuko/bot-transcript";
import { mSource } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import type { TimelineEntry } from "../../session-logic";
import { nukoBotActionEventRow } from "./botActions.logic";

export { type NukoBotStep, nukoSameBotSteps } from "@t3tools/client-runtime/nuko/bot-transcript";

/**
 * The steps of the Bot's running turn: its tool calls and failures in order. Thoughts and wakes
 * stay out, and so do the actions the chat already shows as their own lines unless `withActions`.
 */
export function nukoBotRunSteps(
  entries: ReadonlyArray<TimelineEntry>,
  runId: string,
  withActions = false,
  resolve: MessageResolver = mSource,
): ReadonlyArray<NukoBotStep> {
  const steps: NukoBotStep[] = [];
  for (const entry of entries) {
    if (entry.kind !== "work" || entry.entry.runId !== runId) continue;
    if (!withActions && nukoBotActionEventRow(entry) !== null) continue;
    const step = nukoBotStepOf(entry.id, entry.entry, resolve);
    if (step !== null) steps.push(step);
  }
  return steps;
}
