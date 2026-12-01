import { type TimelineEntry, workEntryDisplayIndicatesToolFailure } from "../../session-logic";
import { nukoBotActionEventRow } from "./botActions.logic";

/** One thing a running Bot did, for the step list under its working line. */
export interface NukoBotStep {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly state: "running" | "done" | "failed";
}

// The list is for reassurance, so the latest steps are enough; a long turn keeps its tail.
const MAX_STEPS = 40;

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
    const work = entry.entry;
    // A provider failure projects as `info`; the chat shows the same entries as failures.
    const providerFailed =
      work.tone === "error" ||
      work.sourceActivityKind === "runtime.error" ||
      (work.itemType === "error" && work.toolLifecycleStatus === "failed");
    if (work.tone !== "tool" && !providerFailed) continue;
    // A command can complete with a nonzero exit, and a tool call with an error result.
    const failed =
      providerFailed ||
      work.toolLifecycleStatus === "failed" ||
      workEntryDisplayIndicatesToolFailure(work);
    if (nukoBotActionEventRow(entry) !== null) continue;
    const detail = (work.detail ?? work.command)?.trim();
    steps.push({
      id: entry.id,
      label: work.toolTitle ?? work.label,
      ...(detail ? { detail } : {}),
      state: failed ? "failed" : work.toolLifecycleStatus === "inProgress" ? "running" : "done",
    });
  }
  return steps.slice(-MAX_STEPS);
}

/** Whether two step lists draw the same, so a memoized typing row can be kept. */
export function nukoSameBotSteps(
  left: ReadonlyArray<NukoBotStep> | undefined,
  right: ReadonlyArray<NukoBotStep> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((step, index) => {
    const other = right[index]!;
    return (
      step.id === other.id &&
      step.state === other.state &&
      step.label === other.label &&
      step.detail === other.detail
    );
  });
}
