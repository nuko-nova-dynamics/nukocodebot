import { clientModeCeiling, type McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { nukoLinkedBotLaunch } from "./linkedBotLaunchMode.ts";

export function linkedCommandRefusal(scope: McpInvocationScope) {
  const client = scope.client;
  if (client?.linked !== true || client.access !== "full-access") {
    return "A linked command requires a full-access link.";
  }
  if (
    scope.thread !== undefined ||
    client.peerEnvironmentId === undefined ||
    client.senderThread?.environmentId !== client.peerEnvironmentId ||
    !nukoLinkedBotLaunch(scope)
  ) {
    return "A linked command requires a forwarded Bot call.";
  }
  const mode = clientModeCeiling(client);
  if (
    mode.runtimeMode !== "full-access" ||
    mode.interactionMode !== "default" ||
    (scope.runtimeModeCeiling !== undefined && scope.runtimeModeCeiling !== "full-access")
  ) {
    return "This Bot cannot run linked commands at its current mode. Start a worker thread instead.";
  }
  return undefined;
}
