import type {
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  NUKO_DREAM_TIME,
  NUKO_DREAM_TITLE,
  NUKO_HEARTBEAT_CHECKLIST,
  NUKO_HEARTBEAT_TITLE,
  NUKO_ROUTINE_WS_METHODS,
  type Routine,
  type RoutineAwayPauseState,
  type RoutineListResult,
  type RoutineRun,
  type RoutineSaveInput,
  ROUTINE_UNAPPROVED_MIN_INTERVAL_MS,
  isRoutineNeedsNowLine,
  routineNeedsOwnerNow,
} from "@t3tools/contracts/nuko/routines";
import type { ScheduledTaskUpsertSchedule } from "@t3tools/contracts/scheduledTask";
import type * as Atom from "effect/reactivity/Atom";
import { mSource, msg } from "gt-i18n";
import type { M, Msg } from "gt-i18n";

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
    /** Resumes or keeps paused routines that were automatically paused while the user was away. */
    resolveAwayPause: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:routines:resolve-away-pause",
      tag: NUKO_ROUTINE_WS_METHODS.routinesResolveAwayPause,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.botThreadId ?? "all"]),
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
  readonly requestId?: string;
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
            ...(routine.pendingChange.requestId === undefined
              ? {}
              : { requestId: routine.pendingChange.requestId }),
          },
        ],
  );
}

/**
 * The state of the card in a Bot's chat that asks the user to allow a routine change:
 * `open` while that request still waits, `allowed` once the user allowed it (or a later one),
 * `replaced` when a newer request waits instead, `notNow` otherwise, `gone` when the routine is.
 */
export type RoutineApprovalCardState =
  | { readonly kind: "open"; readonly change: NonNullable<Routine["pendingChange"]> }
  | { readonly kind: "allowed" | "replaced" | "notNow" | "gone" };

export function routineApprovalCardState(
  routine: Routine | undefined,
  request: { readonly requestId?: string | undefined; readonly requestedAt?: string | undefined },
): RoutineApprovalCardState {
  if (routine === undefined) return { kind: "gone" };
  const pending = routine.pendingChange;
  const { requestId, requestedAt } = request;
  const same =
    requestId !== undefined
      ? pending?.requestId === requestId
      : requestedAt === undefined || pending?.requestedAt === requestedAt;
  if (pending !== null && same) return { kind: "open", change: pending };
  if (requestedAt !== undefined && routine.approval != null && routine.approval.at >= requestedAt) {
    return { kind: "allowed" };
  }
  return { kind: pending === null ? "notNow" : "replaced" };
}

/**
 * Whether the routine runs faster than hourly by the user's leave, so its row says who allowed it:
 * a fast clock, or a webhook with a start limit under an hour.
 */
export function routineRunsFast(routine: Routine): boolean {
  if (!routine.fastApproved) return false;
  const { schedule } = routine.task;
  if (schedule.type === "interval") return schedule.everyMs < ROUTINE_UNAPPROVED_MIN_INTERVAL_MS;
  if (schedule.type === "webhook") {
    return (routine.webhookEveryMs ?? 0) < ROUTINE_UNAPPROVED_MIN_INTERVAL_MS;
  }
  return false;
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
  /** Whether this routine pauses automatically while the user is away. */
  readonly pauseWhenAway?: boolean | undefined;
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
    ...(input.draft.pauseWhenAway === undefined
      ? {}
      : { pauseWhenAway: input.draft.pauseWhenAway }),
  };
}

/** The trigger kinds a routine editor offers. */
export type RoutineEditorTriggerKind = "hours" | "minutes" | "daily" | "once" | "webhook";

/**
 * What the editor's "Pause while away" switch starts at for a trigger kind: the routine's saved
 * choice while the kind keeps its saved schedule type, else on for recurring clock routines and
 * off for heartbeats, webhooks and one-time runs.
 */
export function routinePauseWhenAwayDefault(
  routine: Routine | null,
  kind: RoutineEditorTriggerKind,
): boolean {
  const scheduleType =
    kind === "hours" || kind === "minutes" ? "interval" : kind === "daily" ? "fixed_time" : kind;
  if (
    routine !== null &&
    routine.pauseWhenAway !== undefined &&
    scheduleType === routine.task.schedule.type
  ) {
    return routine.pauseWhenAway;
  }
  return routine?.kind !== "heartbeat" && scheduleType !== "webhook" && scheduleType !== "once";
}

/**
 * The away-pause state when the user came back and has not yet said whether to resume the
 * routines paused while away; null when there is nothing to ask.
 */
