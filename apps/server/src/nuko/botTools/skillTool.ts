import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { NukoBotToolsService } from "./tag.ts";

const SkillParameters = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)).annotate({
    description: "The skill's name, as your turn lists it or {{owner}} names it.",
  }),
});

/** Listed to Bots only, like upstream's t3_bot_ tools. */
export const NukoBotSkill = Tool.make("t3_bot_skill", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, BotService.BotService],
  description:
    'Load one of your skills that your provider does not load itself (your turn lists them under "Your skills, carried by Nuko"; {{owner}} may name others). Returns its SKILL.md text, the folder that holds its scripts and reference files, and some of their full paths. Follow the text; read more files from the folder when it says to.',
  parameters: SkillParameters,
  success: Schema.Struct({
    name: Schema.String,
    folder: Schema.String,
    text: Schema.String,
    files: Schema.Array(Schema.String),
    /** The SKILL.md was longer than Nuko returns; read the rest from the folder. */
    truncated: Schema.optional(Schema.Literal(true)),
  }),
})
  .annotate(Tool.Title, "Load a Bot's skill")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

export const nukoBotSkillHandler = McpToolAccess.readsAsCaller(
  (input: typeof SkillParameters.Type) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const bots = yield* BotService.BotService;
      const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
      if (callerId === undefined || !(yield* bots.isBot(callerId)))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a Bot has its own skills.",
        });
      const service = yield* Effect.serviceOption(NukoBotToolsService);
      if (Option.isNone(service))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This server can't look up a Bot's skills.",
        });
      return yield* service.value
        .loadSkill(callerId, input.name, scope.thread?.providerInstanceId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
    }),
);
