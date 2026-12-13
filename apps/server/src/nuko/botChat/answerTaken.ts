import {
  isDeliveredProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type RunAttemptId,
  type ThreadId,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";

import type {
  ProjectionStoreV2Error,
  ProjectionStoreV2Shape,
} from "../../orchestration-v2/ProjectionStore.ts";

type Records = Pick<ProjectionStoreV2Shape, "getThreadRecords">;
type ContinuationRecords = Records & Pick<ProjectionStoreV2Shape, "findFirstManualContinuation">;

/** A run that started and has not ended. */
export const NUKO_ACTIVE_RUN_STATUSES: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "preparing",
  "starting",
  "running",
  "waiting",
];
type UserMessage = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;

/** Sent into a running turn rather than as a turn's own prompt. */
export const nukoIsSteer = (item: UserMessage) =>
  item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer";

/**
 * Every attempt of the run up to its active one: a restart adds an attempt to the same run. Read
 * from the stored attempts, since a database from before upstream's ID change holds the old IDs.
 */
const attemptIdsOf = Effect.fn("Nuko.answerTaken.attemptIds")(function* (
  records: Records,
  threadId: ThreadId,
  run: OrchestrationV2Run,
  active: RunAttemptId,
) {
  if (active === derive.runAttempt({ runId: run.id, attemptOrdinal: 1 })) return [active];
  const { attempts } = yield* records.getThreadRecords(threadId, ["attempts"], {
    attemptRunIds: [run.id],
  });
  const ordinal = attempts.find((attempt) => attempt.id === active)?.attemptOrdinal ?? 1;
  return [
    ...new Set([
      active,
      ...attempts
        .filter((attempt) => attempt.runId === run.id && attempt.attemptOrdinal <= ordinal)
        .map((attempt) => attempt.id),
    ]),
  ];
});

/** Whether any attempt of the run had a provider turn that kept the run's own prompt. */
const nukoRunPromptTaken = Effect.fn("Nuko.runPromptTaken")(function* (
  records: Records,
  threadId: ThreadId,
  run: OrchestrationV2Run,
) {
  if (run.activeAttemptId === null) return false;
  const attemptIds: ReadonlyArray<RunAttemptId> = yield* attemptIdsOf(
    records,
    threadId,
    run,
    run.activeAttemptId,
  );
  const { providerTurns } = yield* records.getThreadRecords(threadId, ["providerTurns"], {
    providerTurnAttemptIds: attemptIds,
  });
  return providerTurns.some(
    (turn) =>
      turn.runAttemptId !== null &&
      attemptIds.includes(turn.runAttemptId) &&
      isDeliveredProviderTurn(turn),
  );
});

/**
 * Whether a provider took a card answer, for the card and for every history a turn rebuilds alike.
 * A steer counts once the provider read it, which marks its item completed. A prompt counts once
 * any attempt of its run had a provider turn that kept it (a Codex prompt dropped on Stop was not
 * kept).
 */
export const nukoAnswerTaken = Effect.fn("Nuko.answerTaken")(function* (
  records: Records,
  threadId: ThreadId,
  item: UserMessage | undefined,
  run: OrchestrationV2Run,
) {
  if (item !== undefined && nukoIsSteer(item)) return item.status === "completed";
  return yield* nukoRunPromptTaken(records, threadId, run);
});

/** A completed run took its own starting prompt, even without separate attempt receipts. */
export const nukoCompletedRunTookPrompt = (run: Pick<OrchestrationV2Run, "status">) =>
  run.status === "completed";

/**
 * Where a run's prompt went: `taken` once this run, or a run continuing it after a cut (the backup
 * model, a model switch, Resume), ended after a provider took it; `waiting` while one of them still
 * may; `lost` once the chain ended without one. Only an ended run says: a provider can still drop
 * a prompt it reported taking until the turn ends (Codex, on Stop).
 */
export const nukoRunPromptFate = Effect.fnUntraced(function* (
  records: ContinuationRecords,
  threadId: ThreadId,
  run: OrchestrationV2Run,
  followed: ReadonlySet<string> = new Set([run.id]),
): Effect.fn.Return<"taken" | "waiting" | "lost", ProjectionStoreV2Error> {
  if (run.status === "queued" || NUKO_ACTIVE_RUN_STATUSES.includes(run.status)) return "waiting";
  if (nukoCompletedRunTookPrompt(run)) return "taken";
  if (yield* nukoRunPromptTaken(records, threadId, run)) return "taken";
  // The continuation carries the prompt the provider never took; its own message text is empty.
  if (run.status === "failed" || run.status === "interrupted") {
    // Match the first direct child, not a recent sibling, independently of unrelated later runs.
    const next = yield* records.findFirstManualContinuation(threadId, run.id);
    if (next !== undefined && !followed.has(next.id)) {
      return yield* nukoRunPromptFate(records, threadId, next, new Set([...followed, next.id]));
    }
  }
  return "lost";
});
