import type { NukoBotToolsInspection } from "@t3tools/contracts/nuko/botTools";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as Cause from "effect/Cause";

/** What the check made for one pick said: the server's answer, or why it failed. */
export type NukoSwitchAnswer =
  | { readonly _tag: "checked"; readonly inspection: NukoBotToolsInspection }
  | { readonly _tag: "failed"; readonly cause: Cause.Cause<unknown> };

/** A Bot's model pick on another provider instance, held until its tools are checked there. */
export interface NukoPendingSwitch {
  readonly threadKey: string;
  /** Unique per pick, so only the check made for this pick can answer it. */
  readonly id: number;
  readonly instanceId: ProviderInstanceId;
  readonly provider: string;
  /** Applies the pick as the picker does without a check. */
  readonly apply: () => void;
  readonly answer: NukoSwitchAnswer | null;
}

export type NukoPendingSwitches = ReadonlyMap<string, NukoPendingSwitch>;

/** Each composer's thread holds at most its own latest pick. */
export function nukoHoldSwitch(
  held: NukoPendingSwitches,
  pending: NukoPendingSwitch,
): NukoPendingSwitches {
  return new Map(held).set(pending.threadKey, pending);
}

/** Records the answer to pick `id`; a pick it no longer holds ignores it. */
export function nukoAnswerSwitch(
  held: NukoPendingSwitches,
  threadKey: string,
  id: number,
  answer: NukoSwitchAnswer,
): NukoPendingSwitches {
  const current = held.get(threadKey);
  if (current === undefined || current.id !== id) return held;
  return new Map(held).set(threadKey, { ...current, answer });
}

/** Drops the thread's pick, or only `pick` when given, so a newer pick on it survives. */
export function nukoDropSwitch(
  held: NukoPendingSwitches,
  threadKey: string,
  pick?: NukoPendingSwitch,
): NukoPendingSwitches {
  const current = held.get(threadKey);
  if (current === undefined || (pick !== undefined && current !== pick)) return held;
  const next = new Map(held);
  next.delete(threadKey);
  return next;
}

/** The pick's own check, when it answered for the instance picked. */
export function nukoSwitchCheck(pending: NukoPendingSwitch): NukoBotToolsInspection | null {
  return pending.answer?._tag === "checked" &&
    pending.answer.inspection.providerInstanceId === pending.instanceId
    ? pending.answer.inspection
    : null;
}
