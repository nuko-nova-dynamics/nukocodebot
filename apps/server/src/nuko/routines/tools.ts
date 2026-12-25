import {
  IsoDateTime,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { NukoChatOutputFields } from "@t3tools/contracts/nuko/botChat";
import { RoutineApproval, RoutineResult } from "@t3tools/contracts/nuko/routines";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  ScheduledTaskRunStatus,
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
  ScheduledTaskWebhookFilter,
} from "@t3tools/contracts/scheduledTask";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Context from "effect/Context";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import { NukoBotCheckBack } from "../checkBacks/tool.ts";
import { NukoBotHistorySearch } from "../memory/historySearch.ts";
import { NukoBotKnowledge, NukoBotRecipe, NukoBotRsi } from "../rsi/tools.ts";
import { NukoBotRoutineProgram } from "../script/tool.ts";
import { WatchSource } from "../watchers/sources.ts";
import * as WatcherService from "../watchers/WatcherService.ts";
import * as RoutineService from "./RoutineService.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    RoutineService.RoutineService,
    WatcherService.WatcherService,
    ManagedProjectFolders.ManagedProjectFolders,
    SqlClient.SqlClient,
  ],
};

const RoutineWatcher = Schema.Struct({
  source: WatchSource,
  filters: Schema.Array(ScheduledTaskWebhookFilter),
  dailyCap: Schema.Number,
  runsToday: Schema.Number,
  lastPollAt: Schema.NullOr(Schema.String),
  lastDeliveryAt: Schema.NullOr(Schema.String),
  /** Why the last poll read or delivered nothing, if it failed. */
  lastError: Schema.NullOr(Schema.String),
});

export const RoutineSummary = Schema.Struct({
  routineId: ScheduledTaskId,
  title: Schema.String,
  prompt: Schema.String,
  paused: Schema.Boolean,
  schedule: ScheduledTaskSchedule,
  /** Null: No project. */
  projectId: Schema.NullOr(ProjectId),
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: Schema.Literals([...ScheduledTaskRunStatus.literals, "skipped"]),
  lastResult: Schema.NullOr(RoutineResult),
  /** A change of yours that runs faster than hourly, held until the user approves it. */
  waitingForUser: Schema.Boolean,
  memoryTools: Schema.Boolean,
  /** Whether this routine pauses automatically while the user is away (the value in effect). */
  pauseWhenAway: Schema.Boolean,
  /** True when pauseWhenAway uses the default for this routine's trigger; false when explicitly overridden. */
  pauseWhenAwayIsDefault: Schema.Boolean,
  /** Paused automatically while the user was away; resumes when the user asks on return. */
  pausedWhileAway: Schema.Boolean,
  /** A webhook routine starts at most once every this many minutes; null: no limit. */
  minIntervalMinutes: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Who let it run faster than hourly, and when. */
  approval: Schema.optional(RoutineApproval),
  /** Why the routine was turned off for good, or why its last occurrence did not run. */
  note: Schema.optional(Schema.String),
  webhookUrl: Schema.optional(Schema.String),
  /** The outside source that feeds this webhook routine, if one does. */
  watcher: Schema.optional(RoutineWatcher),
  /** Your heartbeat: its prompt is your checklist. */
  heartbeat: Schema.optional(Schema.Literal(true)),
  /** Your nightly dream reflection routine (off by default). */
  dream: Schema.optional(Schema.Literal(true)),
  /**
   * The model this routine keeps whatever yours is. Absent: each run uses your model (a
   * heartbeat's: the heartbeat model in Settings).
   */
  ownModel: Schema.optional(ModelSelection),
  /** The model a run takes when ownModel is no longer offered. Absent: your model. */
  fallbackModel: Schema.optional(ModelSelection),
});
export type RoutineSummary = typeof RoutineSummary.Type;

const RATE_RULE =
  "Faster than hourly needs the user: it applies at once in a turn the user's own message started and asked for it; otherwise the user gets an Allow / Not now card in your chat and nothing changes until they tap Allow (waitingForUser). Never faster than once a minute.";

const MinIntervalMinutes = Schema.optional(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })).annotate({
    description: `For a webhook routine: start at most once every this many minutes (1-60; default 60). ${RATE_RULE}`,
  }),
);

// The `t3_bot_` prefix lists these to Bots without a tool search, like upstream's Bot tools.
const RoutineList = Tool.make("t3_bot_routine_list", {
  ...shared,
  description:
    "List your routines: standing jobs of yours that start by themselves on a clock, on a webhook, or once. Shows each one's trigger, away-pause state, last run and last result.",
  parameters: Schema.Struct({
    botThreadId: Schema.optional(
      ThreadId.annotate({
        description: "A Bot that reports to you: list its routines instead of yours.",
      }),
    ),
  }),
  success: Schema.Struct({ routines: Schema.Array(RoutineSummary) }),
})
  .annotate(Tool.Title, "List your routines")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botOrMemoryReader);

export class RoutineToolCatalog extends Context.Service<
  RoutineToolCatalog,
  () => ReadonlyArray<{
    readonly name: string;
    readonly needsForge: boolean;
    readonly enabled: () => boolean;
  }>
>()("t3/nuko/routines/tools/RoutineToolCatalog") {}

