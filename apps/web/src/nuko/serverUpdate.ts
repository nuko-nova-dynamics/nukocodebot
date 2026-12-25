import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { msg, mSource } from "gt-react";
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

type NukoServerConfig = Pick<ServerConfig, "environment"> | null | undefined;

export type NukoServerUpdate =
  | { readonly status: "current" }
  | { readonly status: "behind"; readonly targetVersion: string }
  | { readonly status: "unknown"; readonly reason: string };

/** A Nuko server follows main's commits, not package versions: it is current when it runs the
 * commit it was sent or a tip it has confirmed. Undefined for servers without `nukoUpdate`. */
export function nukoServerUpdate(
  config: NukoServerConfig,
  resolve: MessageResolver = mSource,
  sentVersion?: string,
): NukoServerUpdate | undefined {
  const source = config?.environment.capabilities.nukoUpdate;
  if (!source) return undefined;
  if (source.installedCommit === sentVersion) return { status: "current" };
  if (!source.latestCommit) {
    return {
      status: "unknown",
      reason: resolve(
        msg({
          context: "why a server update was skipped: it does not know main's newest commit yet",
        })`has not checked for updates yet`,
      ),
    };
  }
  return source.installedCommit === source.latestCommit
    ? { status: "current" }
    : { status: "behind", targetVersion: source.latestCommit };
}

/** The target a failed Nuko update retries with: the server's own newest commit, or null while
 * its tip is unknown. Other servers keep their target. */
export function nukoRetryTarget<Target extends { readonly targetVersion: string }>(
  target: Target,
  config: NukoServerConfig,
): Target | null {
  const nuko = nukoServerUpdate(config);
  if (nuko === undefined) return target;
  return nuko.status === "behind" ? { ...target, targetVersion: nuko.targetVersion } : null;
}
