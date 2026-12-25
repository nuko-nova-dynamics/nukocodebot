import type { ProviderThreadId, RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDeliveredProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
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

export interface NukoHistorySession {
  readonly providerThreadId?: ProviderThreadId | undefined;
  readonly nativeThreadId?: string | undefined;
}

export const nukoHistorySession = (thread: {
  readonly id: ProviderThreadId;
  readonly nativeThreadRef?: { readonly nativeId?: string | null } | null | undefined;
}): NukoHistorySession => ({
  providerThreadId: thread.id,
  ...(thread.nativeThreadRef?.nativeId == null
    ? {}
    : { nativeThreadId: thread.nativeThreadRef.nativeId }),
});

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

/** The first provider turn, over every attempt of the run, that kept the run's own prompt. */
export const nukoRunPromptTaker = Effect.fn("Nuko.runPromptTaker")(function* (
  records: Records,
  threadId: ThreadId,
  run: OrchestrationV2Run,
) {
  if (run.activeAttemptId === null) return undefined;
  const attemptIds: ReadonlyArray<RunAttemptId> = yield* attemptIdsOf(
    records,
    threadId,
    run,
    run.activeAttemptId,
  );
  const { providerTurns } = yield* records.getThreadRecords(threadId, ["providerTurns"], {
    providerTurnAttemptIds: attemptIds,
  });
  return providerTurns
    .filter(
      (turn) =>
        turn.runAttemptId !== null &&
        attemptIds.includes(turn.runAttemptId) &&
        isDeliveredProviderTurn(turn),
    )
    .toSorted((left, right) => left.ordinal - right.ordinal)[0];
});

const nukoRunPromptTaken = (records: Records, threadId: ThreadId, run: OrchestrationV2Run) =>
  nukoRunPromptTaker(records, threadId, run).pipe(Effect.map((taker) => taker !== undefined));

const nukoSessionMatches = (session: NukoHistorySession, target: NukoHistorySession) => {
  if (target.nativeThreadId !== undefined && session.nativeThreadId !== undefined) {
    return target.nativeThreadId === session.nativeThreadId;
  }
  if (target.providerThreadId !== undefined && session.providerThreadId !== undefined) {
    return target.providerThreadId === session.providerThreadId;
  }
  return false;
};

const nukoRunPromptTakerSessions = Effect.fn("Nuko.answerTaken.promptTakerSessions")(function* (
  records: Records,
  threadId: ThreadId,
  run: OrchestrationV2Run,
) {
  if (run.activeAttemptId === null) return [] as ReadonlyArray<NukoHistorySession>;
  const { attempts } = yield* records.getThreadRecords(threadId, ["attempts"], {
    attemptRunIds: [run.id],
  });
  const activeOrdinal =
    attempts.find((attempt) => attempt.id === run.activeAttemptId)?.attemptOrdinal ??
    Math.max(0, ...attempts.map((attempt) => attempt.attemptOrdinal)) ??
    1;
  const candidates = attempts.filter(
    (attempt) =>
      (attempt.runId === undefined || attempt.runId === run.id) &&
      attempt.attemptOrdinal <= activeOrdinal &&
      (attempt as Partial<OrchestrationV2RunAttempt>).reason !== "steering_restart",
  );
  if (candidates.length === 0) return [] as ReadonlyArray<NukoHistorySession>;
  const { providerTurns } = yield* records.getThreadRecords(threadId, ["providerTurns"], {
    providerTurnAttemptIds: candidates.map((attempt) => attempt.id),
  });
  const deliveredTurns = providerTurns.filter(isDeliveredProviderTurn);
  const deliveredAttemptIds = new Set(
    deliveredTurns.flatMap((turn) => (turn.runAttemptId === null ? [] : [turn.runAttemptId])),
  );
  const deliveredTakers = candidates.filter((attempt) => deliveredAttemptIds.has(attempt.id));
  const takers =
    deliveredTakers.length > 0
      ? deliveredTakers
      : nukoCompletedRunTookPrompt(run)
        ? candidates.filter((attempt) => attempt.id === run.activeAttemptId)
        : [];
  const sessions: Array<NukoHistorySession> = [];
  for (const attempt of takers) {
    const stored = attempt as Partial<OrchestrationV2RunAttempt>;
    const attemptSession: NukoHistorySession = {
      ...(stored.providerThreadId === undefined
        ? {}
        : { providerThreadId: stored.providerThreadId }),
      ...(stored.nativeThreadId === undefined ? {} : { nativeThreadId: stored.nativeThreadId }),
    };
    const turns = deliveredTurns.filter((candidate) => candidate.runAttemptId === attempt.id);
    if (turns.length === 0) {
      if (stored.providerThreadId !== undefined || stored.nativeThreadId !== undefined) {
        sessions.push(attemptSession);
      }
      continue;
    }
    for (const turn of turns) {
      if (turn.providerThreadId === undefined && turn.nativeThreadRef?.nativeId == null) continue;
      const providerThreadId = stored.providerThreadId ?? turn.providerThreadId;
      const nativeThreadId = stored.nativeThreadId ?? turn.nativeThreadRef?.nativeId;
      sessions.push({
        ...(providerThreadId === undefined ? {} : { providerThreadId }),
        ...(nativeThreadId == null ? {} : { nativeThreadId }),
      });
    }
  }
  if (sessions.length === 0 && run.providerThreadId != null) {
    sessions.push({ providerThreadId: run.providerThreadId });
  }
  return sessions as ReadonlyArray<NukoHistorySession>;
});

export const nukoCarriedAnswerTakenBySession = Effect.fnUntraced(function* (
  records: ContinuationRecords,
  threadId: ThreadId,
  run: OrchestrationV2Run,
  target: NukoHistorySession,
  followed: ReadonlySet<string> = new Set([run.id]),
): Effect.fn.Return<boolean, ProjectionStoreV2Error> {
  if (run.status !== "failed" && run.status !== "interrupted") return false;
  const next = yield* records.findFirstManualContinuation(threadId, run.id);
  if (next === undefined || followed.has(next.id)) return false;
  const taken =
    nukoCompletedRunTookPrompt(next) || (yield* nukoRunPromptTaken(records, threadId, next));
  if (taken) {
    const sessions = yield* nukoRunPromptTakerSessions(records, threadId, next);
    return sessions.some((session) => nukoSessionMatches(session, target));
  }
  if (next.status === "failed" || next.status === "interrupted") {
    return yield* nukoCarriedAnswerTakenBySession(
      records,
      threadId,
      next,
      target,
      new Set([...followed, next.id]),
    );
  }
  return false;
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

export interface NukoRunPromptFateDetail {
  readonly fate: "taken" | "waiting" | "lost";
  readonly waitingRun?: OrchestrationV2Run | undefined;
}

/**
 * Where a run's prompt went: `taken` once this run, or a run continuing it after a cut (the backup
 * model, a model switch, Resume), ended after a provider took it; `waiting` while one of them still
 * may; `lost` once the chain ended without one. Only an ended run says: a provider can still drop
 * a prompt it reported taking until the turn ends (Codex, on Stop).
 */
export const nukoRunPromptFateDetail = Effect.fnUntraced(function* (
  records: ContinuationRecords,
  threadId: ThreadId,
  run: OrchestrationV2Run,
  followed: ReadonlySet<string> = new Set([run.id]),
): Effect.fn.Return<NukoRunPromptFateDetail, ProjectionStoreV2Error> {
  if (run.status === "queued" || NUKO_ACTIVE_RUN_STATUSES.includes(run.status)) {
    return { fate: "waiting", waitingRun: run };
  }
  if (nukoCompletedRunTookPrompt(run)) return { fate: "taken" };
  if (yield* nukoRunPromptTaken(records, threadId, run)) return { fate: "taken" };
  // The continuation carries the prompt the provider never took; its own message text is empty.
  if (run.status === "failed" || run.status === "interrupted") {
    // Match the first direct child, not a recent sibling, independently of unrelated later runs.
    const next = yield* records.findFirstManualContinuation(threadId, run.id);
    if (next !== undefined && !followed.has(next.id)) {
      return yield* nukoRunPromptFateDetail(
        records,
        threadId,
        next,
        new Set([...followed, next.id]),
      );
    }
  }
  return { fate: "lost" };
});

export const nukoRunPromptFate = Effect.fnUntraced(function* (
  records: ContinuationRecords,
  threadId: ThreadId,
  run: OrchestrationV2Run,
  followed: ReadonlySet<string> = new Set([run.id]),
): Effect.fn.Return<"taken" | "waiting" | "lost", ProjectionStoreV2Error> {
  return (yield* nukoRunPromptFateDetail(records, threadId, run, followed)).fate;
});