const RoutineSave = Tool.make("t3_bot_routine_save", {
  ...shared,
  dependencies: [...shared.dependencies, RoutineToolCatalog],
  description:
    "Create one of your routines, or change one by routineId (omitted fields stay as they are; paused=true pauses it). Use this, not schedule_task, for a standing job of yours. Each run is a fresh worker thread: write the prompt as a complete task. A run that finds nothing ends silently; one that finds something wakes you with its result. You may set modelSelection or fallbackModelSelection in any turn (pass botThreadId for a Bot that reports to you). Runs at most hourly unless the user allows more: a faster clock (schedule.everyMs) or webhook rate (minIntervalMinutes). " +
    RATE_RULE +
    " Tell the user when something waits for them.",
  parameters: Schema.Struct({
    botThreadId: Schema.optional(
      ThreadId.annotate({
        description:
          "A Bot that reports to you: set modelSelection or fallbackModelSelection on one of its routines.",
      }),
    ),
    routineId: Schema.optional(ScheduledTaskId),
    title: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(512)).annotate({
        description: "Short name. Needed to create.",
      }),
    ),
    prompt: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).annotate({
        description: "The whole job for each run. Needed to create.",
      }),
    ),
    schedule: Schema.optional(
      ScheduledTaskUpsertSchedule.annotate({
        description:
          "Trigger: {type:'interval',everyMs}, {type:'fixed_time',timeOfDay,weekdays?}, {type:'once',runAt}, or {type:'webhook'}. Default: every hour (everyMs 3600000).",
      }),
    ),
    paused: Schema.optional(Schema.Boolean),
    memoryTools: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Allow runs to read your memory with t3_bot_recall, t3_bot_knowledge (search only), t3_bot_memory_read and t3_bot_routine_list. Off by default. Tool-free routines stay tool-free.",
      }),
    ),
    heartbeat: Schema.optional(
      Schema.Literal(true).annotate({
        description:
          "Create your heartbeat: an hourly look around your area that reports only what needs doing or telling. Title, checklist prompt and model have defaults; you have at most one.",
      }),
    ),
    dream: Schema.optional(
      Schema.Literal(true).annotate({
        description:
          "Create your nightly dream reflection routine (off by default, runs at 02:30 when {{owner}} sent at least 3 messages). Title, prompt and schedule have defaults; you have at most one.",
      }),
    ),
    projectId: Schema.optional(
      ProjectId.annotate({
        description: "The project runs work in, from t3_project_list. Default: No project.",
      }),
    ),
    minIntervalMinutes: MinIntervalMinutes,
    modelSelection: Schema.optional(
      Schema.NullOr(ModelSelection).annotate({
        description:
          "Own model for this routine (from orchestrator_capabilities); omit to keep current (default: your model, heartbeat: Settings), null resets. Allowed in any turn.",
      }),
    ),
    fallbackModelSelection: Schema.optional(
      Schema.NullOr(ModelSelection).annotate({
        description:
          "Fallback when own model is unavailable (from orchestrator_capabilities); null: your model. Allowed in any turn.",
      }),
    ),
    pauseWhenAway: Schema.optional(
      Schema.NullOr(Schema.Boolean).annotate({
        description:
          "Whether this routine pauses automatically after 24h without user activity. True or false overrides; null restores the default (true for recurring clock routines except heartbeat and nightly catch-up; false for webhooks and one-time routines). Omitted: keep current setting, or reset to the new trigger's default if schedule.type changes.",
      }),
    ),
  }),
  success: Schema.Struct({
    ...RoutineSummary.fields,
    ...NukoChatOutputFields,
    warning: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Save a routine")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const RoutineWatch = Tool.make("t3_bot_routine_watch", {
  ...shared,
  description:
    "Start one of your webhook routines from outside events. Nuko's server polls the source about every minute in plain code, with no model turn: github (activity on issues and pull requests in the repos you name), behest (your Behest agent's events: new mail, approvals, triage matches), http (fingerprints a public http/https URL via ETag/Last-Modified + SHA-256 and emits a changed event only when content changes), or files (fingerprints 1-20 local file paths and emits created/modified/deleted events on change; credential paths are refused). Only events that match every filter start a run; one poll's matches start one run of up to 25 events, and a routine runs at most dailyCap times a day (default 12) and at most hourly unless the user allows more (minIntervalMinutes). The routine's prompt receives {source, events:[...]} as JSON where it says {{body}}. Filters test one event, such as {path:'body.type',op:'equals',value:'mail.arrived'}. GitHub events: type (issue or pull_request), repo, number, title, state, author, labels, url. Behest events: type, mailboxId, threadId, payload. HTTP events: type ('changed'), url, status, previousStatus, sha256, excerpt. Files events: type ('created'|'modified'|'deleted'), path, size, sha256. remove=true stops watching.",
  parameters: Schema.Struct({
    routineId: ScheduledTaskId,
    source: Schema.optional(
      WatchSource.annotate({
        description:
          "{type:'github',repos:['owner/name']}, {type:'behest'}, {type:'http',url:'https://...'}, or {type:'files',paths:['/path/to/file']}. Needed to start watching; a new source reads only what happens after it is saved.",
      }),
    ),
    filters: Schema.optional(
      Schema.Array(ScheduledTaskWebhookFilter)
        .check(Schema.isMaxLength(16))
        .annotate({ description: "All must match. Omitted: keep stored. [] matches every event." }),
    ),
    dailyCap: Schema.optional(
      Schema.Int.check(
        Schema.isBetween({ minimum: 1, maximum: WatcherService.WATCH_MAX_DAILY_CAP }),
      ),
    ),
    remove: Schema.optional(Schema.Boolean),
    minIntervalMinutes: MinIntervalMinutes,
  }),
  success: Schema.Struct({ ...RoutineSummary.fields, ...NukoChatOutputFields }),
})
  .annotate(Tool.Title, "Feed a routine from outside events")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

export const RoutineToolkit = Toolkit.make(
  RoutineList,
  RoutineSave,
  RoutineWatch,
  NukoBotCheckBack,
  NukoBotHistorySearch,
  NukoBotRsi,
  NukoBotKnowledge,
  NukoBotRecipe,
  NukoBotRoutineProgram,
);
