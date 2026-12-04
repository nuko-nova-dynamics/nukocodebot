import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bind an isolated localhost WebSocket test server.
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  NUKO_PUSH_RPCS,
  NUKO_PUSH_WS_METHODS,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { HttpRouter, HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import { RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { BotService } from "../../bots/BotService.ts";
import { createDesktopPresenceTracker } from "./desktopPresence.ts";
import { captureNukoPush, nukoPushRpcHandlers } from "./rpc.ts";
import { NukoPush } from "./service.ts";

const operatorSession: AuthenticatedSession = {
  sessionId: AuthSessionId.make("session-desktop"),
  subject: "desktop-bootstrap",
  method: "browser-session-cookie",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const readOnlySession: AuthenticatedSession = {
  sessionId: AuthSessionId.make("session-readonly"),
  subject: "one-time-token",
  method: "bearer-access-token",
  scopes: [AuthOrchestrationReadScope],
};

const makePushLayer = (tracker: ReturnType<typeof createDesktopPresenceTracker>) =>
  Layer.succeed(
    NukoPush,
    NukoPush.of({
      register: () => Effect.die("unused"),
      unregister: () => Effect.die("unused"),
      status: () => Effect.die("unused"),
      decorateSessions: (sessions) => Effect.succeed(sessions),
      setDesktopPresence: (viewerId, input) =>
        Effect.sync(() => tracker.set(viewerId, input, 1_000)),
      clearDesktopPresence: (viewerId) => Effect.sync(() => tracker.clear(viewerId)),
      changes: Stream.empty,
    }),
  );

it.effect(
  "requires operate scope, validates Bot threads, and clears presence on WS scope close",
  () =>
    Effect.gen(function* () {
      const tracker = createDesktopPresenceTracker(60_000);
      const botId = ThreadId.make("bot-1");
      const nonBotId = ThreadId.make("thread-plain");
      const botsLayer = Layer.mock(BotService)({
        isBot: (threadId) => Effect.succeed(threadId === botId),
      });
      const services = Layer.merge(makePushLayer(tracker), botsLayer);

      // Read-only session cannot suppress phone pushes.
      const roHandlers = yield* nukoPushRpcHandlers(readOnlySession).pipe(Effect.provide(services));
      const err = yield* Effect.flip(
        roHandlers[NUKO_PUSH_WS_METHODS.setDesktopPresence]({ threadId: botId, client: "web" }),
      );
      assert.strictEqual(err._tag, "EnvironmentAuthorizationError");
      assert.isFalse(tracker.isActive(botId, 1_000));

      // Two concurrent WS connections sharing the same AuthSessionId stay isolated.
      const scope1 = yield* Scope.make();
      const scope2 = yield* Scope.make();
      const handlers1 = yield* nukoPushRpcHandlers(operatorSession).pipe(
        Effect.provideService(Scope.Scope, scope1),
        Effect.provide(services),
      );
      const handlers2 = yield* nukoPushRpcHandlers(operatorSession).pipe(
        Effect.provideService(Scope.Scope, scope2),
        Effect.provide(services),
      );

      yield* handlers1[NUKO_PUSH_WS_METHODS.setDesktopPresence]({
        threadId: botId,
        client: "desktop",
      });
      yield* handlers2[NUKO_PUSH_WS_METHODS.setDesktopPresence]({
        threadId: botId,
        client: "web",
      });
      assert.isTrue(tracker.isActive(botId, 1_000));

      // Non-Bot thread clears only that viewer's entry.
      yield* handlers2[NUKO_PUSH_WS_METHODS.setDesktopPresence]({
        threadId: nonBotId,
        client: "web",
      });
      assert.isTrue(tracker.isActive(botId, 1_000));

      // Closing scope1 clears the remaining viewer immediately.
      yield* Scope.close(scope1, Exit.void);
      assert.isFalse(tracker.isActive(botId, 1_000));
      yield* Scope.close(scope2, Exit.void);
    }),
);

it.effect("ignores a stale in-flight isBot check after a newer clear or disconnect", () =>
  Effect.gen(function* () {
    const tracker = createDesktopPresenceTracker(60_000);
    const botId = ThreadId.make("bot-race");
    const gate = yield* Deferred.make<boolean>();
    const botsLayer = Layer.mock(BotService)({
      isBot: () => Deferred.await(gate),
    });
    const services = Layer.merge(makePushLayer(tracker), botsLayer);
    const scope = yield* Scope.make();
    const handlers = yield* nukoPushRpcHandlers(operatorSession).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provide(services),
    );

    const fiber = yield* Effect.forkChild(
      handlers[NUKO_PUSH_WS_METHODS.setDesktopPresence]({ threadId: botId, client: "desktop" }),
    );
    yield* Effect.yieldNow;
    // User blurs/clears before the async isBot lookup completes.
    yield* handlers[NUKO_PUSH_WS_METHODS.setDesktopPresence]({ threadId: null, client: "desktop" });
    yield* Deferred.succeed(gate, true);
    yield* Fiber.join(fiber);

    assert.isFalse(tracker.isActive(botId, 1_000));
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect(
  "clears desktop presence when the upgraded WebSocket disconnects after handler-layer setup",
  () =>
    Effect.gen(function* () {
      const tracker = createDesktopPresenceTracker(60_000);
      const botId = ThreadId.make("bot-ws-disconnect");
      const cleared = yield* Deferred.make<void>();
      const pushLayer = Layer.succeed(
        NukoPush,
        NukoPush.of({
          register: () => Effect.die("unused"),
          unregister: () => Effect.die("unused"),
          status: () => Effect.die("unused"),
          decorateSessions: (sessions) => Effect.succeed(sessions),
          setDesktopPresence: (viewerId, input) =>
            Effect.sync(() => tracker.set(viewerId, input, 1_000)),
          clearDesktopPresence: (viewerId) =>
            Effect.sync(() => {
              tracker.clear(viewerId);
            }).pipe(Effect.andThen(Deferred.succeed(cleared, undefined))),
          changes: Stream.empty,
        }),
      );
      const botsLayer = Layer.mock(BotService)({
        isBot: (threadId) => Effect.succeed(threadId === botId),
      });
      const PushGroup = RpcGroup.make(...NUKO_PUSH_RPCS);

      // Mirrors apps/server/src/ws.ts: handler layer is provided before httpEffect runs,
      // so the layer build scope closes before the WebSocket ever receives a frame.
      const wsRoute = Layer.unwrap(
        Effect.gen(function* () {
          const pushRpc = yield* captureNukoPush;
          return HttpRouter.add(
            "GET",
            "/ws",
            Effect.gen(function* () {
              const rpcHttpEffect = yield* Effect.gen(function* () {
                const { protocol, httpEffect } =
                  yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
                yield* RpcServer.make(PushGroup).pipe(
                  Effect.provideService(RpcServer.Protocol, protocol),
                  Effect.forkScoped,
                );
                return httpEffect;
              }).pipe(
                Effect.provide(
                  PushGroup.toLayer(nukoPushRpcHandlers(operatorSession)).pipe(
                    Layer.provideMerge(RpcSerialization.layerJson),
                    Layer.provide(pushRpc(yield* Effect.scope)),
                    Layer.provide(botsLayer),
                  ),
                ),
              );
              return yield* rpcHttpEffect;
            }),
          );
        }),
      ).pipe(Layer.provide(pushLayer));

      const context = yield* Layer.build(
        HttpRouter.serve(wsRoute, { disableListenLog: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
          ),
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      const wsUrl = `${HttpServer.formatAddress(server.address).replace(/^http/, "ws")}/ws`;
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => new WebSocket(wsUrl)),
        (ws) => Effect.sync(() => ws.terminate()),
      );

      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
          }),
      );

      // Send a real JSON-RPC setDesktopPresence request and wait for its Exit response.
      const responseReceived = new Promise<string>((resolve, reject) => {
        socket.once("message", (data) => resolve(String(data)));
        socket.once("error", reject);
      });
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "1",
          tag: NUKO_PUSH_WS_METHODS.setDesktopPresence,
          payload: { threadId: botId, client: "desktop" },
          headers: [],
        }),
      );
      const rawResponse = yield* Effect.promise(() => responseReceived);
      assert.include(rawResponse, '"_tag":"Exit"');
      assert.isTrue(tracker.isActive(botId, 1_000));
      assert.isFalse(yield* Deferred.isDone(cleared));

      // Disconnect the WebSocket; presence must clear immediately rather than waiting for TTL.
      socket.close();
      yield* Deferred.await(cleared);
      assert.isFalse(tracker.isActive(botId, 1_000));
    }).pipe(Effect.scoped),
);
