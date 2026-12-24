import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Effect from "effect/Effect";

import { pullRequestWakeMessageId } from "../milestones/OrchestrationMilestones.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { isCommentsOnlyPullRequestWake } from "../orchestration-v2/pullRequestWatch.ts";

const REVIEW_BLOCKER_RE =
  /\b(?:CHANGES_REQUESTED|changes[- ]requested|request(?:ed|ing)?\s+changes)\b/iu;
const POTENTIAL_CHANGES_REQUESTED_REVIEW_RE =
  /#pullrequestreview-\d+|:\s*reviewed\b|\b(?:CHANGES_REQUESTED|changes[- ]requested|request(?:ed|ing)?\s+changes)\b/iu;

const isBlockingRuntimeRequest = (kind: string): boolean =>
  kind !== "auth_refresh" && kind !== "dynamic_tool_call";

const isTerminalFailureStatus = (status: string): boolean =>
  status === "failed" || status === "cancelled" || status === "interrupted";

const isQueuedOrActiveStatus = (status: string): boolean =>
  status === "queued" || status === "preparing" || status === "starting" || status === "running";

/**
 * Suppresses redundant parent-Bot wakes on comments-only `pr.watch_wake` events when a live,
 * unblocked worker is already running or has a queued/active wake run for all watched PRs.
 * Fails open on archive/approval/PR blockers, failed runs, or ambiguous review remarks.
 */
export const nukoCommentsForRunningWorker = Effect.fn("Nuko.commentsForRunningWorker")(
  function* (
    event: MilestoneEvent,
    projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords"> &
      Partial<Pick<ProjectionStore.ProjectionStoreV2["Service"], "findThread" | "getThreadShell">>,
  ) {
    if (
      event.type !== "pr.watch_wake" ||
      event.threadId === null ||
      event.watchEnded ||
      event.outcome === "failed" ||
      !isCommentsOnlyPullRequestWake(event.summary)
    )
      return false;
    const messageId = pullRequestWakeMessageId(event);
    if (messageId === undefined) return false;
    const { runs } = yield* projections.getThreadRecords(event.threadId, ["runs"]);

    const thread =
      projections.findThread !== undefined
        ? yield* projections
            .findThread(event.threadId)
            .pipe(Effect.catchCause(() => Effect.succeed(null)))
        : null;
    const shell =
      projections.getThreadShell !== undefined
        ? yield* projections
            .getThreadShell(event.threadId)
            .pipe(Effect.catchCause(() => Effect.succeed(null)))
        : null;
    const base = thread ?? shell;

    // Uniform guard 1: deleted/archived (or missing when lookup is supported) worker must wake parent Bot.
    if (
      (base !== null && (base.deletedAt !== null || base.archivedAt !== null)) ||
      (base === null &&
        (projections.findThread !== undefined || projections.getThreadShell !== undefined))
    ) {
      return false;
    }

    // Uniform guard 2: worker blocked waiting on an approval or user-input request must wake parent Bot.
    const threadPendingReq =
      thread !== null && "pendingRuntimeRequest" in thread
        ? ((thread as { readonly pendingRuntimeRequest?: { readonly kind: string } | null })
            .pendingRuntimeRequest ?? null)
        : null;
    const pendingRuntimeRequest = shell?.pendingRuntimeRequest ?? threadPendingReq;
    if (
      pendingRuntimeRequest !== null &&
      pendingRuntimeRequest !== undefined &&
      isBlockingRuntimeRequest(pendingRuntimeRequest.kind)
    ) {
      return false;
    }

    // Uniform guard 3: matched PR showing a review blocker, check failure, or merge conflict must wake parent Bot.
    const visiblePrs = visibleThreadPullRequests(thread?.pullRequests ?? []);
    const matchedPrs = event.pullRequests.map((evPr) =>
      visiblePrs.find(
        (pr) =>
          pr.number === evPr.number &&
          pr.repository.toLowerCase() === evPr.repository.toLowerCase() &&
          (evPr.host === undefined ||
            pr.host === undefined ||
            pr.host.toLowerCase() === evPr.host.toLowerCase()),
      ),
    );
    if (
      matchedPrs.some(
        (pr) =>
          pr !== undefined &&
          (pr.snapshot?.reviewDecision === "changes-requested" ||
            pr.snapshot?.checksState === "failing" ||
            pr.snapshot?.mergeability === "conflicting"),
      )
    ) {
      return false;
    }

    // Uniform guard 4: any failed/cancelled/interrupted run for this wake message must wake parent Bot.
    const wakeRuns = runs.filter((run) => run.userMessageId === messageId);
    if (wakeRuns.some((run) => isTerminalFailureStatus(run.status))) {
      return false;
    }

    // Uniform guard 5: explicit review blocker text in the wake message must wake parent Bot.
    const { messages } = yield* projections
      .getThreadRecords(event.threadId, ["messages"], { messageIds: [messageId] })
      .pipe(Effect.catchCause(() => Effect.succeed({ messages: [] })));
    const wakeMessage = (messages ?? []).find((message) => message.id === messageId);
    if (wakeMessage !== undefined && REVIEW_BLOCKER_RE.test(wakeMessage.text)) {
      return false;
    }

    // Require a live thread, EVERY event PR matched to a watched PR on this thread,
    // no ambiguous review remarks when reviewDecision is absent, and an actual queued or
    // active wake run for this PR event (never suppress on an unrelated running turn alone).
    if (base === null || event.pullRequests.length === 0) {
      return false;
    }
    if (matchedPrs.some((pr) => pr === undefined || pr.watch === undefined)) {
      return false;
    }

    // When GitHub reviewDecision is absent (e.g. repos without branch protection), fail open if we
    // cannot inspect the wake remarks, if the remark list was truncated (`- and N more`), or if
    // any remark could be a CHANGES_REQUESTED review.
    const hasAbsentReviewDecision = matchedPrs.some(
      (pr) => pr?.snapshot?.reviewDecision === null || pr?.snapshot?.reviewDecision === undefined,
    );
    const hasTruncatedRemarks =
      wakeMessage !== undefined && /^\s*-\s+and\s+\d+\s+more\s*$/imu.test(wakeMessage.text);
    if (
      hasAbsentReviewDecision &&
      (wakeMessage === undefined ||
        hasTruncatedRemarks ||
        POTENTIAL_CHANGES_REQUESTED_REVIEW_RE.test(wakeMessage.text))
    ) {
      return false;
    }

    // Require an actual queued or active wake run (never rely on wakeMessage presence or another
    // unrelated running turn alone).
    return wakeRuns.some((run) => run.completedAt === null && isQueuedOrActiveStatus(run.status));
  },
  (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
);
