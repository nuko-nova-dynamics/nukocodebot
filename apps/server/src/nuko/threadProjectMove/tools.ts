import {
  ThreadMoveToProjectInput,
  ThreadMoveToProjectResult,
} from "@t3tools/contracts/nuko/threadMove";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";

const ThreadMoveTool = Tool.make("t3_thread_move", {
  description:
    "Move a thread, with its subagents and side chats, to project `projectId` on the same server; or pass `fromProjectId` to move every thread of that project. Folders, branches and history stay. `archive: true` also archives them. An emptied project then deletes without `force`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ThreadMoveToProjectInput.fields,
  }),
  success: ThreadMoveToProjectResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ScheduledTaskService.ScheduledTaskService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Move threads to another project")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

export const ThreadMoveToolkit = Toolkit.make(ThreadMoveTool);
