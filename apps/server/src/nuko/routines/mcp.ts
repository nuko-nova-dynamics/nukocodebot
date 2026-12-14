import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { McpThreadCaller } from "../../mcp/McpInvocationContext.ts";
import { RoutineService } from "./RoutineService.ts";

/** The Bot's routine tools and their handlers, for the MCP server to register together. */
export { RoutineToolkit, RoutineToolCatalog } from "./tools.ts";
export { layer as routineToolHandlers } from "./handlers.ts";

/** Check each request so an opt-out or settlement takes effect on an open session. */
export const routineMemoryCheck = Effect.gen(function* () {
  const routines = yield* Effect.serviceOption(RoutineService);
  return (thread: McpThreadCaller | undefined) =>
    !thread || thread.bot || thread.subagent || Option.isNone(routines)
      ? Effect.undefined
      : routines.value.memoryOwner(thread.threadId);
});
