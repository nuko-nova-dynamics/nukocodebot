import { clientModeCeiling, type McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { nukoLinkedBotLaunch } from "./linkedBotLaunchMode.ts";

/** What a Bot's forwarded call asks the receiving server for, as its refusals name it. */
export interface LinkedBotAction {
  readonly subject: string;
  readonly doing: string;
}

export const LINKED_COMMAND: LinkedBotAction = {
  subject: "A linked command",
  doing: "run linked commands",
};

export const LINKED_FILE_READ: LinkedBotAction = {
  subject: "Reading files on a linked machine",
  doing: "read files on a linked machine",
};

export const LINKED_FILE_WRITE: LinkedBotAction = {
  subject: "Writing files on a linked machine",
  doing: "write files on a linked machine",
};

export const LINKED_MCP: LinkedBotAction = {
  subject: "Reaching MCP servers on a linked machine",
  doing: "reach MCP servers on a linked machine",
};

/**
 * Why the receiving server refuses a Bot's forwarded call, or undefined when it may run. With
 * `from: "thread"` any thread's forwarded call qualifies, not only a Bot's turn.
 */
export function linkedBotCallRefusal(
  scope: McpInvocationScope,
  action: LinkedBotAction,
  from: "bot" | "thread" = "bot",
) {
  const client = scope.client;
  if (client?.linked !== true || client.access !== "full-access") {
    return `${action.subject} requires a full-access link.`;
  }
  if (
    scope.thread !== undefined ||
    client.peerEnvironmentId === undefined ||
    client.senderThread?.environmentId !== client.peerEnvironmentId ||
    (from === "bot" && !nukoLinkedBotLaunch(scope))
  ) {
    return `${action.subject} requires a forwarded ${from === "bot" ? "Bot" : "thread"} call.`;
  }
  const mode = clientModeCeiling(client);
  if (
    mode.runtimeMode !== "full-access" ||
    mode.interactionMode !== "default" ||
    (scope.runtimeModeCeiling !== undefined && scope.runtimeModeCeiling !== "full-access")
  ) {
    return from === "bot"
      ? `This Bot cannot ${action.doing} at its current mode. Start a worker thread instead.`
      : `This thread cannot ${action.doing} at its current mode. Use a thread at full access.`;
  }
  return undefined;
}
