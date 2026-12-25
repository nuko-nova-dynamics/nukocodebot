import { AuthOrchestrationReadScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import { NUKO_PUSH_WS_METHODS } from "@t3tools/contracts/nuko/push";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { RemoteEnvironmentAuthorization } from "../../authorization/service.ts";
import type { BearerConnectionTarget } from "../../connection/model.ts";
import { isHostCredentialRefusal } from "../../connection/errors.ts";
import { ConnectionCredentialStore } from "../../connection/credentialStore.ts";
import { ManagedRelayDpopSigner } from "../../relay/managedRelay.ts";
import { fetchEnvironmentSessionState } from "../../state/session.ts";
import * as RpcSession from "../session.ts";

function hasStableRoute(httpBaseUrl: string, wsBaseUrl: string): boolean {
  try {
    const http = new URL(httpBaseUrl);
    const socket = new URL(wsBaseUrl);
    return (
      http.host === socket.host &&
      ((http.protocol === "https:" && socket.protocol === "wss:") ||
        (http.protocol === "http:" &&
          socket.protocol === "ws:" &&
          isLocalLoopbackHost(http.hostname)))
    );
  } catch {
    return false;
  }
}

export const unregisterRemovedDirectPushSession = Effect.fn("NukoPush.unregisterRemovedSession")(
  function* (input: {
    readonly target: BearerConnectionTarget;
    readonly httpBaseUrl: string;
    readonly wsBaseUrl: string;
    readonly sessionId: string;
  }) {
    // A forgotten LAN address can belong to a different machine after changing networks.
    if (!hasStableRoute(input.httpBaseUrl, input.wsBaseUrl)) return false;
    const remote = yield* RemoteEnvironmentAuthorization;
    const credentials = yield* ConnectionCredentialStore;
    const signer = yield* Effect.serviceOption(ManagedRelayDpopSigner);
    const credential = yield* credentials.get(input.target.connectionId);
    if (Option.isNone(credential)) return false;
    const endpoint = {
      expectedEnvironmentId: input.target.environmentId,
      httpBaseUrl: input.httpBaseUrl,
      wsBaseUrl: input.wsBaseUrl,
    };
    const connection =
      credential.value._tag === "DpopConnectionCredential"
        ? remote.authorizeDirectDpop({ ...endpoint, connectionId: input.target.connectionId })
        : remote.authorizeBearer({
            ...endpoint,
            bearerToken: credential.value.token,
            connectionMethod: "direct",
          });
    const authorized = yield* connection.pipe(Effect.result);
    if (authorized._tag === "Failure") {
      return (
        authorized.failure.reason === "authentication" &&
        isHostCredentialRefusal(authorized.failure)
      );
    }
    const prepared = { ...authorized.success, target: input.target };
    const auth = yield* fetchEnvironmentSessionState({
      prepared,
      signer,
      remoteAuthorization: Option.some(remote),
      timeoutMs: 3_000,
    });
    if (!auth.authenticated) return true;
    if (
      auth.sessionId !== input.sessionId ||
      !sessionGrantsScope(auth, AuthOrchestrationReadScope)
    ) {
      return false;
    }
    const factory = yield* RpcSession.make();
    const session = yield* factory.connect(prepared);
    yield* session.ready;
    yield* session.client[NUKO_PUSH_WS_METHODS.unregister]();
    return true;
  },
  Effect.scoped,
  Effect.timeoutOption("8 seconds"),
  Effect.map(Option.getOrElse(() => false)),
  Effect.catchCause(() => Effect.succeed(false)),
);
