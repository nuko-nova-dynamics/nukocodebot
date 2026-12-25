import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { RoutineResult, type Routine } from "@t3tools/contracts/nuko/routines";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ScheduledTaskSchedule,
  type ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts/scheduledTask";
import * as Schema from "effect/Schema";

export const Selection = Schema.Struct({ instanceId: ProviderInstanceId, model: Schema.String });
const Schedule = Schema.Union([
  ...ScheduledTaskSchedule.members.filter((member) => member.fields.type.literal !== "webhook"),
  Schema.Struct({ type: Schema.Literal("webhook") }),
]);
const Definition = {
  title: Schema.String,
  prompt: Schema.String,
  enabled: Schema.Boolean,
  projectId: Schema.NullOr(ProjectId),
  schedule: Schedule,
};
export const RoutineCopy = Schema.Struct({
  id: ScheduledTaskId,
  ...Definition,
  environmentId: EnvironmentId,
  modelSelection: Selection,
  timeZone: Schema.NullOr(Schema.String),
  fastApproved: Schema.Boolean,
  pausedWithBot: Schema.Boolean,
  disabledReason: Schema.NullOr(Schema.String),
  pendingChange: Schema.NullOr(Schema.Struct({ ...Definition, requestedAt: IsoDateTime })),
  lastResult: Schema.NullOr(RoutineResult),
  lastSkip: Schema.NullOr(Schema.Struct({ at: IsoDateTime, reason: Schema.String })),
  activeRuns: Schema.Array(
    Schema.Struct({
      occurrenceId: Schema.String,
      threadId: Schema.NullOr(ThreadId),
      state: Schema.Literals(["launching", "running"]),
      startedAt: IsoDateTime,
    }),
  ),
});

const selection = ({ instanceId, model }: typeof Selection.Type) => ({ instanceId, model });

const safeSchedule = (schedule: ScheduledTaskSchedule | ScheduledTaskUpsertSchedule) =>
  schedule.type === "webhook" ? { type: "webhook" as const } : schedule;
export const copyRoutine = (
  routine: Routine,
  environmentId: EnvironmentId,
  timeZone: string | null,
  activeRuns: typeof RoutineCopy.Type.activeRuns,
): typeof RoutineCopy.Type => {
  const { task, pendingChange, fastApproved, pausedWithBot, disabledReason, lastResult, lastSkip } =
    routine;
  return {
    environmentId,
    id: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    projectId: task.projectId,
    schedule: safeSchedule(task.schedule),
    modelSelection: selection(task.modelSelection),
    timeZone,
    pendingChange: pendingChange && {
      title: pendingChange.title,
      prompt: pendingChange.prompt,
      enabled: pendingChange.enabled,
      projectId: pendingChange.projectId,
      requestedAt: pendingChange.requestedAt,
      schedule: safeSchedule(pendingChange.schedule),
    },
    fastApproved,
    pausedWithBot,
    disabledReason,
    lastResult,
    lastSkip,
    activeRuns,
  };
};
