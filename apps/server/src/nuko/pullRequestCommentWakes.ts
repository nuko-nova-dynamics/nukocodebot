import type { MilestoneEvent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { pullRequestWakeMessageId } from "../milestones/OrchestrationMilestones.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { isCommentsOnlyPullRequestWake } from "../orchestration-v2/pullRequestWatch.ts";

/**
 * New pull request comments that reached a worker while another of its runs was running, read from
 * its runs at the moment they arrived. The worker handles them itself, so its Bots are not woken;
 * its turn's end tells them. Comments to an idle worker and other pull request news still wake.
 */
export const nukoCommentsForRunningWorker = Effect.fn("Nuko.commentsForRunningWorker")(
  function* (
    event: MilestoneEvent,
    projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">,
  ) {
    if (
      event.type !== "pr.watch_wake" ||
      event.threadId === null ||
      event.watchEnded ||
      !isCommentsOnlyPullRequestWake(event.summary)
    )
      return false;
    const messageId = pullRequestWakeMessageId(event);
    if (messageId === undefined) return false;
    const arrived = DateTime.toEpochMillis(DateTime.makeUnsafe(event.occurredAt));
    const { runs } = yield* projections.getThreadRecords(event.threadId, ["runs"]);
    // The run this wake started is the worker answering it, not other work it waited behind.
    return runs.some(
      (run) =>
        run.userMessageId !== messageId &&
        run.startedAt !== null &&
        DateTime.toEpochMillis(run.startedAt) <= arrived &&
        (run.completedAt === null || DateTime.toEpochMillis(run.completedAt) > arrived),
    );
  },
  (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
);
