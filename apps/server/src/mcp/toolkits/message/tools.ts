import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { SEND_TO_USER_MAX_LENGTH, SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { NukoPush } from "../../../nuko/push/service.ts"; // nuko:
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// Claude 5.1+ returns text written before a tool call only as a short summary; tool input arrives intact.
// It affects only the caller's thread, so read-only sandboxes and plan mode may use it.
const SendToUserTool = Tool.make(SEND_TO_USER_TOOL_NAME, {
  description:
    "Show the user a Markdown message in this thread, exactly as written, before your turn ends. Use it for content the user must read in full mid-turn, such as a draft, a code block, or what a question you are about to ask refers to. Don't repeat it in your reply.",
  parameters: Schema.Struct({
    message: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SEND_TO_USER_MAX_LENGTH),
    ).annotate({ description: "Markdown, shown verbatim." }),
    urgent: Schema.optional(Schema.Boolean).annotate({
      description:
        "true only when the user must act on it now. From a Bot, it alerts their phone as Time Sensitive.",
    }),
    // nuko:
    listOnly: Schema.optional(Schema.Boolean).annotate({
      description: "From a Bot, true lists it without a notification.",
    }),
  }),
  success: Schema.Struct({
    sentMessage: Schema.String,
    message: Schema.String,
    urgent: Schema.optional(Schema.Literal(true)),
    pushed: Schema.optional(Schema.Literal(true)), // nuko: APNs took the urgent alert in this call
    listOnly: Schema.optional(Schema.Literal(true)), // nuko:
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    NukoPush, // nuko: urgent sends deliver and page during the call
    ServerSettings.ServerSettingsService,
    HttpClient.HttpClient,
  ],
})
  .annotate(Tool.Title, "Send a message to the user")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  // Claude Code defers MCP tools behind ToolSearch; Anthropic says to declare this from the first request.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const MessageToolkit = Toolkit.make(SendToUserTool);
