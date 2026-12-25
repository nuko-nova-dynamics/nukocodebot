import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import * as Effect from "effect/Effect";

import { pullRequestWakeMessageId } from "../milestones/OrchestrationMilestones.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { nukoWaitsInPausedQueue } from "./pausedQueue.ts";

const isBlockingRuntimeRequest = (kind: string): boolean =>
  kind !== "auth_refresh" && kind !== "dynamic_tool_call";

const NEVER_DONE: ReadonlySet<string> = new Set(["failed", "cancelled", "interrupted"]);

export const nukoWorkerHandlesPullRequestNews = Effect.fn("Nuko.workerHandlesPullRequestNews")(
  function* (
    event: MilestoneEvent,
    projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords"> &
      Partial<Pick<ProjectionStore.ProjectionStoreV2["Service"], "findThread" | "getThreadShell">>,
  ) {
    if (event.type !== "pr.watch_wake" || event.threadId === null) return false;
    const messageId = pullRequestWakeMessageId(event);
    if (messageId === undefined) return false;
    const thread =
      (yield* projections.findThread?.(event.threadId) ?? Effect.succeed(null)) ?? null;
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) return false;
    const shell =
      projections.getThreadShell === undefined
        ? null
        : yield* projections.getThreadShell(event.threadId);
    const request = shell?.pendingRuntimeRequest;
    if (request != null && isBlockingRuntimeRequest(request.kind)) return false;
    const { runs } = yield* projections.getThreadRecords(event.threadId, ["runs"]);
    const wakes = runs.filter((run) => run.userMessageId === messageId);
    return (
      wakes.length > 0 &&
      !wakes.some((run) => NEVER_DONE.has(run.status) || nukoWaitsInPausedQueue(run))
    );
  },
  (effect) => effect.pipe(Effect.catchCause(() => Effect.succeed(false))),
);
