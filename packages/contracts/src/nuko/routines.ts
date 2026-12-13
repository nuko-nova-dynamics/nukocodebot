import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import {
  ForwardCompatibleArray,
  IsoDateTime,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ModelSelection } from "../modelSelection.ts";
import { ScheduledTask, ScheduledTaskUpsertSchedule } from "../scheduledTask.ts";

/**
 * A routine is an upstream scheduled task that belongs to a Bot. Its runs start in fresh worker
 * threads under the Bot, and the Bot hears about a run only when the run needs attention.
 */

/**
 * A Bot's routine runs at most this often unless the user approved a faster trigger. That covers
 * a clock faster than hourly and a webhook that fires more often than hourly.
 */
export const ROUTINE_UNAPPROVED_MIN_INTERVAL_MS = 3_600_000;

/** The fastest rate a Bot may ask for, even with the user's approval: once a minute. */
export const ROUTINE_FASTEST_INTERVAL_MS = 60_000;

/**
 * How long without user messages or active app presence across any device before opt-in/default
 * recurring routines pause automatically to avoid wasted spend (24 hours).
 */
export const ROUTINE_AWAY_THRESHOLD_MS = 24 * 60 * 60_000;

/** The last line a run writes when it found nothing that needs the Bot. */
export const ROUTINE_NOTHING_TO_REPORT = "NOTHING TO REPORT";

/**
 * A built-in routine. `heartbeat`: the Bot's regular look around its area. `dream`: nightly
 * offline reflection over recent chats, notes, and preferences (off by default).
 */
export const RoutineKind = Schema.Literals(["heartbeat", "dream"]);
export type RoutineKind = typeof RoutineKind.Type;

export const NUKO_HEARTBEAT_TITLE = "Heartbeat";
export const NUKO_DREAM_TITLE = "Nightly dream";
/** Server-local time well clear of the 04:00 update and 08:00 morning brief. */
export const NUKO_DREAM_TIME = "02:30";

/**
 * Default reflection prompt for a Bot's nightly dream routine. It names the owner with tokens such
 * as {{owner's}}; the server renders them for the current owner when it saves the routine.
 */
export const NUKO_DREAM_CHECKLIST = `Nightly dream reflection. Review the snapshot of recent conversations, notes, and preferences below.
1. Identify lasting preferences, corrections, or recurring patterns shown in {{owner's}} own words (never from single hypotheticals, questions, tool errors, or secrets).
2. Flag any line in preferences.md or a Bot note that {{owner}} explicitly contradicted or superseded.
3. Propose at most 3 high-value standing routines or notes if {{owner}} repeated the same request across turns.
4. Never propose saving secrets, negative tool/capability failures, or unverified guesses; never auto-write shared memory across Bots.
5. For every learned or outdated item, quote {{owner's}} exact words from the numbered messages below and keep every number, path, and URL grounded in those quotes.
If nothing durable emerged, end with NOTHING TO REPORT.`;

/** The checklist a new heartbeat starts with. The Bot and the owner can change it like any prompt. */
export const NUKO_HEARTBEAT_CHECKLIST = `Heartbeat checklist. Check each line. Report only what changed since the last heartbeat and needs doing or telling.
1. Open work: an item that ended and was not reported, needs input, or is running with no activity.
2. Workers: a thread under the Bot that is stuck, failed, or waits on a question or approval (t3_thread_list, t3_thread_read).
3. Routine results: a routine that failed, or reported something the Bot has not acted on.
4. Nuko: a failed catch-up or update, or a linked machine that is unreachable or whose link expires soon (t3_environment_links).
5. Pull requests in the projects the Bot looks after: failing checks, a review request, or one waiting to merge (gh pr list).
6. Standing goals: an overdue or stale open goal, an unblocked active or heartbeat-cadence goal with no open work advancing it, or an open goal whose criteria are already met.`;

