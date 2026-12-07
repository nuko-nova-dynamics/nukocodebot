import type { ExecutionEnvironmentDescriptor } from "../environment.ts";

/**
 * Upstream clients save every environment on their T3 Connect account unless the relay health
 * check reports a protocol they cannot use, so a Nuko host adds this to its answer's version.
 * See docs/nuko/t3-connect-mcp.md.
 */
export const NUKO_RELAY_PROTOCOL_VERSION_OFFSET = 1_000_000;

export function nukoRelayHealthDescriptor(
  descriptor: ExecutionEnvironmentDescriptor,
): ExecutionEnvironmentDescriptor {
  return {
    ...descriptor,
    orchestrationProtocolVersion:
      (descriptor.orchestrationProtocolVersion ?? 1) + NUKO_RELAY_PROTOCOL_VERSION_OFFSET,
  };
}
