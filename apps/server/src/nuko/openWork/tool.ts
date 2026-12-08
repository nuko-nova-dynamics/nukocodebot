import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as OpenWork from "./OpenWorkService.ts";

const CloseParameters = Schema.Struct({
  id: TrimmedNonEmptyString.annotate({ description: "The item's id from t3_bot_memory_read." }),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
    description: "Why it needs no report, in one line.",
  }),
});

// The `t3_bot_` prefix lists it to Bots without a tool search, like upstream's Bot tools.
export const NukoBotOpenWorkClose = Tool.make("t3_bot_open_work_close", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Close one item of your open work (listed by t3_bot_memory_read) that needs no report to Julio, with the reason. Julio sees what you closed and why.",
  parameters: CloseParameters,
  success: Schema.Struct({ closed: Schema.Boolean }),
})
  .annotate(Tool.Title, "Close open work")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

export const nukoBotOpenWorkCloseHandler = McpToolAccess.actsAsCaller(
  ({ id, reason }: typeof CloseParameters.Type) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const bots = yield* BotService.BotService;
      const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
      if (callerId === undefined || !(yield* bots.isBot(callerId)))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a Bot has open work.",
        });
      const openWork = yield* Effect.serviceOption(OpenWork.OpenWork);
      if (Option.isNone(openWork))
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Open work is not available on this server.",
        });
      const closed = yield* openWork.value.close({ botThreadId: callerId, id, reason, by: "bot" });
      if (!closed)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `You have no open item "${id}". t3_bot_memory_read lists your open work.`,
        });
      return { closed };
    }),
);

const ReportedParameters = Schema.Struct({
  id: TrimmedNonEmptyString.annotate({ description: "The item's id from t3_bot_memory_read." }),
});

// The `t3_bot_` prefix lists it to Bots without a tool search, like upstream's Bot tools.
export const NukoBotOpenWorkReported = Tool.make("t3_bot_open_work_reported", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Mark one ended item of your open work as reported once Julio has its outcome from you (with send_to_user, or in your reply when he wrote to you), in this turn or an earlier one. Refused when nothing from you reached him since it ended.",
  parameters: ReportedParameters,
  success: Schema.Struct({ status: Schema.Literals(["reported", "pending"]) }),
})
  .annotate(Tool.Title, "Mark open work reported")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

export const nukoBotOpenWorkReportedHandler = McpToolAccess.actsAsCaller(
  ({ id }: typeof ReportedParameters.Type) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const bots = yield* BotService.BotService;
      const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
      if (callerId === undefined || !(yield* bots.isBot(callerId)))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a Bot has open work.",
        });
      const openWork = yield* Effect.serviceOption(OpenWork.OpenWork);
      if (Option.isNone(openWork))
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Open work is not available on this server.",
        });
      const result = yield* openWork.value.markReported({
        botThreadId: callerId,
        id,
        callerRun: scope.nukoCallerRun ?? null,
      });
      if ("refused" in result)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: result.refused,
        });
      return result;
    }),
);
