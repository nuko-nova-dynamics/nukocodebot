import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as HistorySearchService from "./HistorySearchService.ts";

const Parameters = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description: 'Words or "quoted phrases" to find in your past messages.',
  }),
  scope: Schema.optional(
    Schema.Literals(["this_bot", "own_threads"]).annotate({
      description:
        "this_bot (default): search only your main chat. own_threads: also include your own worker and routine threads (never other Bots).",
    }),
  ),
  role: Schema.optional(
    Schema.Literals(["all", "owner", "assistant"]).annotate({
      description: "Filter by speaker (default: all).",
    }),
  ),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })).annotate({
      description: "Maximum hits to return (1-20, default 8).",
    }),
  ),
});

export const NukoBotHistorySearch = Tool.make("t3_bot_history_search", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    HistorySearchService.BotHistorySearchService,
  ],
  description:
    'Zero-LLM local full-text search over your own stored chat history in SQLite (works even when external memory engines are offline or missed an exact quote, identifier, or decision). Supports words and "quoted phrases", ranks {{owner}}\'s and your interactive turns above automated routine/wake turns, masks secrets before matching, and caps returned snippets at 2,000 characters total.',
  parameters: Parameters,
  success: Schema.Struct({
    hits: Schema.Array(HistorySearchService.HistoryHit),
    truncated: Schema.Boolean,
  }),
})
  .annotate(Tool.Title, "Search local chat history")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const nukoBotHistorySearchAction = Effect.fn("Nuko.botHistorySearch")(function* (
  input: typeof Parameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const history = yield* HistorySearchService.BotHistorySearchService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot can search its chat history.",
    });
  }
  return yield* history
    .search({
      botThreadId: callerId,
      query: input.query,
      scope: input.scope,
      role: input.role,
      limit: input.limit,
    })
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: error.message,
          }),
      ),
    );
});

// One read snapshot per search holds a SQLite reader, so it shares the history read limit.
export const nukoBotHistorySearchHandler = McpToolAccess.readsHistoryAsCaller(
  nukoBotHistorySearchAction,
);