export function routineAwayPauseWelcomeBack(
  list: RoutineListResult | null | undefined,
): RoutineAwayPauseState | null {
  const awayPause = list?.awayPause;
  if (awayPause === undefined || !awayPause.welcomeBackPending || awayPause.pausedCount <= 0) {
    return null;
  }
  return awayPause;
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

/**
 * Turns on a Bot's nightly dream reflection; null once it has one. The prompt is left to the
 * server, which fills in the default checklist naming its owner.
 */
export function dreamSaveInput(
  botThreadId: RoutineSaveInput["botThreadId"],
  routines: ReadonlyArray<Routine>,
): RoutineSaveInput | null {
  if (routines.some((routine) => routine.kind === "dream")) return null;
  return {
    botThreadId,
    title: NUKO_DREAM_TITLE,
    enabled: true,
    schedule: { type: "fixed_time", timeOfDay: NUKO_DREAM_TIME },
    projectId: null,
    kind: "dream",
  };
}

/**
 * What one run of a routine came to. `nothing`: it found nothing to tell. `blind`: it found
 * nothing, but could not have seen anything new. `reported`: it passed a
 * result to the Bot. `needsYou`: the owner has to look, because the result says NEEDS <NAME> NOW or the
 * run waits on his answer. `abandoned`: it stopped before it had a result.
 */
export type RoutineRunStatus =
  | "running"
  | "nothing"
  | "blind"
  | "reported"
  | "needsYou"
  | "failed"
  | "skipped"
  | "abandoned"
  | "finished";

export interface RoutineRunView {
  readonly status: RoutineRunStatus;
  /** Why it needs the owner: a question the run waits on, or a result marked NEEDS <NAME> NOW. */
  readonly needsYou: "question" | "result" | null;
  /** Nothing waits on the Bot for this run any more. */
  readonly handled: boolean;
  /** A later run of the same routine did its job, so this run's failure no longer matters. */
  readonly superseded: boolean;
  /** Shown in the warning color: it needs the owner, or failed and the Bot has not dealt with it. */
  readonly attention: boolean;
  /** The result or reason, cut to its first line. */
  readonly summary: string | null;
}

const ANY_NEEDS_NOW_LINE = /^NEEDS [A-Z]+(?: [A-Z]+)* NOW$/u;
const MARKDOWN_LEAD = /^(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/u;

/**
 * Whether a run's result needs the owner now. The server decides it with the owner it knows; from
 * a server that does not say, only NEEDS OWNER NOW counts, since this client does not know the
 * owner's name.
 */
function runNeedsOwnerNow(run: RoutineRun): boolean {
  return run.needsOwnerNow ?? routineNeedsOwnerNow(run.text, null);
}

/**
 * The first line of a result worth showing, without its needs-now marker or markdown. A heading
 * such as "## Heartbeat" names the report, so the line after it says more.
 */
function routineRunSummary(run: RoutineRun): string | null {
  const nonEmpty = run.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const marked = runNeedsOwnerNow(run) && ANY_NEEDS_NOW_LINE.test(nonEmpty[0] ?? "");
  const lines = (marked ? nonEmpty.slice(1) : nonEmpty).filter(
    (line) => !isRoutineNeedsNowLine(line, null),
  );
  const line = lines.find((candidate) => !candidate.startsWith("#")) ?? lines[0];
  const first = line?.replace(MARKDOWN_LEAD, "").replaceAll("**", "").trim();
  return first === undefined || first === "" ? null : first;
}

/**
 * How the run list shows a run. A result the Bot already dealt with (it finished the turn the
 * result started) no longer needs the owner: a NEEDS <NAME> NOW result reads as reported, and a failure
 * keeps its label without the warning color. A failure followed by a run that did its job is over
 * too. A NEEDS <NAME> NOW result is not: a later quiet run only means nothing changed since.
 */
export function routineRunStatus(
  run: RoutineRun,
  options: {
    /** The run's worker thread waits on the user's answer to a question. */
    readonly waitingOnAnswer?: boolean;
    /** A later run of the same routine settled with a result. */
    readonly laterRunSucceeded?: boolean;
  } = {},
): RoutineRunView {
  const handled = run.handled === true;
  const superseded = run.resultKind === "failed" && options.laterRunSucceeded === true;
  const summary = routineRunSummary(run);
  const view = (status: RoutineRunStatus, attention = false): RoutineRunView => ({
    status,
    needsYou: null,
    handled,
    superseded,
    attention,
    summary,
  });
  if (run.state === "launching" || run.state === "running") {
    return options.waitingOnAnswer === true
      ? { ...view("needsYou", true), needsYou: "question", handled: false }
      : view("running");
  }
  if (run.state === "skipped") return view("skipped");
  if (run.state === "abandoned") return view("abandoned");
  if (run.resultKind === "nothing") return view("nothing");
  if (run.resultKind === "blind") return view("blind");
  if (run.resultKind === "attention") {
    return runNeedsOwnerNow(run) && !handled
      ? { ...view("needsYou", true), needsYou: "result" }
      : view("reported");
  }
  if (run.resultKind === "failed") return view("failed", !handled && !superseded);
  return view("finished");
}

const RUN_STATUS_LABELS: Record<RoutineRunStatus, string | Msg> = {
  running: msg({ context: "routine run state" })`Running`,
  nothing: msg({ context: "routine run result" })`Nothing new`,
  blind: msg({ context: "routine run result" })`Couldn't see`,
  reported: msg({ context: "routine run result" })`Reported`,
  needsYou: msg({ context: "routine run result" })`Needs you`,
  failed: msg({ context: "routine run result" })`Failed`,
  skipped: msg({ context: "routine run state" })`Skipped`,
  abandoned: msg({ context: "routine run state" })`Did not finish`,
  finished: msg({ context: "routine run result" })`Finished`,
};

export function routineRunLabel(status: RoutineRunStatus, resolve: M = mSource): string {
  return resolve(RUN_STATUS_LABELS[status]);
}

/** One plain sentence on what a run's status means and whether the owner has anything to do. */
export function routineRunHelp(view: RoutineRunView, resolve: M = mSource): string {
  switch (view.status) {
    case "running":
      return resolve(msg("This run is still going."));
    case "nothing":
      return resolve(msg("The run checked and found nothing to tell you."));
    case "blind":
      return resolve(
        msg(
          "The run found nothing, but it could not see a mailbox it checks, so new mail may be waiting there.",
        ),
      );
    case "reported":
      return resolve(msg("The run found something and reported it."));
    case "needsYou":
      return view.needsYou === "question"
        ? resolve(msg("The run is waiting for your answer. Open it to reply."))
        : resolve(msg("The run found something only you can decide. Open it to see what."));
    case "failed":
      return view.superseded
        ? resolve(msg("The run could not finish its job, but a later run did. Nothing to do."))
        : view.handled
          ? resolve(msg("The run could not finish its job, and that was reported."))
          : resolve(msg("The run could not finish its job. The Bot will look at it."));
    case "skipped":
      return resolve(msg("This run did not start. The line below says why."));
    case "abandoned":
      return resolve(msg("This run stopped before it had a result."));
    case "finished":
      return resolve(msg("This run finished."));
  }
}

/**
 * A routine's runs, newest first. Servers before run history send only the last result, which
 * reads as a single settled run.
 */
export function routineRuns(routine: Routine): ReadonlyArray<RoutineRun> {
  if (routine.recentRuns !== undefined) return routine.recentRuns;
  const last = routine.lastResult;
  if (last === null) return [];
  return [
    {
      startedAt: last.at,
      settledAt: last.at,
      state: "settled",
      resultKind: last.kind,
      text: last.text,
      threadId: last.threadId,
    },
  ];
}

/** A run with how the list shows it. */
export interface RoutinePanelRun {
  readonly run: RoutineRun;
  readonly view: RoutineRunView;
}

/**
 * The run a routine's panel leads with, and the runs behind History, newest first. A run whose
 * worker waits on the user's answer leads, even when a later occurrence was skipped because of it.
 */
export function routinePanelRuns(
  runs: ReadonlyArray<RoutineRun>,
  /** The worker thread of the run in progress, when it waits on the user's answer. */
  waitingThreadId: ThreadId | null,
): {
  readonly lead: RoutinePanelRun | undefined;
  readonly older: ReadonlyArray<RoutinePanelRun>;
} {
  const waiting =
    waitingThreadId === null ? undefined : runs.find((run) => run.threadId === waitingThreadId);
  const lead = waiting ?? runs[0];
  const lastSuccessAt = runs.reduce<string | null>(
    (latest, run) =>
      run.state === "settled" &&
      (run.resultKind === "nothing" || run.resultKind === "attention") &&
      (latest === null || run.startedAt > latest)
        ? run.startedAt
        : latest,
    null,
  );
  const panelRun = (run: RoutineRun): RoutinePanelRun => ({
    run,
    view: routineRunStatus(run, {
      waitingOnAnswer: run === waiting,
      laterRunSucceeded: lastSuccessAt !== null && lastSuccessAt > run.startedAt,
    }),
  });
  return {
    lead: lead === undefined ? undefined : panelRun(lead),
    older: runs.filter((run) => run !== lead).map(panelRun),
  };
}
