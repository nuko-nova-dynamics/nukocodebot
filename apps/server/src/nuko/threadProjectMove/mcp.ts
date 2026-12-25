import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { makeThreadProjectMove } from "./service.ts";
import { ThreadMoveToolkit } from "./tools.ts";

export { ThreadMoveToolkit };

export const threadMoveToolHandlers = McpToolAccess.toLayer(ThreadMoveToolkit, {
  // Changes which project holds threads, as t3_project_delete does, so the same caller bar.
  t3_thread_move: McpToolAccess.writesEnvironment((input) =>
    makeThreadProjectMove.pipe(
      Effect.flatMap(({ move }) => move(input)),
      Effect.mapError(
        (error) => new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
      ),
    ),
  ),
});
