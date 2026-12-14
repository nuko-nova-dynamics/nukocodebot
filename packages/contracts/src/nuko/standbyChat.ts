import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { EnvironmentId, IsoDateTime, MessageId, ThreadId } from "../baseSchemas.ts";
import { StandbyError } from "./standby.ts";

export const StandbyBotRef = Schema.Struct({
  homeEnvironmentId: EnvironmentId,
  botThreadId: ThreadId,
});
export type StandbyBotRef = typeof StandbyBotRef.Type;

export const StandbyChatCopy = Schema.Struct({
  ...StandbyBotRef.fields,
  standbyEnvironmentId: EnvironmentId,
  name: Schema.String,
});
export type StandbyChatCopy = typeof StandbyChatCopy.Type;

export const maxStandbyFailureReasonLength = 240;

export const StandbyExchange = Schema.Struct({
  messageId: MessageId,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000)),
  receivedAt: IsoDateTime,
  reply: Schema.NullOr(Schema.String.check(Schema.isMaxLength(32_000))),
  status: Schema.Literals(["pending", "answered", "interrupted", "failed"]),
  memoryUnavailable: Schema.Boolean,
  failureReason: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(maxStandbyFailureReasonLength)),
  ),
});
export type StandbyExchange = typeof StandbyExchange.Type;

const StandbyReturned = Schema.Struct({
  messageId: MessageId,
  status: Schema.Literal("returned"),
});
const StandbyChatSendResult = Schema.Union([StandbyExchange, StandbyReturned]);
export type StandbyChatSendResult = typeof StandbyChatSendResult.Type;

export const StandbyHandBack = Schema.Struct({
  handBackId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  standbyEnvironmentId: EnvironmentId,
  homeRevision: Schema.Int.check(Schema.isGreaterThan(0)),
  summary: Schema.String.check(Schema.isMaxLength(8_000)),
  exchanges: Schema.Array(StandbyExchange),
});
export type StandbyHandBack = typeof StandbyHandBack.Type;

export const StandbyChatGetInput = StandbyBotRef;
export type StandbyChatGetInput = typeof StandbyChatGetInput.Type;

export const StandbyChatSendInput = Schema.Struct({
  ...StandbyBotRef.fields,
  messageId: StandbyExchange.fields.messageId,
  text: StandbyExchange.fields.text,
});
export type StandbyChatSendInput = typeof StandbyChatSendInput.Type;

export const StandbyChatView = Schema.Struct({
  ...StandbyBotRef.fields,
  state: Schema.Literals(["home", "waiting", "ready", "serving", "returning", "unavailable"]),
  reason: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
  exchanges: Schema.Array(StandbyExchange),
});
export type StandbyChatView = typeof StandbyChatView.Type;

export const StandbyEnrollment = Schema.Struct({
  ...StandbyBotRef.fields,
  enrollmentId: Schema.String,
  name: Schema.String,
  homeLabel: Schema.String,
  status: Schema.Literals(["pending", "approved", "declined"]),
  // When the owner last decided; absent while pending and on older standbys.
  decidedAt: Schema.optionalKey(IsoDateTime),
});
export type StandbyEnrollment = typeof StandbyEnrollment.Type;

export const StandbyEnrollmentDecision = Schema.Struct({
  ...StandbyBotRef.fields,
  enrollmentId: Schema.String,
  approved: Schema.Boolean,
});
export type StandbyEnrollmentDecision = typeof StandbyEnrollmentDecision.Type;

export const NUKO_STANDBY_CHAT_WS_METHODS = {
  standbyChatList: "nuko.standby.chat.list",
  standbyChatGet: "nuko.standby.chat.get",
  standbyChatSend: "nuko.standby.chat.send",
  standbyEnrollmentsList: "nuko.standby.enrollments.list",
  standbyEnrollmentDecide: "nuko.standby.enrollments.decide",
} as const;

const error = Schema.Union([StandbyError, EnvironmentAuthorizationError]);

export const NUKO_STANDBY_CHAT_RPCS = [
  Rpc.make(NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentsList, {
    payload: Schema.Struct({}),
    success: Schema.Struct({ enrollments: Schema.Array(StandbyEnrollment) }),
    error,
  }),
  Rpc.make(NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentDecide, {
    payload: StandbyEnrollmentDecision,
    success: StandbyEnrollment,
    error,
  }),
  Rpc.make(NUKO_STANDBY_CHAT_WS_METHODS.standbyChatList, {
    payload: Schema.Struct({}),
    success: Schema.Struct({ copies: Schema.Array(StandbyChatCopy) }),
    error,
  }),
  Rpc.make(NUKO_STANDBY_CHAT_WS_METHODS.standbyChatGet, {
    payload: StandbyChatGetInput,
    success: StandbyChatView,
    error,
  }),
  Rpc.make(NUKO_STANDBY_CHAT_WS_METHODS.standbyChatSend, {
    payload: StandbyChatSendInput,
    success: StandbyChatSendResult,
    error,
  }),
] as const;

export const NUKO_STANDBY_CHAT_CLIENT_GUARDED_RPC_SCOPES = {
  [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatSend]: AuthOrchestrationOperateScope,
  [NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentDecide]: AuthSettingsWriteScope,
} as const;

export const NUKO_STANDBY_CHAT_RPC_SCOPES = {
  [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatList]: AuthOrchestrationReadScope,
  [NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentsList]: AuthSettingsWriteScope,
  [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatGet]: AuthOrchestrationReadScope,
  ...NUKO_STANDBY_CHAT_CLIENT_GUARDED_RPC_SCOPES,
} as const;

export const NUKO_STANDBY_CHAT_RPC_AGGREGATES = {
  [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatList]: "nukoStandbyChat",
  [NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentsList]: "nukoStandbyChat",
  [NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentDecide]: "nukoStandbyChat",
  [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatGet]: "nukoStandbyChat",
  [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatSend]: "nukoStandbyChat",
} as const;
