import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";

export const mcpFailure = (
  message: string,
  code: OrchestratorMcpFailure["code"] = "invalid_request",
) => new OrchestratorMcpFailure({ code, message });

const currentMcpScope = () => {
  const fiber = Fiber.getCurrent();
  return fiber
    ? Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext)
    : undefined;
};

/** Enabled for any thread (Bot or worker) or a linked server forwarding a call. */
export const enabledForThreadOrLinked = (): boolean => {
  const scope = currentMcpScope();
  return scope?.thread !== undefined || scope?.client?.linked === true;
};

/** Enabled for Bots or a linked server forwarding a Bot's call. */
export const enabledForBotOrLinked = (): boolean => {
  if (McpInvocationContext.hiddenFromNonBots()) return true;
  const scope = currentMcpScope();
  return scope?.thread === undefined && scope?.client?.linked === true;
};

/** Resolves the calling live Bot's thread id, rejecting non-Bots and subagents. */
export const requireBotCaller = Effect.fn("Nuko.requireBotCaller")(function* (
  deniedMessage: string,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* mcpFailure(deniedMessage, "capability_denied");
  }
  return { scope, bots, callerId } as const;
});

export const withOptionalService =
  <S, E>(service: Option.Option<S>, unavailable: E) =>
  <A, E2, R>(use: (svc: S) => Effect.Effect<A, E2, R>): Effect.Effect<A, E | E2, R> =>
    Option.match(service, {
      onNone: () => Effect.fail(unavailable),
      onSome: use,
    });
