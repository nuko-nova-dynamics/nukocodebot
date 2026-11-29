import {
  NUKO_STANDBY_WS_METHODS,
  NUKO_STANDBY_CHAT_WS_METHODS,
  type StandbyChatGetInput,
  type StandbyChatSendInput,
  type StandbyEnrollmentDecision,
  StandbyError,
  type StandbyGetInput,
  type StandbySetInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { StandbyService } from "./StandbyService.ts";

export const captureStandbyRpc = Effect.serviceOption(StandbyService).pipe(
  Effect.map((service) =>
    Option.match(service, {
      onNone: () => Layer.empty,
      onSome: (standby) => Layer.succeed(StandbyService, standby),
    }),
  ),
);

export const standbyRpcHandlers = Effect.serviceOption(StandbyService).pipe(
  Effect.map((service) => {
    const unavailable = new StandbyError({
      message: "Standby settings are unavailable on this server.",
    });
    return {
      [NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentsList]: () =>
        Option.match(service, {
          onNone: () => Effect.fail(unavailable),
          onSome: (standby) => standby.chat.enrollments(),
        }),
      [NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentDecide]: (input: StandbyEnrollmentDecision) =>
        Option.match(service, {
          onNone: () => Effect.fail(unavailable),
          onSome: (standby) => standby.chat.decideEnrollment(input),
        }),
      [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatList]: () =>
        Option.match(service, {
          onNone: () => Effect.fail(unavailable),
          onSome: (standby) => standby.chat.list(),
        }),
      [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatGet]: (input: StandbyChatGetInput) =>
        Option.match(service, {
          onNone: () => Effect.fail(unavailable),
          onSome: (standby) => standby.chat.get(input),
        }),
      [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatSend]: (input: StandbyChatSendInput) =>
        Option.match(service, {
          onNone: () => Effect.fail(unavailable),
          onSome: (standby) => standby.chat.send(input),
        }),
      [NUKO_STANDBY_WS_METHODS.standbyGet]: (input: StandbyGetInput) =>
        Option.match(service, {
          onNone: () => Effect.fail(unavailable),
          onSome: (standby) => standby.get(input),
        }),
      [NUKO_STANDBY_WS_METHODS.standbySet]: (input: StandbySetInput) =>
        Option.match(service, {
          onNone: () => Effect.fail(unavailable),
          onSome: (standby) => standby.set(input),
        }),
    };
  }),
);
