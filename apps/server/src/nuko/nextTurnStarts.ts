import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

const QUEUE_STARTS_WITHIN_MS = 60_000;

export const NUKO_NEXT_TURN_STATUSES = [
  "queued",
  "preparing",
  "starting",
  "running",
] as const satisfies ReadonlyArray<OrchestrationV2Run["status"]>;

export const nukoNextTurnStarts = (
  { runs, providerTurns }: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  now: DateTime.Utc,
) => {
  const active = runs.find(
    ({ status }) => status === "preparing" || status === "starting" || status === "running",
  );
  if (active !== undefined)
    return !providerTurns.some(
      (turn) => turn.runAttemptId === active.activeAttemptId && turn.status === "running",
    );
  const endedAt = latestExecutedRun(runs)?.completedAt;
  return (
    endedAt != null &&
    runs.some((run) => run.status === "queued" && run.queueHeld !== true) &&
    DateTime.toEpochMillis(now) - DateTime.toEpochMillis(endedAt) < QUEUE_STARTS_WITHIN_MS
  );
};
