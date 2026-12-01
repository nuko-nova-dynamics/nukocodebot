import {
  type EnvironmentId,
  NUKO_HEARTBEAT_CHECKLIST,
  NUKO_HEARTBEAT_TITLE,
  NUKO_ROUTINE_WS_METHODS,
  type ProjectId,
  type Routine,
  type RoutineListResult,
  type RoutineRun,
  type RoutineSaveInput,
  ROUTINE_UNAPPROVED_MIN_INTERVAL_MS,
  type ScheduledTaskId,
  type ScheduledTaskUpsertSchedule,
  type ThreadId,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";

/**
 * Every routine on an environment, live, and saving one. Pause, resume, run now and delete use the
 * scheduled-task commands on `routine.task.id`.
 */
export function createRoutineEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  return {
    live: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:nuko:routines:live",
      tag: NUKO_ROUTINE_WS_METHODS.routinesSubscribe,
    }),
    save: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:routines:save",
      tag: NUKO_ROUTINE_WS_METHODS.routinesSave,
      scheduler,
      // Two saves of one routine apply in order; a create has no id yet.
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.id ?? input.botThreadId]),
      },
    }),
    /** Approves or declines a Bot's change that waits for the user. */
    decide: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:routines:decide",
      tag: NUKO_ROUTINE_WS_METHODS.routinesDecide,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.id]),
      },
    }),
  };
}

/** A Bot's routine change that waits for the user, for the needs-you list. */
export interface NukoRoutineApproval {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly taskId: ScheduledTaskId;
  readonly title: string;
  readonly requestedAt: string;
}

export function routineApprovals(
  environmentId: EnvironmentId,
  result: RoutineListResult | null | undefined,
): ReadonlyArray<NukoRoutineApproval> {
  return (result?.routines ?? []).flatMap((routine) =>
    routine.pendingChange === null
      ? []
      : [
          {
            environmentId,
            botThreadId: routine.botThreadId,
            taskId: routine.task.id,
            title: routine.pendingChange.title,
            requestedAt: routine.pendingChange.requestedAt,
          },
        ],
  );
}

/**
 * Whether a thread is a routine's worker. Clients never raise a thread-finished notification or
 * an unread mark for one; only its Bot tells the user.
 */
export function isRoutineRunThread(
  result: RoutineListResult | null | undefined,
  threadId: string,
): boolean {
  return result?.runThreadIds.includes(threadId as ThreadId) ?? false;
}

/** Whether the routine's last occurrence was skipped, after its last run started. */
export function routineLastSkip(routine: Routine): Routine["lastSkip"] {
  const skip = routine.lastSkip;
  if (skip === null) return null;
  const lastRunAt = routine.task.lastRunAt;
  return lastRunAt === null || skip.at >= lastRunAt ? skip : null;
}

/** One Bot's routines, oldest first, so a new one lands at the bottom. */
export function routinesForBot(
  result: RoutineListResult | null | undefined,
  botThreadId: string,
): ReadonlyArray<Routine> {
  return (result?.routines ?? [])
    .filter((routine) => routine.botThreadId === botThreadId)
    .sort((left, right) => left.task.createdAt.localeCompare(right.task.createdAt));
}

/** What the Routines tab edits; the schedule stays the scheduled-task form's own shape. */
export interface RoutineDraft {
  readonly title: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly schedule: ScheduledTaskUpsertSchedule;
  /** Null: No project. */
  readonly projectId: ProjectId | null;
}

export const NEW_ROUTINE_DRAFT: RoutineDraft = {
  title: "",
  prompt: "",
  enabled: true,
  schedule: { type: "interval", everyMs: ROUTINE_UNAPPROVED_MIN_INTERVAL_MS },
  projectId: null,
};

export function routineSaveInput(input: {
  readonly botThreadId: RoutineSaveInput["botThreadId"];
  readonly id?: RoutineSaveInput["id"];
  readonly draft: RoutineDraft;
  /** Whether `draft.projectId` names the scratch project, which saves as No project. */
  readonly isScratch: boolean;
}): RoutineSaveInput {
  return {
    ...(input.id === undefined ? {} : { id: input.id }),
    botThreadId: input.botThreadId,
    title: input.draft.title.trim(),
    prompt: input.draft.prompt.trim(),
    enabled: input.draft.enabled,
    schedule: input.draft.schedule,
    projectId: input.isScratch ? null : input.draft.projectId,
  };
}

/** Turns on a Bot's heartbeat, the built-in hourly look around its area; null once it has one. */
export function heartbeatSaveInput(
  botThreadId: RoutineSaveInput["botThreadId"],
  routines: ReadonlyArray<Routine>,
): RoutineSaveInput | null {
  if (routines.some((routine) => routine.kind === "heartbeat")) return null;
  return {
    botThreadId,
    title: NUKO_HEARTBEAT_TITLE,
    prompt: NUKO_HEARTBEAT_CHECKLIST,
    enabled: true,
    schedule: { type: "interval", everyMs: ROUTINE_UNAPPROVED_MIN_INTERVAL_MS },
    projectId: null,
    kind: "heartbeat",
  };
}

/** What one run of a routine came to, as its run list shows it. */
export type RoutineRunStatus =
  | "running"
  | "nothing"
  | "attention"
  | "failed"
  | "skipped"
  | "abandoned"
  | "finished";

/**
 * A run's status, and the reason a failed, skipped or abandoned run gives. A run that found
 * something shows its result instead of a reason.
 */
export function routineRunStatus(run: RoutineRun): {
  readonly status: RoutineRunStatus;
  readonly reason: string | null;
} {
  const text = run.text.trim() === "" ? null : run.text.trim();
  if (run.state === "launching" || run.state === "running")
    return { status: "running", reason: null };
  if (run.state === "skipped") return { status: "skipped", reason: text };
  if (run.state === "abandoned") return { status: "abandoned", reason: text };
  if (run.resultKind === "nothing" || run.resultKind === "attention") {
    return { status: run.resultKind, reason: null };
  }
  if (run.resultKind === "failed") return { status: "failed", reason: text };
  return { status: "finished", reason: null };
}
