import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as BotService from "../bots/BotService.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as Workflows from "../workflows/Workflows.ts";

type RunNews = Extract<
  MilestoneEvent,
  { type: "workflow.run_ended" | "workflow.run_paused" | "workflow.needs_input" }
>;
type RunEnded = Extract<RunNews, { type: "workflow.run_ended" }>;
type RunState = Pick<
  Effect.Success<ReturnType<Workflows.Workflows["Service"]["get"]>>,
  "run" | "questions"
>;

const ENDED: ReadonlyArray<RunEnded["outcome"]> = ["completed", "stopped", "skipped", "cancelled"];

export const UNWATCHED_RUN_NOTE =
  "The run started, but your watch on it could not be saved, so you will not be woken when it ends or asks something. Add the watch with t3_bot_watch_add (workflowRunId).";

const isTitled = Schema.is(Schema.Struct({ title: Schema.String }));

const currentNews = ({ run, questions }: RunState): ReadonlyArray<RunNews> => {
  const about = {
    projectId: null,
    threadId: null,
    parentThreadId: null,
    actor: { type: "system" },
    isSubagentChild: run.parentRunId !== null,
    workflowRunId: run.runId,
    workflow: run.workflow,
    runTitle: run.title,
    parentWorkflowRunId: run.parentRunId,
  } as const;
  const outcome = ENDED.find((status) => status === run.status);
  if (run.endedAt !== null) {
    if (outcome === undefined) return [];
    return [
      {
        ...about,
        id: MilestoneId.make(`workflow.run_ended:${run.runId}`),
        type: "workflow.run_ended",
        occurredAt: run.endedAt,
        outcome,
        detail: run.detail,
      },
    ];
  }
  const asked = questions.map(({ name, request, askedAt }): RunNews => ({
    ...about,
    id: MilestoneId.make(`workflow.needs_input:${run.runId}:${name}:${askedAt}`),
    type: "workflow.needs_input",
    occurredAt: askedAt,
    step: name,
    question: isTitled(request) && request.title.trim() !== "" ? request.title : name,
  }));
  if (run.status !== "paused") return asked;
  return [
    ...asked,
    {
      ...about,
      id: MilestoneId.make(`workflow.run_paused:${run.runId}:${run.updatedAt}`),
      type: "workflow.run_paused",
      occurredAt: run.updatedAt,
      reason: run.detail ?? "",
    },
  ];
};

export const nukoWakeForRunState = (
  bots: Pick<BotService.BotService["Service"], "handleMilestone">,
  state: RunState,
) => Effect.forEach(currentNews(state), (event) => bots.handleMilestone(event), { discard: true });

export const nukoWakeForRun = (
  bots: Pick<BotService.BotService["Service"], "handleMilestone">,
  workflows: Pick<Workflows.Workflows["Service"], "get">,
  runId: string,
) =>
  workflows.get(runId).pipe(
    Effect.flatMap((state) => nukoWakeForRunState(bots, state)),
    Effect.ignoreCause({ log: true }),
  );

export const nukoRecoverWorkflowNews = Effect.fn("Nuko.recoverWorkflowNews")(
  function* (
    bots: Pick<BotService.BotService["Service"], "handleMilestone" | "watches">,
    projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "listBots">,
    workflows: Pick<Workflows.Workflows["Service"], "get">,
  ) {
    for (const { threadId } of yield* projections.listBots()) {
      for (const watch of yield* bots.watches(threadId)) {
        if ("workflowRunId" in watch) yield* nukoWakeForRun(bots, workflows, watch.workflowRunId);
      }
    }
  },
  Effect.ignoreCause({ log: true }),
);