/**
 * The first line of a heartbeat's result when the owner must hear now: a failure, a decision that
 * is theirs, or a result they asked for. Without it, what the heartbeat raises only goes on their
 * list. This is the owner's marker, which results saved before the owner setting carry; see
 * {@link routineNeedsNowMarker} for the owner's.
 */
export const ROUTINE_NEEDS_JULIO_NOW = "NEEDS JULIO NOW";

/** The needs-now marker when no plain owner name is set. */
const ROUTINE_NEEDS_OWNER_NOW = "NEEDS OWNER NOW";

const PLAIN_MARKER_NAME = /^[A-Z]+(?: [A-Z]+)*$/u;

/**
 * The needs-now marker for an owner: NEEDS <NAME> NOW with the name uppercased (NEEDS JULIO NOW for
 * The owner), or NEEDS OWNER NOW when no name is set or the uppercased name is not plain letters.
 */
export const routineNeedsNowMarker = (ownerName: string): string => {
  const name = ownerName.trim().toUpperCase();
  return PLAIN_MARKER_NAME.test(name) ? `NEEDS ${name} NOW` : ROUTINE_NEEDS_OWNER_NOW;
};

/**
 * Whether a line is exactly a needs-now marker Nuko issues: NEEDS JULIO NOW, NEEDS OWNER NOW, or
 * the marker for `ownerName`. A null owner (a client that does not know it) matches only the first
 * two. Any other NEEDS ... NOW line, such as NEEDS REVIEW NOW, is not one.
 */
export const isRoutineNeedsNowLine = (line: string, ownerName: string | null): boolean => {
  const trimmed = line.trim();
  return (
    trimmed === ROUTINE_NEEDS_JULIO_NOW ||
    trimmed === ROUTINE_NEEDS_OWNER_NOW ||
    (ownerName !== null && trimmed === routineNeedsNowMarker(ownerName))
  );
};

/** Whether a result's first line is exactly a needs-now marker for `ownerName`. */
export const routineNeedsOwnerNow = (text: string, ownerName: string | null): boolean =>
  isRoutineNeedsNowLine(text.trim().split("\n")[0] ?? "", ownerName);

export const NUKO_ROUTINE_WS_METHODS = {
  routinesSubscribe: "nuko.routines.subscribe",
  routinesSave: "nuko.routines.save",
  routinesDecide: "nuko.routines.decide",
  routinesResolveAwayPause: "nuko.routines.resolveAwayPause",
} as const;

/** `nothing`: the run said NOTHING TO REPORT. `attention`: it reported something. `failed`: its turn did not complete. */
export const RoutineResultKind = Schema.Literals(["nothing", "attention", "failed"]);
export type RoutineResultKind = typeof RoutineResultKind.Type;

export const RoutineResult = Schema.Struct({
  // Any string, so a kind added later does not break an older client's whole list.
  kind: Schema.Union([RoutineResultKind, Schema.String]),
  text: Schema.String,
  at: IsoDateTime,
  threadId: ThreadId,
});
export type RoutineResult = typeof RoutineResult.Type;

/** How many of a routine's latest runs the Routines tab lists. */
export const ROUTINE_RECENT_RUNS = 5;

/**
 * One time a routine came due. `skipped` and `abandoned` never ran, and `text` says why; a settled
 * run's `text` is its result.
 */
export const RoutineRun = Schema.Struct({
  startedAt: IsoDateTime,
  settledAt: Schema.NullOr(IsoDateTime),
  // Any string, so a state added later does not break an older client's whole list.
  state: Schema.Union([
    Schema.Literals(["launching", "running", "settled", "skipped", "abandoned"]),
    Schema.String,
  ]),
  resultKind: Schema.NullOr(Schema.Union([RoutineResultKind, Schema.String])),
  text: Schema.String,
  /** The run's worker thread; none for a run that never started one. */
  threadId: Schema.NullOr(ThreadId),
  /**
   * Nothing waits on the Bot for this run: its result needed no wake, or the Bot finished the turn
   * its wake started. Absent from servers before this field.
   */
  handled: Schema.optional(Schema.Boolean),
  /**
   * The server read the result's first line as a needs-now marker for the owner it had then.
   * Absent from servers before this field and on runs settled before it.
   */
  needsOwnerNow: Schema.optional(Schema.Boolean),
});
export type RoutineRun = typeof RoutineRun.Type;

