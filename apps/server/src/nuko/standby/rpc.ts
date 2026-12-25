import {
  NUKO_STANDBY_WS_METHODS,
  StandbyError,
  type StandbyGetInput,
  type StandbySetInput,
} from "@t3tools/contracts/nuko/standby";
import {
  NUKO_STANDBY_CHAT_WS_METHODS,
  type StandbyChatGetInput,
  type StandbyChatSendInput,
  type StandbyEnrollmentDecision,
} from "@t3tools/contracts/nuko/standbyChat";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { StandbyService } from "./StandbyService.ts";
import { withOptionalService } from "../mcpHelpers.ts";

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
    const withStandby = withOptionalService(
      service,
      new StandbyError({ message: "Standby settings are unavailable on this server." }),
    );
    return {
      [NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentsList]: () =>
        withStandby((standby) => standby.chat.enrollments()),
      [NUKO_STANDBY_CHAT_WS_METHODS.standbyEnrollmentDecide]: (input: StandbyEnrollmentDecision) =>
        withStandby((standby) => standby.chat.decideEnrollment(input)),
      [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatList]: () =>
        withStandby((standby) => standby.chat.list()),
      [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatGet]: (input: StandbyChatGetInput) =>
        withStandby((standby) => standby.chat.get(input)),
      [NUKO_STANDBY_CHAT_WS_METHODS.standbyChatSend]: (input: StandbyChatSendInput) =>
        withStandby((standby) => standby.chat.send(input)),
      [NUKO_STANDBY_WS_METHODS.standbyGet]: (input: StandbyGetInput) =>
        withStandby((standby) => standby.get(input)),
      [NUKO_STANDBY_WS_METHODS.standbySet]: (input: StandbySetInput) =>
        withStandby((standby) => standby.set(input)),
    };
  }),
);
