import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as BotService from "../bots/BotService.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as Workflows from "../workflows/Workflows.ts";
import type { WorkflowRun } from "../workflows/WorkflowStore.ts";

type RunEnded = Extract<MilestoneEvent, { type: "workflow.run_ended" }>;

const ENDED: ReadonlyArray<RunEnded["outcome"]> = ["completed", "stopped", "skipped", "cancelled"];

export const UNWATCHED_RUN_NOTE =
  "The run started, but your watch on it could not be saved, so you will not be woken when it ends or asks something. Add the watch with t3_bot_watch_add (workflowRunId), then check the run with action read: if it has already ended, no wake will come.";

export const nukoWakeForEndedRun = (
  bots: Pick<BotService.BotService["Service"], "handleMilestone">,
  run: WorkflowRun,
) => {
  const outcome = ENDED.find((status) => status === run.status);
  if (run.endedAt === null || outcome === undefined) return Effect.void;
  return bots.handleMilestone({
    id: MilestoneId.make(`workflow.run_ended:${run.runId}`),
    type: "workflow.run_ended",
    occurredAt: run.endedAt,
    projectId: null,
    threadId: null,
    parentThreadId: null,
    actor: { type: "system" },
    isSubagentChild: run.parentRunId !== null,
    workflowRunId: run.runId,
    workflow: run.workflow,
    runTitle: run.title,
    parentWorkflowRunId: run.parentRunId,
    outcome,
    detail: run.detail,
  });
};

export const nukoRecoverWorkflowEnds = Effect.fn("Nuko.recoverWorkflowEnds")(
  function* (
    bots: BotService.BotService["Service"],
    projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "listBots">,
    workflows: Workflows.Workflows["Service"],
  ) {
    for (const { threadId } of yield* projections.listBots()) {
      for (const watch of yield* bots.watches(threadId)) {
        if (!("workflowRunId" in watch)) continue;
        yield* workflows.get(watch.workflowRunId).pipe(
          Effect.flatMap(({ run }) => nukoWakeForEndedRun(bots, run)),
          Effect.ignoreCause({ log: true }),
        );
      }
    }
  },
  Effect.ignoreCause({ log: true }),
);
