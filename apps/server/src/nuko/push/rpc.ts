import {
  NUKO_PUSH_WS_METHODS,
  NukoPushError,
  type AuthClientSession,
  type NukoPushRegistration,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { SessionCredentialChange } from "../../auth/SessionStore.ts";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { NukoPush } from "./service.ts";

const service = Effect.serviceOption(NukoPush);

export const captureNukoPush = service.pipe(
  Effect.map(
    Option.match({
      onNone: () => Layer.empty,
      onSome: (push) => Layer.succeed(NukoPush, push),
    }),
  ),
);

export const nukoPushAuthChanges = (sessions: Stream.Stream<SessionCredentialChange>) =>
  service.pipe(
    Effect.map((push) => {
      if (Option.isNone(push)) return sessions;
      return Stream.merge(
        sessions.pipe(
          Stream.mapEffect((change): Effect.Effect<SessionCredentialChange> =>
            change.type === "clientRemoved"
              ? Effect.succeed(change)
              : push.value.decorateSessions([change.clientSession]).pipe(
                  Effect.map(([clientSession]) => ({
                    ...change,
                    clientSession: clientSession ?? change.clientSession,
                  })),
                ),
          ),
        ),
        push.value.changes.pipe(Stream.as({ type: "connectDevicesChanged" as const })),
      );
    }),
  );

export const withNukoPushSessions = Effect.fn("NukoPush.decorateAccessSnapshot")(function* <E, R>(
  sessions: Effect.Effect<ReadonlyArray<AuthClientSession>, E, R>,
) {
  const rows = yield* sessions;
  const push = yield* service;
  return Option.isSome(push) ? yield* push.value.decorateSessions(rows) : rows;
});

export const nukoPushRpcHandlers = (session: AuthenticatedSession) =>
  service.pipe(
    Effect.map((push) => {
      const unavailable = Effect.fail(new NukoPushError({ reason: "unavailable" }));
      return {
        [NUKO_PUSH_WS_METHODS.register]: (input: NukoPushRegistration) =>
          Option.isSome(push) ? push.value.register(session, input) : unavailable,
        [NUKO_PUSH_WS_METHODS.unregister]: () =>
          Option.isSome(push) ? push.value.unregister(session) : unavailable,
        [NUKO_PUSH_WS_METHODS.status]: () =>
          Option.isSome(push) ? push.value.status(session) : unavailable,
      };
    }),
  );
