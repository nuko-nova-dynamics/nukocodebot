import { IsoDateTime, OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoCallerTurn } from "../callerTurn.ts";
import * as CheckBackService from "./CheckBackService.ts";
import { CHECK_BACK_MAX_DELAY_MS, type CheckBackRecord } from "./store.ts";

const MAX_DELAY_MINUTES = Math.floor(CHECK_BACK_MAX_DELAY_MS / 60_000);

const Parameters = Schema.Struct({
  action: Schema.Literals(["schedule", "list", "cancel"]),
  delayMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_DELAY_MINUTES })).annotate({
      description: `schedule: wake yourself after this many minutes (1 to ${MAX_DELAY_MINUTES}, i.e. 90 days). Provide either delayMinutes or runAt.`,
    }),
  ),
  runAt: Schema.optional(
    IsoDateTime.annotate({
      description:
        "schedule: ISO-8601 timestamp (between 1 minute and 90 days from now). Provide either runAt or delayMinutes.",
    }),
  ),
  note: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
      description: "schedule: brief note reminding yourself what to check when you wake.",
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
  runAt: Schema.String,
  note: Schema.String,
  state: Schema.Literals(["scheduled", "starting", "sent", "cancelled", "dropped"]),
  setBy: Schema.Literals(["julio", "bot"]),
  createdAt: Schema.String,
  sentAt: Schema.NullOr(Schema.String),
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
    "Schedule a one-shot delayed self-wake between 1 minute and 90 days from now, without creating a recurring routine. Fires at most once and discloses if the wake arrived more than 2 minutes late (e.g. after server downtime). Up to 20 scheduled check-backs per Bot. Use t3_bot_wait instead when waking on a URL, file, process, or Bot-idle condition.",
  parameters: Parameters,
  success: Schema.Struct({
    checkBacks: Schema.Array(CheckBackView),
    checkBackId: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Schedule a one-shot check-back")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const toView = (row: CheckBackRecord) => ({
  checkBackId: row.checkBackId,
  runAt: row.runAt,
  note: row.note,
  state: row.state,
  setBy: row.setBy,
  createdAt: row.createdAt,
  sentAt: row.sentAt,
});

export const nukoBotCheckBackAction = Effect.fn("Nuko.botCheckBack")(function* (
  input: typeof Parameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const checkBacks = yield* CheckBackService.CheckBackService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot can schedule check-backs.",
    });
  }
  const mapCheckBackError = (error: CheckBackService.CheckBackError) => invalid(error.message);

  if (input.action === "list") {
    const rows = yield* checkBacks
      .list(callerId, input.includeSettled === true)
      .pipe(Effect.mapError(mapCheckBackError));
    return { checkBacks: rows.map(toView) };
  }

  if (input.action === "cancel") {
    if (input.checkBackId === undefined || input.checkBackId.trim() === "") {
      return yield* invalid("cancel requires checkBackId.");
    }
    const result = yield* checkBacks
      .cancel(callerId, input.checkBackId)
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
      note: input.note,
      delayMinutes: input.delayMinutes,
      runAt: input.runAt,
      setBy: turn.byJulio ? "julio" : "bot",
    })
    .pipe(Effect.mapError(mapCheckBackError));
  return { checkBacks: result.checkBacks.map(toView), checkBackId: result.checkBackId };
});

export const nukoBotCheckBackHandler = McpToolAccess.actsAsCaller(nukoBotCheckBackAction);
