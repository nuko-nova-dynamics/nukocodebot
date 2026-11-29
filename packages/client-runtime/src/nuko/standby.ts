import {
  type EnvironmentId,
  NUKO_STANDBY_WS_METHODS,
  type PeerLinkSummary,
  type StandbySetInput,
  type StandbyStatus,
  type ThreadId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";
import { peerLinkHealth } from "../state/peerLinks.ts";

/**
 * A bot's standby on its home environment: read it, and set or remove it. The standby is a linked
 * peer; setting one asks the server to check it, and the answer's `reason` says why it is not ready.
 */
export function createStandbyEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const status = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:nuko:standby:status",
    tag: NUKO_STANDBY_WS_METHODS.standbyGet,
    // Readiness and the last copy time change on the server's schedule, not on a push.
    staleTimeMs: 10_000,
    refreshIntervalMs: 30_000,
  });
  return {
    status,
    set: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:standby:set",
      tag: NUKO_STANDBY_WS_METHODS.standbySet,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.botThreadId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() =>
          registry.refresh(status({ environmentId, input: { botThreadId: input.botThreadId } })),
        ),
    }),
  };
}

/** A linked machine Julio can pick as a standby. */
export interface StandbyCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/**
 * The linked machines that answer now, by name. An unreachable or expired link cannot be chosen;
 * the server still checks the rest (service, model, memory) and says what is missing.
 */
export function standbyCandidates(
  links: ReadonlyArray<PeerLinkSummary>,
  now: DateTime.Utc,
): ReadonlyArray<StandbyCandidate> {
  return links
    .filter((link) => peerLinkHealth(link, now).kind === "reachable")
    .map((link) => ({ environmentId: link.environmentId, label: link.label }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

/** The standby's name from the links, or its id when no link names it. */
export function standbyName(
  standbyEnvironmentId: EnvironmentId,
  links: ReadonlyArray<Pick<PeerLinkSummary, "environmentId" | "label">>,
): string {
  return (
    links.find((link) => link.environmentId === standbyEnvironmentId)?.label ?? standbyEnvironmentId
  );
}

/** Home's name: the connection's own label, else its id. */
export function homeName(
  homeEnvironmentId: EnvironmentId,
  label: string | null | undefined,
): string {
  const trimmed = label?.trim();
  return trimmed === undefined || trimmed === "" ? homeEnvironmentId : trimmed;
}

/** The status line for a standby; `none` means no standby is chosen. */
export function standbyStatusLabel(
  status: StandbyStatus["status"],
  resolve: MFunctionType = mFallback,
): string {
  switch (status) {
    case "none":
      return resolve(msg("No standby"));
    case "ready":
      return resolve(msg("Standby ready"));
    case "not-ready":
      return resolve(msg("Standby not ready"));
  }
}

/**
 * The input to choose `standbyEnvironmentId`. Only a set carries the confirmation that the
 * standby's Nuko runs as an installed service; removing a standby carries none.
 */
export function standbySetInput(input: {
  readonly botThreadId: ThreadId;
  readonly standbyEnvironmentId: EnvironmentId | null;
  readonly serviceInstalled: boolean;
}): StandbySetInput {
  return input.standbyEnvironmentId === null
    ? { botThreadId: input.botThreadId, standbyEnvironmentId: null }
    : {
        botThreadId: input.botThreadId,
        standbyEnvironmentId: input.standbyEnvironmentId,
        serviceInstalled: input.serviceInstalled,
      };
}
