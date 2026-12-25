import { AuthOrchestrationOperateScope, type AuthClientSession } from "@t3tools/contracts/auth";
import {
  NUKO_PUSH_WS_METHODS,
  NukoPushError,
  type NukoDesktopPresenceInput,
  type NukoPushRegistration,
} from "@t3tools/contracts/nuko/push";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { SessionCredentialChange } from "../../auth/SessionStore.ts";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { rpcAuthorizationError } from "../../auth/RpcAuthorization.ts";
import { BotService } from "../../bots/BotService.ts";
import * as RoutineService from "../routines/RoutineService.ts";
import { NukoPush } from "./service.ts";

let nextDesktopViewerSeq = 0;

const service = Effect.serviceOption(NukoPush);

class NukoPushConnectionScope extends Context.Service<NukoPushConnectionScope, Scope.Scope>()(
  "t3/nuko/push/rpc/NukoPushConnectionScope",
) {}

export const captureNukoPush = service.pipe(
  Effect.map(
    (push) => (connectionScope: Scope.Scope) =>
      Layer.merge(
        Option.match(push, {
          onNone: () => Layer.empty,
          onSome: (value) => Layer.succeed(NukoPush, value),
        }),
        Layer.succeed(NukoPushConnectionScope, connectionScope),
      ),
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

export const nukoPushRpcHandlers = Effect.fn("NukoPush.rpcHandlers")(function* (
  session: AuthenticatedSession,
) {
  const push = yield* service;
  const bots = yield* Effect.serviceOption(BotService);
  const routines = yield* Effect.serviceOption(RoutineService.RoutineService);
  // Prefer the WebSocket connection scope over the RPC handler layer's build scope,
  // which closes before the upgraded socket starts serving requests.
  const connectionScope = yield* Effect.serviceOption(NukoPushConnectionScope);
  const cleanupScope = Option.isSome(connectionScope)
    ? connectionScope
    : yield* Effect.serviceOption(Scope.Scope);
  const viewerId = `${session.sessionId}:${++nextDesktopViewerSeq}`;
  let latestPresenceSeq = 0;
  if (Option.isSome(push) && Option.isSome(cleanupScope)) {
    yield* Scope.addFinalizer(
      cleanupScope.value,
      Effect.suspend(() => {
        latestPresenceSeq += 1;
        return push.value.clearDesktopPresence(viewerId);
      }),
    );
  }
  const unavailable = Effect.fail(new NukoPushError({ reason: "unavailable" }));
  return {
    [NUKO_PUSH_WS_METHODS.register]: (input: NukoPushRegistration) =>
      Option.isSome(push) ? push.value.register(session, input) : unavailable,
    [NUKO_PUSH_WS_METHODS.unregister]: () =>
      Option.isSome(push) ? push.value.unregister(session) : unavailable,
    [NUKO_PUSH_WS_METHODS.status]: () =>
      Option.isSome(push) ? push.value.status(session) : unavailable,
    [NUKO_PUSH_WS_METHODS.setDesktopPresence]: Effect.fn("NukoPush.rpcSetDesktopPresence")(
      function* (input: NukoDesktopPresenceInput) {
        const seq = ++latestPresenceSeq;
        if (!session.scopes.includes(AuthOrchestrationOperateScope)) {
          return yield* rpcAuthorizationError(AuthOrchestrationOperateScope);
        }
        if (Option.isNone(push)) return;
        if (input.threadId === null) {
          yield* push.value.setDesktopPresence(viewerId, input);
          return;
        }
        if (Option.isSome(bots)) {
          const isBot = yield* bots.value
            .isBot(input.threadId)
            .pipe(Effect.orElseSucceed(() => false));
          if (seq !== latestPresenceSeq) return;
          if (!isBot) {
            yield* push.value.clearDesktopPresence(viewerId);
            return;
          }
        }
        if (seq !== latestPresenceSeq) return;
        yield* push.value.setDesktopPresence(viewerId, input);
        if (Option.isSome(routines)) {
          yield* routines.value.recordUserActivity().pipe(Effect.ignoreCause({ log: true }));
        }
      },
    ),
  };
});
