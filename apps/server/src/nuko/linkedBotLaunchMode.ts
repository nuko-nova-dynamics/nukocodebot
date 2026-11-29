import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";

/**
 * A launch a Bot forwarded over a full-access link, which only such a link marks with the Bot's
 * turn. Without a mode it starts at the highest one allowed here, as the Bot's local workers do,
 * not at the project's default; the ceiling already holds this server's policy, the link and the
 * Bot's own mode, and an inherited mode steps down to what the provider offers.
 */
export const nukoLinkedBotLaunch = (scope: McpInvocationScope): boolean =>
  scope.client?.linked === true &&
  scope.client.access === "full-access" &&
  scope.client.senderThread?.nukoBotTurnNote !== undefined;