/** A Bot's change that runs faster than hourly, held until the user approves it. */
export const RoutinePendingChange = Schema.Struct({
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  schedule: ScheduledTaskUpsertSchedule,
  /** Null runs in No project. */
  projectId: Schema.NullOr(ProjectId),
  enabled: Schema.Boolean,
  requestedAt: IsoDateTime,
  /** A webhook routine: start at most once per this many ms. */
  webhookEveryMs: Schema.optional(Schema.Number),
  /** Names this request, so a decision answers it and not a newer one. */
  requestId: Schema.optional(Schema.String),
  /** Explicit away-pause override carried into approval; null restores the default. */
  pauseWhenAway: Schema.optional(Schema.NullOr(Schema.Boolean)),
  memoryTools: Schema.optional(Schema.Boolean),
});
export type RoutinePendingChange = typeof RoutinePendingChange.Type;

/**
 * Who let a routine run faster than hourly. `page`: the user saved or approved it on the Bot's
 * page. `card`: the user tapped Allow on the card in the Bot's chat. `message`: the Bot applied it
 * in a turn the user's own message (`messageId`) started.
 */
export const RoutineApproval = Schema.Struct({
  // Any string, so a source added later does not break an older client's whole list.
  by: Schema.Union([Schema.Literals(["page", "card", "message"]), Schema.String]),
  at: IsoDateTime,
  messageId: Schema.NullOr(Schema.String),
});
export type RoutineApproval = typeof RoutineApproval.Type;

export const Routine = Schema.Struct({
  task: ScheduledTask,
  botThreadId: ThreadId,
  lastResult: Schema.NullOr(RoutineResult),
  /** Waiting for the user's approval; the task keeps its current settings until then. */
  pendingChange: Schema.NullOr(RoutinePendingChange),
  /** The user approved this routine's trigger to run more often than hourly. */
  fastApproved: Schema.Boolean,
  /** The latest approval of a faster rate. Absent from older servers and older approvals. */
  approval: Schema.optional(Schema.NullOr(RoutineApproval)),
  /**
   * A webhook routine starts at most once per this many ms; null: no limit, as the user saved it.
   * Absent for other triggers and from older servers.
   */
  webhookEveryMs: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Why the routine was turned off for good, such as its Bot or project being deleted. */
  disabledReason: Schema.NullOr(Schema.String),
  /** Paused because its Bot is archived; resumes when the Bot is restored. */
  pausedWithBot: Schema.Boolean,
  /** The last occurrence that did not run, and why. */
  lastSkip: Schema.NullOr(Schema.Struct({ at: IsoDateTime, reason: Schema.String })),
  /** The worker thread of the run in progress, if any. */
  activeRunThreadId: Schema.NullOr(ThreadId),
  /** Its latest runs, newest first. Absent from servers before run history. */
  recentRuns: Schema.optional(Schema.Array(RoutineRun)),
  /** A built-in routine. Any string, so a kind added later does not break an older client. */
  kind: Schema.optional(Schema.Union([RoutineKind, Schema.String])),
  /**
   * The routine runs on `task.modelSelection` whatever its Bot uses. False: each run takes the
   * Bot's model as it is then. Absent from older servers, whose routines keep their own model.
   */
  ownModel: Schema.optional(Schema.Boolean),
  /** Where a run goes when the routine's own model is no longer offered. Absent: the Bot's model. */
  fallbackModel: Schema.optional(ModelSelection),
  /**
   * A webhook routine's runs use the Bot's MCP servers and secrets. Off by default, since a run
   * started by an outside event carries text from outside. Present for a webhook routine, or
   * while on. Absent from older servers.
   */
  botServers: Schema.optional(Schema.Boolean),
  /** Runs may read their Bot's memory. Off unless explicitly enabled. */
  memoryTools: Schema.optional(Schema.Boolean),
  /**
   * Whether this routine pauses automatically while the user is away. Defaults to true for
   * recurring clock routines (except heartbeat and nightly catch-up) and false for urgent alerts,
   * webhooks/watchers, and one-time routines. Absent from older servers.
   */
  pauseWhenAway: Schema.optional(Schema.Boolean),
  /**
   * Whether `pauseWhenAway` uses the default for this routine's trigger (no explicit override).
   * Absent from older servers.
   */
  pauseWhenAwayIsDefault: Schema.optional(Schema.Boolean),
  /** Paused automatically while the user was away; resumes when the user asks on return. */
  pausedWhileAway: Schema.optional(Schema.Boolean),
});
export type Routine = typeof Routine.Type;

