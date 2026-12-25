import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { mcpFailure } from "../mcpHelpers.ts";
import { DEFAULT_LOOKBACK_DAYS, MAX_LOOKBACK_DAYS } from "./collector.ts";
import { AlreadyHandledCheckResult, runFleetAlreadyHandledCheck } from "./service.ts";

const AlreadyHandledParameters = Schema.Struct({
  topic: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)).annotate({
    description:
      "Short description of the task, email, issue, or request to check against recent {{owner}}-started threads across linked machines.",
  }),
  lookbackDays: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_LOOKBACK_DAYS })).annotate({
      description: `Days of recent activity to search (1-${MAX_LOOKBACK_DAYS}, default ${DEFAULT_LOOKBACK_DAYS}).`,
    }),
  ),
  mode: Schema.optional(
    Schema.Literals(["full", "code_only"]).annotate({
      description:
        '"full" (default) runs fast code scoring first and escalates only gray-zone matches to a cheap tool-free model; "code_only" skips any model call.',
    }),
  ),
  forceRefresh: Schema.optional(
    Schema.Boolean.annotate({
      description: "Bypass the 60-second snapshot cache and re-query linked machines now.",
    }),
  ),
});
export type NukoBotAlreadyHandledParameters = typeof AlreadyHandledParameters.Type;

/**
 * Bot-only tool: checks whether the owner already handled (or is currently handling) a topic in
 * their own Nuko, official T3, Codex, or Claude sessions across linked machines before starting
 * duplicate work or raising a card.
 */
export const NukoBotAlreadyHandled = Tool.make("t3_bot_already_handled", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, BotService.BotService],
  description:
    "Check cheaply whether {{owner}} already handled or is currently handling a topic in {{their}} own threads or CLI sessions across linked machines. Runs code-first BM25 scoring (<1 ms) and escalates only gray-zone matches to a cheap tool-free model. Never blocks silently.",
  parameters: AlreadyHandledParameters,
  success: AlreadyHandledCheckResult,
})
  .annotate(Tool.Title, "Check if topic was already handled")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

export const nukoBotAlreadyHandledAction = Effect.fn("Nuko.botAlreadyHandled")(function* (
  input: NukoBotAlreadyHandledParameters,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  if (
    scope.thread === undefined ||
    scope.thread.subagent === true ||
    !(yield* bots.isBot(scope.thread.threadId))
  ) {
    return yield* mcpFailure("Only a Bot may run t3_bot_already_handled.", "capability_denied");
  }
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sqlOpt)) {
    return yield* mcpFailure(
      "This server's thread database is unavailable.",
      "orchestration_error",
    );
  }
  return yield* runFleetAlreadyHandledCheck(sqlOpt.value, scope, {
    topic: input.topic,
    lookbackDays: input.lookbackDays,
    mode: input.mode,
    forceRefresh: input.forceRefresh,
  });
});

export const nukoBotAlreadyHandledHandler = McpToolAccess.readsHistoryAsCaller(
  nukoBotAlreadyHandledAction,
);
