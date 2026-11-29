import {
  NUKO_STANDBY_CHAT_WS_METHODS,
  type StandbyEnrollment,
  type StandbyEnrollmentDecision,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";

/**
 * The bots whose home chose this machine as their standby, and the owner's answer to each. The
 * list is the standby's own: ask it only on a machine whose session can decide.
 */
export function createStandbyEnrollmentEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:nuko:standby-enrollments:list",
    tag: NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentsList,
    staleTimeMs: 10_000,
    refreshIntervalMs: 30_000,
  });
  return {
    list,
    decide: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:standby-enrollments:decide",
      tag: NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentDecide,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.enrollmentId]),
      },
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
    }),
  };
}

export type EnrollmentAction = "approve" | "decline" | "revoke";

/**
 * What the owner can do with an entry. A declined one can be approved later, and an approved one
 * can be revoked; both go through the same decision with `approved` set either way.
 */
export function enrollmentActions(
  status: StandbyEnrollment["status"],
): ReadonlyArray<EnrollmentAction> {
  switch (status) {
    case "pending":
      return ["approve", "decline"];
    case "approved":
      return ["revoke"];
    case "declined":
      return ["approve"];
  }
}

export function enrollmentDecision(
  enrollment: Pick<StandbyEnrollment, "homeEnvironmentId" | "botThreadId" | "enrollmentId">,
  action: EnrollmentAction,
): StandbyEnrollmentDecision {
  return {
    homeEnvironmentId: enrollment.homeEnvironmentId,
    botThreadId: enrollment.botThreadId,
    enrollmentId: enrollment.enrollmentId,
    approved: action === "approve",
  };
}

const STATUS_ORDER: Record<StandbyEnrollment["status"], number> = {
  pending: 0,
  approved: 1,
  declined: 2,
};

/** Requests waiting for an answer first, then by bot name. */
export function sortEnrollments(
  enrollments: ReadonlyArray<StandbyEnrollment>,
): ReadonlyArray<StandbyEnrollment> {
  return [...enrollments].sort(
    (left, right) =>
      STATUS_ORDER[left.status] - STATUS_ORDER[right.status] ||
      left.name.localeCompare(right.name) ||
      left.enrollmentId.localeCompare(right.enrollmentId),
  );
}

export function enrollmentStatusLabel(
  status: StandbyEnrollment["status"],
  resolve: MFunctionType = mFallback,
): string {
  switch (status) {
    case "pending":
      return resolve(msg("Waiting for your approval"));
    case "approved":
      return resolve(msg("Approved"));
    case "declined":
      return resolve(msg("Declined"));
  }
}

export function enrollmentActionLabel(
  action: EnrollmentAction,
  resolve: MFunctionType = mFallback,
): string {
  switch (action) {
    case "approve":
      return resolve(msg("Approve"));
    case "decline":
      return resolve(msg("Decline"));
    case "revoke":
      return resolve(msg("Revoke"));
  }
}
