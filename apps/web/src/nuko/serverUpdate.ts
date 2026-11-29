import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts";
import { msg } from "gt-react";
import type { MessageResolver } from "../i18n/messages";

export function nukoVersionMismatch(
  source: NonNullable<ExecutionEnvironmentCapabilities["nukoUpdate"]>,
  resolve: MessageResolver,
) {
  if (!source.latestCommit || source.installedCommit === source.latestCommit) return null;
  return {
    serverVersion: source.installedCommit.slice(0, 8),
    clientVersion: source.latestCommit,
    hint: resolve(msg("A Nuko update is available.")),
  };
}
