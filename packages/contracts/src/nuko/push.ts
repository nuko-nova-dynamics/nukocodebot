import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { ThreadId } from "../baseSchemas.ts";
import { NukoPushStatus } from "./pushStatus.ts";

export const NUKO_PUSH_WS_METHODS = {
  register: "nuko.push.register",
  unregister: "nuko.push.unregister",
  status: "nuko.push.status",
  setDesktopPresence: "nuko.push.setDesktopPresence",
} as const;

export const NukoDesktopPresenceClient = Schema.Literals(["desktop", "web"]);
export type NukoDesktopPresenceClient = typeof NukoDesktopPresenceClient.Type;

export const NukoDesktopPresenceInput = Schema.Struct({
  /** Bot thread actively viewed in a focused desktop/web window, or null when blurred/idle/left. */
  threadId: Schema.NullOr(ThreadId),
  client: NukoDesktopPresenceClient,
});
export type NukoDesktopPresenceInput = typeof NukoDesktopPresenceInput.Type;

export const NukoPushRegistration = Schema.Struct({
  token: Schema.RedactedFromValue(Schema.String),
  bundleId: Schema.String.check(Schema.isMaxLength(255)),
  environment: Schema.Literals(["sandbox", "production"]),
});
export type NukoPushRegistration = typeof NukoPushRegistration.Type;

export class NukoPushError extends Schema.TaggedError<NukoPushError>()("NukoPushError", {
  reason: Schema.Literals(["unavailable", "session", "app-mismatch", "invalid-token", "storage"]),
}) {}

const error = Schema.Union([NukoPushError, EnvironmentAuthorizationError]);
export const NUKO_PUSH_RPCS = [
  Rpc.make(NUKO_PUSH_WS_METHODS.register, {
    payload: NukoPushRegistration,
    success: NukoPushStatus,
    error,
  }),
  Rpc.make(NUKO_PUSH_WS_METHODS.unregister, { success: Schema.Void, error }),
  Rpc.make(NUKO_PUSH_WS_METHODS.status, { success: NukoPushStatus, error }),
  Rpc.make(NUKO_PUSH_WS_METHODS.setDesktopPresence, {
    payload: NukoDesktopPresenceInput,
    success: Schema.Void,
    error,
  }),
] as const;

export const NUKO_PUSH_CLIENT_GUARDED_RPC_SCOPES = {
  [NUKO_PUSH_WS_METHODS.register]: AuthOrchestrationReadScope,
  [NUKO_PUSH_WS_METHODS.unregister]: AuthOrchestrationReadScope,
  // Only operator sessions (never read-only/guest tokens) may suppress phone alert pushes.
  [NUKO_PUSH_WS_METHODS.setDesktopPresence]: AuthOrchestrationOperateScope,
} as const;

export const NUKO_PUSH_RPC_SCOPES = {
  ...NUKO_PUSH_CLIENT_GUARDED_RPC_SCOPES,
  [NUKO_PUSH_WS_METHODS.status]: AuthOrchestrationReadScope,
} as const;

export const NUKO_PUSH_RPC_AGGREGATES = {
  [NUKO_PUSH_WS_METHODS.register]: "nukoPush",
  [NUKO_PUSH_WS_METHODS.unregister]: "nukoPush",
  [NUKO_PUSH_WS_METHODS.status]: "nukoPush",
  [NUKO_PUSH_WS_METHODS.setDesktopPresence]: "nukoPush",
} as const;
