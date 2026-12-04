import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoCallerTurn } from "../callerTurn.ts";
import {
  type BotWaitRecord,
  WAIT_DEFAULT_TTL_MINUTES,
  WAIT_MAX_TTL_MINUTES,
  WAIT_MIN_TTL_MINUTES,
  WaitCondition,
} from "./store.ts";
import * as WaitService from "./WaitService.ts";

const Parameters = Schema.Struct({
  action: Schema.Literals(["create", "list", "cancel"]),
  condition: Schema.optional(
    WaitCondition.annotate({
      description:
        "create: zero-LLM condition to watch (url_contains, url_missing, file_exists, file_missing, file_changed, process_running, process_gone, bot_idle).",
    }),
  ),
  label: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "create: short human-readable description of what you are waiting for.",
    }),
  ),
  onMatch: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
      description: "create: brief note reminding yourself what to do when the condition matches.",
    }),
  ),
  ttlMinutes: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({ minimum: WAIT_MIN_TTL_MINUTES, maximum: WAIT_MAX_TTL_MINUTES }),
    ).annotate({
      description: `create: how long to keep watching (${WAIT_MIN_TTL_MINUTES} to ${WAIT_MAX_TTL_MINUTES} minutes, default ${WAIT_DEFAULT_TTL_MINUTES}).`,
    }),
  ),
  notifyOnExpiry: Schema.optional(
    Schema.Boolean.annotate({
      description: "create: true to wake you if the wait expires without matching (default false).",
    }),
  ),
  waitId: Schema.optional(Schema.String.annotate({ description: "cancel: waitId from list." })),
  includeSettled: Schema.optional(
    Schema.Boolean.annotate({
      description: "list: include recent matched/expired/cancelled waits.",
    }),
  ),
});

const WaitView = Schema.Struct({
  waitId: Schema.String,
  label: Schema.String,
  onMatch: Schema.String,
  condition: WaitCondition,
  state: Schema.Literals(["armed", "matched", "expired", "cancelled"]),
  setBy: Schema.Literals(["julio", "bot"]),
  notifyOnExpiry: Schema.Boolean,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  lastCheckedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});

export const NukoBotWait = Tool.make("t3_bot_wait", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    WaitService.WaitService,
  ],
  description:
    "Set a one-shot zero-LLM condition wait that wakes you once the condition becomes true, without creating a recurring routine or burning tokens while waiting. Supports url_contains, url_missing (requires seeing the text first), file_exists, file_missing, file_changed, process_running, process_gone, and bot_idle (watches another Bot finish its active run). Up to 10 armed waits per Bot, TTL 1 minute to 7 days. Use t3_bot_check_back for a pure time delay instead.",
  parameters: Parameters,
  success: Schema.Struct({
    waits: Schema.Array(WaitView),
    waitId: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Wait for a condition")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const toView = (record: BotWaitRecord) => ({
  waitId: record.waitId,
  label: record.label,
  onMatch: record.onMatch,
  condition: record.condition,
  state: record.state,
  setBy: record.setBy,
  notifyOnExpiry: record.notifyOnExpiry,
  createdAt: record.createdAt,
  expiresAt: record.expiresAt,
  lastCheckedAt: record.lastCheckedAt,
  lastError: record.lastError,
});

export const nukoBotWaitAction = Effect.fn("Nuko.botWait")(function* (
  input: typeof Parameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const waits = yield* WaitService.WaitService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot can manage condition waits.",
    });
  }
  const mapWaitError = (error: WaitService.WaitError) => invalid(error.message);

  if (input.action === "list") {
    const rows = yield* waits
      .list(callerId, input.includeSettled === true)
      .pipe(Effect.mapError(mapWaitError));
    return { waits: rows.map(toView) };
  }

  if (input.action === "cancel") {
    if (input.waitId === undefined || input.waitId.trim() === "") {
      return yield* invalid("cancel requires waitId.");
    }
    const result = yield* waits.cancel(callerId, input.waitId).pipe(Effect.mapError(mapWaitError));
    return { waits: result.waits.map(toView), waitId: result.waitId };
  }

  if (input.condition === undefined || input.label === undefined || input.onMatch === undefined) {
    return yield* invalid("create requires condition, label, and onMatch.");
  }
  const turn = yield* nukoCallerTurn(threads, callerId);
  const result = yield* waits
    .create({
      botThreadId: callerId,
      condition: input.condition,
      label: input.label,
      onMatch: input.onMatch,
      setBy: turn.byJulio ? "julio" : "bot",
      ttlMinutes: input.ttlMinutes,
      notifyOnExpiry: input.notifyOnExpiry,
    })
    .pipe(Effect.mapError(mapWaitError));
  return { waits: result.waits.map(toView), waitId: result.waitId };
});

export const nukoBotWaitHandler = McpToolAccess.actsAsCaller(nukoBotWaitAction);
