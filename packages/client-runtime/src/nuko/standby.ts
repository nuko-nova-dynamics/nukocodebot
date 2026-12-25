import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  NUKO_STANDBY_WS_METHODS,
  type StandbyApproval,
  type StandbySetInput,
  type StandbyStatus,
} from "@t3tools/contracts/nuko/standby";
import type { StandbyEnrollment } from "@t3tools/contracts/nuko/standbyChat";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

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
  /** The machine chips on a Bot's Skills & tools, which name its standby. */
  toolMachines: (key: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadId: ThreadId };
  }) => Atom.Atom<unknown>,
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
        Effect.sync(() => {
          registry.refresh(status({ environmentId, input: { botThreadId: input.botThreadId } }));
          registry.refresh(toolMachines({ environmentId, input: { threadId: input.botThreadId } }));
        }),
    }),
  };
}

/**
 * Changes when home learns its standby acknowledged a new copy of the Bot, or a new decision or
 * enrollment there, so an answer the standby gave about the earlier copy is asked again. Null
 * before home has said.
 */
export function standbyCopyKey(status: StandbyStatus | null): string | null {
  if (status === null) return null;
  return JSON.stringify([
    status.enrollmentId ?? null,
    status.lastCopiedAt,
    status.approval ?? null,
  ]);
}

/** Changes when home names another standby or enrollment. Null before home has said. */
export function standbyLinkKey(status: StandbyStatus | null): string | null {
  if (status === null) return null;
  return JSON.stringify([status.standbyEnvironmentId, status.enrollmentId ?? null]);
}

/**
 * The machine chips to show for home's current standby. The chips are cached longer than the
 * status, so a standby removed or replaced from another device drops out on the first render.
 */
export function standbyToolMachines<T extends { readonly environmentId: EnvironmentId }>(
  machines: ReadonlyArray<T>,
  status: Pick<StandbyStatus, "standbyEnvironmentId"> | null,
): ReadonlyArray<T> {
  if (status === null) return machines;
  const shown = machines.filter((entry) => entry.environmentId === status.standbyEnvironmentId);
  return shown.length === machines.length ? machines : shown;
}

/**
 * Home's current standby when the cached machine chips lack it, as when another device just chose
 * it, so the chips are read again. Null when they have it or home names none.
 */
export function standbyMissingMachine(
  machines: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  status: Pick<StandbyStatus, "standbyEnvironmentId"> | null,
): EnvironmentId | null {
  const standby = status?.standbyEnvironmentId ?? null;
  if (standby === null) return null;
  return machines.some((entry) => entry.environmentId === standby) ? null : standby;
}

/** A linked machine the owner can pick as a standby. */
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
export function standbyStatusLabel(status: StandbyStatus["status"], resolve: M = mSource): string {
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
 * How long an approval home heard stays recent enough to call the standby ready. Home asks the
 * standby about once a minute; past this, the line says the approval is only the last one known.
 */
const standbyApprovalFreshMs = 3 * 60_000;

/** What a client signed in to the standby reads there itself. */
export interface StandbyOwnView {
  /** The standby's request for the enrollment home reports, matched by its id. */
  readonly request: Pick<StandbyEnrollment, "status" | "decidedAt"> | undefined;
  /** Linked environments is on there; the standby refuses every approval while it is off. */
  readonly linksEnabled: boolean;
  /** The session there may change its settings, so it may answer the request. */
  readonly canDecide: boolean;
}

/**
 * The standby's own request for the enrollment home reports. A Bot whose standby was removed and
 * chosen again has a new enrollment; the old one's answer must never stand in for it, so a home
 * that does not name its enrollment matches nothing.
 */
export function standbyOwnRequest<T extends Pick<StandbyEnrollment, "enrollmentId">>(
  enrollments: ReadonlyArray<T>,
  enrollmentId: string | undefined,
): T | undefined {
  if (enrollmentId === undefined) return undefined;
  return enrollments.find((entry) => entry.enrollmentId === enrollmentId);
}

/** What to offer while the standby waits: a button, a setting to turn on, or where to go. */
export type StandbyApprovalPrompt = "approve" | "enable-links" | "hint";

/** The status line under Standby, and what to offer when the standby still waits for approval. */
export interface StandbyStatusLine {
  readonly label: string;
  readonly ready: boolean;
  readonly approval: StandbyApproval | null;
  readonly prompt: StandbyApprovalPrompt | null;
  /** Words for `enable-links` and `hint`; the client labels its own Approve button. */
  readonly promptText: string | null;
  /** When home last heard the approval shown, if the line rests on what home heard. */
  readonly checkedAt: string | null;
}

const timeOf = (iso: string | null | undefined) => {
  if (iso === null || iso === undefined) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

/**
 * "Standby ready" needs a current copy and a recent approval. Home's answer and the standby's own
 * (`own`) are stamped with when they were true, and the newer wins, so a cached answer never hides
 * a later revocation. A failing copy comes ahead of any approval prompt.
 */
export function standbyStatusLine(
  input: {
    readonly status: Pick<
      StandbyStatus,
      "status" | "reason" | "approval" | "approvalCheckedAt" | "copyReady"
    >;
    readonly standbyName: string;
    readonly own?: StandbyOwnView | undefined;
    readonly now: number;
  },
  resolve: M = mSource,
): StandbyStatusLine {
  const { status, reason, approval: reported, approvalCheckedAt } = input.status;
  const name = input.standbyName;
  const own = input.own;
  // An older home sends no `copyReady`: then a current copy waiting for approval reads not-ready
  // with no reason, and an older one sends no approval at all.
  const copyReady =
    input.status.copyReady ??
    (reason === null &&
      (status === "ready" ||
        (status === "not-ready" && (reported === "pending" || reported === "declined"))));
  const reportedAt = timeOf(approvalCheckedAt);
  const live = own?.request;
  const liveAt = timeOf(live?.decidedAt);
  const liveWins =
    live !== undefined &&
    (reported === undefined || reportedAt === null || (liveAt !== null && liveAt > reportedAt));
  const approval = liveWins ? live.status : (reported ?? null);
  const checkedAt = liveWins || reported === undefined ? null : (approvalCheckedAt ?? null);
  const recent =
    liveWins || (reportedAt !== null && input.now - reportedAt <= standbyApprovalFreshMs);

  const waiting = approval === "pending" || approval === "declined";
  const prompt: StandbyApprovalPrompt | null = !waiting
    ? null
    : own?.canDecide === true && live !== undefined
      ? own.linksEnabled
        ? "approve"
        : "enable-links"
      : "hint";
  const promptText =
    prompt === "hint"
      ? resolve(msg`Approve it in Settings, Environments on ${{ name }}.`)
      : prompt === "enable-links"
        ? resolve(msg`Turn on Linked environments on ${{ name }} to approve it.`)
        : null;
  const line = (label: string, ready = false): StandbyStatusLine => ({
    label,
    ready,
    approval,
    prompt,
    promptText,
    checkedAt,
  });

  if (status === "none") return line(standbyStatusLabel("none", resolve));
  if (reason !== null) return line(standbyStatusLabel("not-ready", resolve));
  if (approval === "pending") return line(resolve(msg`Waiting for approval on ${{ name }}`));
  if (approval === "declined") return line(resolve(msg`Declined on ${{ name }}`));
  if (!copyReady) return line(standbyStatusLabel("not-ready", resolve));
  if (approval === "approved")
    return recent
      ? line(standbyStatusLabel("ready", resolve), true)
      : line(resolve(msg`Approved on ${{ name }} when last checked`));
  return line(resolve(msg`Copy ready, approval on ${{ name }} unknown`));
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
