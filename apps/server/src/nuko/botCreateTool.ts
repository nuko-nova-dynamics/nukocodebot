import { ProjectId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { NukoBotTitle } from "@t3tools/contracts/nuko";
import { NukoBotToolCheck } from "@t3tools/contracts/nuko/botTools";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoCheckProjectExists } from "./botProjectsTool.ts";
import {
  NukoBotToolNamesParameters,
  nukoCheckToolProjects,
  nukoNoteMovedChecks,
  nukoRefuseHomeSkillClash,
  nukoToolNamesFromParameters,
} from "./botTools/tool.ts";
import { nukoPlaceToolNames } from "./botTools/place.ts";
import { NukoBotToolsService } from "./botTools/tag.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";
import { nukoNeedsOwnersTurn } from "./answersOwnTurn.ts";
import { nukoCallerTurn } from "./callerTurn.ts";
import { renderOwnerText } from "./owner.ts";

const Section = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));

const BotCreateParameters = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)).annotate({
    description: "The name {{owner}} gave it.",
  }),
  title: Schema.optional(NukoBotTitle.annotate({ description: "The title {{owner}} gave it." })),
  job: Section(4_000).annotate({ description: "What it looks after and does." }),
  mustNot: Section(4_000).annotate({ description: "What it must not do." }),
  tools: Section(2_000).annotate({ description: "The tools and access it needs." }),
  homeProjectId: Schema.optional(
    ProjectId.annotate({
      description:
        "Only when {{owner}} gave it one: a project on this machine, from t3_project_list, that it runs in and reads. Omit for a scratch folder.",
    }),
  ),
  ...NukoBotToolNamesParameters,
});

/** Listed to Bots only, like upstream's t3_bot_ tools. */
export const NukoBotCreate = Tool.make("t3_bot_create", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Create a new Bot that reports to you, in a turn {{owner's}} own message started, after {{they}} said yes to its job. It starts with your model and these instructions, and with its home project's skills. A name not under the from you gave is saved from the one other place that has it. The result lists its skills and tools with the status its page shows; fix what you can with t3_bot_tools_update and its botThreadId, and tell {{owner}} which ones need {{them}}. Checks marked homeProject follow the project and need nothing from {{them}}, so leave them out of your reply.",
  parameters: BotCreateParameters,
  success: Schema.Struct({
    threadId: ThreadId,
    /** As the new Bot's page shows them on this machine; absent when the check failed. */
    checks: Schema.optional(Schema.Array(NukoBotToolCheck)),
    /** Its home project's MCP servers: it gets one only when the owner adds it on its page. */
    offered: Schema.optional(Schema.Array(Schema.String)),
  }),
})
  .annotate(Tool.Title, "Create a Bot")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export { nukoIsOwnerMessage };

const notFromOwner = (...caller: readonly [...Parameters<typeof nukoCallerTurn>]) =>
  nukoNeedsOwnersTurn(
    ...caller,
    renderOwnerText(
      "Only a turn {{owner's}} own message started can create a Bot. Ask {{owner}} in your reply, and create it when {{they}} {{verb:says|say}} yes.",
    ),
  ).pipe(Effect.flatMap(failure));

export const nukoBotCreateAction = Effect.fn("Nuko.botCreate")(function* (
  input: typeof BotCreateParameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot can create a Bot.",
    });
  }
  const unreadable = () => failure("Your thread could not be read.");
  const caller = yield* threads.getThreadShell(callerId).pipe(Effect.mapError(unreadable));
  if (caller === null) return yield* unreadable();
  if (!(yield* nukoCallerTurn(threads, callerId)).byOwner)
    return yield* notFromOwner(threads, callerId);
  const homeProject =
    input.homeProjectId === undefined
      ? undefined
      : { environmentId: scope.environmentId, projectId: input.homeProjectId };
  if (homeProject !== undefined) yield* nukoCheckProjectExists(scope, homeProject);
  const placed = yield* nukoPlaceToolNames(
    yield* nukoToolNamesFromParameters(scope, input),
    { modelSelection: caller.modelSelection, homeProject },
    homeProject,
  );
  const toolNames = placed.tools;
  yield* nukoCheckToolProjects(scope, toolNames);
  yield* nukoRefuseHomeSkillClash(scope, homeProject, undefined, toolNames);
  const instructions = [
    input.job.trim(),
    `Must not:\n${input.mustNot.trim()}`,
    `Tools it needs:\n${input.tools.trim()}`,
  ].join("\n\n");
  const created = yield* bots
    .create({
      title: input.name,
      instructions,
      modelSelection: caller.modelSelection,
      nukoChain: {
        named: true,
        reportsTo: callerId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(homeProject === undefined ? {} : { homeProject }),
        ...(Object.keys(toolNames).length === 0 ? {} : { tools: toolNames }),
      },
    })
    .pipe(Effect.mapError((error) => failure(error.message)));
  // The page's own check, so what the owner hears is what the new Bot gets.
  const service = yield* Effect.serviceOption(NukoBotToolsService);
  const inspection = Option.isNone(service)
    ? Option.none()
    : yield* service.value.inspect({ threadId: created.threadId }).pipe(Effect.option);
  const offered = Option.isNone(inspection)
    ? []
    : (inspection.value.offered ?? []).map((choice) => choice.name);
  return {
    threadId: created.threadId,
    ...(Option.isNone(inspection)
      ? {}
      : { checks: nukoNoteMovedChecks(inspection.value.checks, placed.moved) }),
    ...(offered.length === 0 ? {} : { offered }),
  };
});

export const nukoBotCreateHandler = McpToolAccess.actsAsCaller(nukoBotCreateAction);
