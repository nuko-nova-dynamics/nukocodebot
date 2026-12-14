import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { EnvironmentId, IsoDateTime, ThreadId } from "../baseSchemas.ts";

export const NUKO_STANDBY_WS_METHODS = {
  standbyGet: "nuko.standby.get",
  standbySet: "nuko.standby.set",
} as const;

export const StandbyGetInput = Schema.Struct({ botThreadId: ThreadId });
export type StandbyGetInput = typeof StandbyGetInput.Type;

export const StandbySetInput = Schema.Struct({
  botThreadId: ThreadId,
  standbyEnvironmentId: Schema.NullOr(EnvironmentId),
  serviceInstalled: Schema.optional(Schema.Boolean),
});
export type StandbySetInput = typeof StandbySetInput.Type;

/** The standby owner's answer to a Bot's request. A standby answers only for an approved one. */
export const StandbyApproval = Schema.Literals(["pending", "approved", "declined"]);
export type StandbyApproval = typeof StandbyApproval.Type;

export const StandbyStatus = Schema.Struct({
  homeEnvironmentId: EnvironmentId,
  standbyEnvironmentId: Schema.NullOr(EnvironmentId),
  status: Schema.Literals(["none", "ready", "not-ready"]),
  lastCopiedAt: Schema.NullOr(IsoDateTime),
  reason: Schema.NullOr(Schema.String),
  // What the standby last told home and when; absent when it has not said (an older standby).
  approval: Schema.optionalKey(StandbyApproval),
  approvalCheckedAt: Schema.optionalKey(IsoDateTime),
  // The request the approval belongs to, so a client matches the standby's own list by it.
  enrollmentId: Schema.optionalKey(Schema.String),
  // The standby acknowledged the current copy and home's last check of it succeeded.
  copyReady: Schema.optionalKey(Schema.Boolean),
});
export type StandbyStatus = typeof StandbyStatus.Type;

export class StandbyError extends Schema.TaggedError<StandbyError>()("StandbyError", {
  message: Schema.String,
}) {}

const error = Schema.Union([StandbyError, EnvironmentAuthorizationError]);

export const NUKO_STANDBY_RPCS = [
  Rpc.make(NUKO_STANDBY_WS_METHODS.standbyGet, {
    payload: StandbyGetInput,
    success: StandbyStatus,
    error,
  }),
  Rpc.make(NUKO_STANDBY_WS_METHODS.standbySet, {
    payload: StandbySetInput,
    success: StandbyStatus,
    error,
  }),
] as const;

export const NUKO_STANDBY_CLIENT_GUARDED_RPC_SCOPES = {
  [NUKO_STANDBY_WS_METHODS.standbySet]: AuthSettingsWriteScope,
} as const;

export const NUKO_STANDBY_RPC_SCOPES = {
  [NUKO_STANDBY_WS_METHODS.standbyGet]: AuthOrchestrationReadScope,
  ...NUKO_STANDBY_CLIENT_GUARDED_RPC_SCOPES,
} as const;

export const NUKO_STANDBY_RPC_AGGREGATES = {
  [NUKO_STANDBY_WS_METHODS.standbyGet]: "nukoStandby",
  [NUKO_STANDBY_WS_METHODS.standbySet]: "nukoStandby",
} as const;