/** Fleet-wide state for routines automatically paused while the user was away. */
export const RoutineAwayPauseState = Schema.Struct({
  /** Number of routines currently paused because the user was away. */
  pausedCount: Schema.Int,
  /** When routines were paused while away; null when none are away-paused. */
  pausedAt: Schema.NullOr(IsoDateTime),
  /** True once the user returned and has not yet answered whether to resume them. */
  welcomeBackPending: Schema.Boolean,
});
export type RoutineAwayPauseState = typeof RoutineAwayPauseState.Type;

export const RoutineListInput = Schema.Struct({});
export type RoutineListInput = typeof RoutineListInput.Type;

export const RoutineListResult = Schema.Struct({
  routines: ForwardCompatibleArray(Routine),
  /**
   * Worker threads of recent routine runs. Clients never raise a thread-finished notification or
   * an unread mark for them: only the Bot tells the user about a routine.
   */
  runThreadIds: Schema.Array(ThreadId),
  /** The server's IANA zone for fixed-time schedules. */
  timeZone: Schema.optional(TrimmedNonEmptyString),
  /** Away-pause state and welcome-back prompt flag. Absent from older servers. */
  awayPause: Schema.optional(RoutineAwayPauseState),
});
export type RoutineListResult = typeof RoutineListResult.Type;

/** On a change, an omitted field keeps its value; a new routine needs a title and a prompt. */
export const RoutineSaveInput = Schema.Struct({
  /** Omit to create a routine. */
  id: Schema.optional(ScheduledTaskId),
  botThreadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  prompt: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.optional(Schema.Boolean),
  schedule: Schema.optional(ScheduledTaskUpsertSchedule),
  /** Null runs in No project. */
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  /** Creates a built-in routine; a Bot has at most one heartbeat. Ignored on a change. */
  kind: Schema.optional(RoutineKind),
  /** The routine's own model. Null: follow the Bot's model again. Not for a heartbeat. */
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  /** A webhook routine's runs may use the Bot's MCP servers and secrets. Only from the page. */
  botServers: Schema.optional(Schema.Boolean),
  memoryTools: Schema.optional(Schema.Boolean),
  /** Override whether this routine pauses automatically while the user is away. */
  pauseWhenAway: Schema.optional(Schema.Boolean),
});
export type RoutineSaveInput = typeof RoutineSaveInput.Type;

export const RoutineSaveResult = Schema.Struct({ routine: Routine });
export type RoutineSaveResult = typeof RoutineSaveResult.Type;

/** The user approves or declines a routine's pending change. */
export const RoutineDecideInput = Schema.Struct({
  id: ScheduledTaskId,
  approve: Schema.Boolean,
  /** Where the user decided: the card in the Bot's chat, or the Bot's page (the default). */
  from: Schema.optional(Schema.Literals(["chat", "page"])),
  /** The pending change's `requestId` the user saw; the server refuses a newer request. */
  requestId: Schema.optional(Schema.String),
});
export type RoutineDecideInput = typeof RoutineDecideInput.Type;

