import {
  NukoBotTitle,
  type OrchestrationV2ConversationMessage,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

const Section = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));

const BotCreateParameters = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)).annotate({
    description: "The name Julio gave it.",
  }),
  title: Schema.optional(NukoBotTitle.annotate({ description: "The title Julio gave it." })),
  job: Section(4_000).annotate({ description: "What it looks after and does." }),
  mustNot: Section(4_000).annotate({ description: "What it must not do." }),
  tools: Section(2_000).annotate({ description: "The tools and access it needs." }),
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
    "Create a new Bot that reports to you, in a turn Julio's own message started, after he said yes to its job. It starts with your model and these instructions.",
  parameters: BotCreateParameters,
  success: Schema.Struct({ threadId: ThreadId }),
})
  .annotate(Tool.Title, "Create a Bot")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/**
 * Julio typed it: not a wake, a scheduled task, a message from another thread or machine, or one
 * the server wrote in his name, such as a new Bot's first message (`creationSource: "server"`).
 */
export const nukoIsJulioMessage = (
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "scheduledTaskId" | "senderThreadId" | "linkedSender"
  >,
): boolean =>
  message.createdBy === "user" &&
  message.creationSource !== "server" &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined;

const notFromJulio = failure(
  "Only a turn Julio's own message started can create a Bot. Ask Julio in your reply, and create it when he says yes.",
);

export const nukoBotCreateHandler = McpToolAccess.actsAsCaller(
  (input: typeof BotCreateParameters.Type) =>
    Effect.gen(function* () {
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
      if (caller.activeRunId === null) return yield* notFromJulio;
      const { messages } = yield* threads
        .getThreadRecords(callerId, ["messages"], {
          messageRunIds: [caller.activeRunId],
          messageRoles: ["user"],
        })
        .pipe(Effect.mapError(unreadable));
      if (messages.length === 0 || !messages.every(nukoIsJulioMessage)) {
        return yield* notFromJulio;
      }
      const instructions = [
        input.job.trim(),
        `Must not:\n${input.mustNot.trim()}`,
        `Tools it needs:\n${input.tools.trim()}`,
      ].join("\n\n");
      return yield* bots
        .create({
          title: input.name,
          instructions,
          modelSelection: caller.modelSelection,
          nukoChain: {
            reportsTo: callerId,
            ...(input.title === undefined ? {} : { title: input.title }),
          },
        })
        .pipe(Effect.mapError((error) => failure(error.message)));
    }),
);
