import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoToolText } from "@t3tools/contracts/nuko/toolText";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoCallerTurn } from "../callerTurn.ts";
import { mcpFailure, requireBotCaller } from "../mcpHelpers.ts";
import * as CheckBackService from "./CheckBackService.ts";
import {
  CHECK_BACK_MAX_DELAY_MS,
  CHECK_BACK_NOTE_MAX_CHARS,
  type CheckBackRecord,
} from "./store.ts";
import { CheckBackUntil } from "./until.ts";

const MAX_DELAY_MINUTES = Math.floor(CHECK_BACK_MAX_DELAY_MS / 60_000);

const Parameters = Schema.Struct({
  action: Schema.Literals(["schedule", "list", "cancel"]),
  threadId: Schema.optional(
    ThreadId.annotate({
      description:
        "Optional target thread (your own thread or a live thread you lead) for a thread-scoped reminder. Omit for a Bot-level check-back, or pass on list/cancel to filter to that thread.",
    }),
  ),
  in: Schema.optional(
    nukoToolText(32, {
      description:
        'schedule: relative delay such as "5m", "30m", "2h", "1h30m", or "1d" (1 minute to 90 days). Provide one of in, delayMinutes, at, or runAt.',
    }),
  ),
  delayMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_DELAY_MINUTES })).annotate({
      description: `schedule: wake after this many minutes (1 to ${MAX_DELAY_MINUTES}). Provide one of in, delayMinutes, at, or runAt.`,
    }),
  ),
  at: Schema.optional(
    IsoDateTime.annotate({
      description:
        "schedule: ISO-8601 timestamp with explicit offset (alias for runAt, 1 minute to 90 days from now).",
    }),
  ),
  runAt: Schema.optional(
    IsoDateTime.annotate({
      description:
        "schedule: ISO-8601 timestamp with explicit offset (1 minute to 90 days from now). Provide one of in, delayMinutes, at, or runAt.",
    }),
  ),
  note: Schema.optional(
    nukoToolText(CHECK_BACK_NOTE_MAX_CHARS, {
      description: "schedule: brief note reminding yourself what to check when you wake.",
    }),
  ),
  until: Schema.optional(
    CheckBackUntil.annotate({
      description:
        "schedule: wake as soon as this is true instead of at the time, which becomes the deadline. The server checks it every 30 seconds with no model turn. pr_checks_done and pr_merged take a GitHub PR URL; thread_idle wakes when that thread's current or next run ends; url wakes on a 2xx (or `status`), optionally containing `text`; file_exists takes a path.",
    }),
  ),
  noSync: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "schedule (requires threadId): keep the wake silent to {{owner}} and the owning Bot (default true).",
    }),
  ),
  checkBackId: Schema.optional(
    Schema.String.annotate({ description: "cancel: checkBackId from list." }),
  ),
  includeSettled: Schema.optional(
    Schema.Boolean.annotate({ description: "list: include recent sent/cancelled check-backs." }),
  ),
});

const CheckBackView = Schema.Struct({
  checkBackId: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  runAt: Schema.String,
  note: Schema.String,
  noSync: Schema.Boolean,
  state: Schema.Literals(["scheduled", "starting", "sent", "cancelled", "dropped"]),
  setBy: Schema.Literals(["owner", "bot"]),
  createdAt: Schema.String,
  sentAt: Schema.NullOr(Schema.String),
  until: Schema.NullOr(CheckBackUntil),
  untilMet: Schema.NullOr(Schema.String),
  untilError: Schema.NullOr(Schema.String),
});

export const NukoBotCheckBack = Tool.make("t3_bot_check_back", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    CheckBackService.CheckBackService,
  ],
  description:
    'Schedule a one-shot delayed reminder (Bot-level or thread-scoped via `threadId`) between 1 minute and 90 days from now, without creating a recurring routine and without notifying {{owner}} (`noSync`, default true). Use this instead of background polling loops when you just need to check back later. Accepts `in` (e.g. "5m", "2h"), `delayMinutes`, `at`, or `runAt`. Pass `until` to wake as soon as PR checks finish, a PR merges, a thread finishes its run, a URL answers, or a file appears; the time is then the deadline, and the wake says which came first. Fires at most once and discloses wakes >2 minutes late. Up to 20 scheduled reminders per Bot.',
  parameters: Parameters,
  success: Schema.Struct({
    checkBacks: Schema.Array(CheckBackView),
    checkBackId: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Schedule a one-shot reminder")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const invalid = mcpFailure;

const toView = (row: CheckBackRecord) => ({
  checkBackId: row.checkBackId,
  threadId: row.targetThreadId,
  runAt: row.runAt,
  note: row.note,
  noSync: row.noSync,
  state: row.state,
  setBy: row.setBy,
  createdAt: row.createdAt,
  sentAt: row.sentAt,
  until: row.until,
  untilMet: row.untilMet,
  untilError: row.untilError,
});

export const nukoBotCheckBackAction = Effect.fn("Nuko.botCheckBack")(function* (
  input: typeof Parameters.Type,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const checkBacks = yield* CheckBackService.CheckBackService;
  const { callerId } = yield* requireBotCaller("Only a Bot can schedule check-backs.");
  const mapCheckBackError = (error: CheckBackService.CheckBackError) => invalid(error.message);

  if (input.action === "list") {
    const rows = yield* checkBacks
      .list(callerId, input.includeSettled === true, input.threadId)
      .pipe(Effect.mapError(mapCheckBackError));
    return { checkBacks: rows.map(toView) };
  }

  if (input.action === "cancel") {
    if (input.checkBackId === undefined || input.checkBackId.trim() === "") {
      return yield* invalid("cancel requires checkBackId.");
    }
    const result = yield* checkBacks
      .cancel(callerId, input.checkBackId, input.threadId)
      .pipe(Effect.mapError(mapCheckBackError));
    return { checkBacks: result.checkBacks.map(toView), checkBackId: result.checkBackId };
  }

  if (input.note === undefined) {
    return yield* invalid("schedule requires note.");
  }
  const turn = yield* nukoCallerTurn(threads, callerId);
  const result = yield* checkBacks
    .schedule({
      botThreadId: callerId,
      targetThreadId: input.threadId,
      note: input.note,
      inDuration: input.in,
      delayMinutes: input.delayMinutes,
      at: input.at,
      runAt: input.runAt,
      noSync: input.noSync,
      until: input.until,
      setBy: turn.byOwner ? "owner" : "bot",
    })
    .pipe(Effect.mapError(mapCheckBackError));
  return { checkBacks: result.checkBacks.map(toView), checkBackId: result.checkBackId };
});

export const nukoBotCheckBackHandler = McpToolAccess.actsAsCaller(nukoBotCheckBackAction);