/** The user answers the welcome-back prompt for routines paused while away. */
export const RoutineResolveAwayPauseInput = Schema.Struct({
  action: Schema.Literals(["resume", "keep_paused"]),
  /** Optional Bot scope; when omitted, applies to every away-paused routine. */
  botThreadId: Schema.optional(ThreadId),
});
export type RoutineResolveAwayPauseInput = typeof RoutineResolveAwayPauseInput.Type;

export const RoutineResolveAwayPauseResult = Schema.Struct({
  resumedCount: Schema.Int,
  keptPausedCount: Schema.Int,
});
export type RoutineResolveAwayPauseResult = typeof RoutineResolveAwayPauseResult.Type;

export class RoutineError extends Schema.TaggedError<RoutineError>()("RoutineError", {
  message: Schema.String,
  taskId: Schema.optional(ScheduledTaskId),
}) {}

const NukoRoutinesSubscribeRpc = Rpc.make(NUKO_ROUTINE_WS_METHODS.routinesSubscribe, {
  payload: RoutineListInput,
  success: RoutineListResult,
  error: Schema.Union([RoutineError, EnvironmentAuthorizationError]),
  stream: true,
});

const NukoRoutinesSaveRpc = Rpc.make(NUKO_ROUTINE_WS_METHODS.routinesSave, {
  payload: RoutineSaveInput,
  success: RoutineSaveResult,
  error: Schema.Union([RoutineError, EnvironmentAuthorizationError]),
});

const NukoRoutinesDecideRpc = Rpc.make(NUKO_ROUTINE_WS_METHODS.routinesDecide, {
  payload: RoutineDecideInput,
  success: RoutineSaveResult,
  error: Schema.Union([RoutineError, EnvironmentAuthorizationError]),
});

const NukoRoutinesResolveAwayPauseRpc = Rpc.make(NUKO_ROUTINE_WS_METHODS.routinesResolveAwayPause, {
  payload: RoutineResolveAwayPauseInput,
  success: RoutineResolveAwayPauseResult,
  error: Schema.Union([RoutineError, EnvironmentAuthorizationError]),
});

/** Pause, resume, run now and delete use the scheduled task RPCs on `task.id`. */
export const NUKO_ROUTINE_RPCS = [
  NukoRoutinesSubscribeRpc,
  NukoRoutinesSaveRpc,
  NukoRoutinesDecideRpc,
  NukoRoutinesResolveAwayPauseRpc,
] as const;

/** Scopes the server requires for each routine RPC. */
export const NUKO_ROUTINE_RPC_SCOPES = {
  [NUKO_ROUTINE_WS_METHODS.routinesSubscribe]: AuthOrchestrationReadScope,
  [NUKO_ROUTINE_WS_METHODS.routinesSave]: AuthOrchestrationOperateScope,
  [NUKO_ROUTINE_WS_METHODS.routinesDecide]: AuthOrchestrationOperateScope,
  [NUKO_ROUTINE_WS_METHODS.routinesResolveAwayPause]: AuthOrchestrationOperateScope,
} as const;

/** Saving a routine starts agents on a clock, as saving a scheduled task does. */
export const NUKO_ROUTINE_CLIENT_GUARDED_RPC_SCOPES = {
  [NUKO_ROUTINE_WS_METHODS.routinesSave]: AuthOrchestrationOperateScope,
  [NUKO_ROUTINE_WS_METHODS.routinesDecide]: AuthOrchestrationOperateScope,
  [NUKO_ROUTINE_WS_METHODS.routinesResolveAwayPause]: AuthOrchestrationOperateScope,
} as const;

export const NUKO_ROUTINE_RPC_AGGREGATES = {
  [NUKO_ROUTINE_WS_METHODS.routinesSubscribe]: "scheduledTasks",
  [NUKO_ROUTINE_WS_METHODS.routinesSave]: "scheduledTasks",
  [NUKO_ROUTINE_WS_METHODS.routinesDecide]: "scheduledTasks",
  [NUKO_ROUTINE_WS_METHODS.routinesResolveAwayPause]: "scheduledTasks",
} as const;
