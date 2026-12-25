// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fixture must accept real HTTP and upgrade requests on one port.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { StandbyError } from "@t3tools/contracts/nuko/standby";
import { it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import { mapRemoteEnvironmentError } from "../connection/errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import {
  classifyHomeProbeFailure,
  copyFor,
  createStandbyChatEnvironmentAtoms,
  standbyRoute,
} from "./standbyChat.ts";

const ref = {
  homeEnvironmentId: EnvironmentId.make("home"),
  botThreadId: ThreadId.make("bot"),
};
const copies = [{ ...ref, standbyEnvironmentId: EnvironmentId.make("standby"), name: "Bot" }];
const route = (probe: Parameters<typeof standbyRoute>[0]["probe"]) =>
  standbyRoute({ hasCopy: copyFor(copies, ref) !== null, probe, chosen: false });

const mountProbe = Effect.fn("TestStandby.mountProbe")(function* (
  service: Pick<EnvironmentRegistry["Service"], "state" | "stateChanges" | "retryNow"> & {
    readonly run: () => Effect.Effect<never, RpcClientError.RpcClientError | StandbyError>;
  },
) {
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry, service as unknown as EnvironmentRegistry["Service"]),
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    ),
  );
  const registry = AtomRegistry.make();
  const atom = createStandbyChatEnvironmentAtoms(runtime).homeProbe(ref);
  const unmount = registry.mount(atom);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unmount();
      registry.dispose();
    }),
  );
  return AtomRegistry.getResult(registry, atom);
});

const state = (phase: SupervisorConnectionState["phase"]): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase,
});

const outage = Effect.fn("TestStandby.outage")(function* (mode: "502" | "silent") {
  const httpReceived = yield* Deferred.make<void>();
  const wsReceived = yield* Deferred.make<void>();
  const sockets = new Set<NodeNet.Socket>();
  const server = yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const instance = NodeHttp.createServer((_request, response) => {
        Deferred.doneUnsafe(httpReceived, Exit.void);
        if (mode === "502") response.writeHead(502).end("Bad Gateway");
      });
      instance.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      instance.on("upgrade", (_request, socket) => {
        Deferred.doneUnsafe(wsReceived, Exit.void);
        if (mode === "502") socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      });
      await new Promise<void>((resolve, reject) => {
        instance.once("error", reject);
        instance.listen(0, "127.0.0.1", resolve);
      });
      return instance;
    }),
    (instance) =>
      Effect.promise(() => {
        for (const socket of sockets) socket.destroy();
        return new Promise<void>((resolve) => instance.close(() => resolve()));
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP port");
  const descriptor = fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: `http://127.0.0.1:${address.port}`,
  }).pipe(Effect.provide(FetchHttpClient.layer));
  const socket = Socket.makeWebSocket(`ws://127.0.0.1:${address.port}/ws`).pipe(
    Effect.flatMap((ws) => ws.reader),
    Effect.provide(Socket.layerWebSocketConstructorGlobal),
  );
  return { descriptor, socket, httpReceived, wsReceived };
});

it.effect("offers standby when a proxy answers HTTP and WebSocket with 502", () =>
  Effect.gen(function* () {
    const front = yield* outage("502");
    const httpError = yield* Effect.flip(front.descriptor);
    const failure = mapRemoteEnvironmentError(httpError);
    expect(httpError).toMatchObject({ status: 502 });
    expect(failure).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "remote-unavailable",
    });

    // A probe dispatched on a lease as it loses its transport sees the RPC client's socket error.
    const socketError = yield* Effect.flip(front.socket);
    const read = yield* mountProbe({
      state: () => Effect.succeed(state("connected")),
      stateChanges: () => Stream.never,
      retryNow: () => Effect.void,
      run: () => Effect.fail(new RpcClientError.RpcClientError({ reason: socketError.reason })),
    });
    expect(route(yield* read)).toBe("offer");
  }),
);

it.effect("offers standby after five seconds when a front accepts TCP and stays silent", () =>
  Effect.gen(function* () {
    const front = yield* outage("silent");
    const requested = yield* Deferred.make<void>();
    yield* front.descriptor.pipe(Effect.ignore, Effect.forkScoped);
    yield* front.socket.pipe(Effect.ignore, Effect.forkScoped);
    const read = yield* mountProbe({
      state: () => Effect.succeed(state("connecting")),
      stateChanges: () =>
        Stream.unwrap(Deferred.succeed(requested, undefined).pipe(Effect.as(Stream.never))),
      retryNow: () => Effect.void,
      run: () => Effect.die("Home has no RPC session"),
    });
    yield* Deferred.await(front.httpReceived);
    yield* Deferred.await(front.wsReceived);
    const result = yield* read.pipe(Effect.forkScoped);
    yield* Deferred.await(requested);
    yield* TestClock.adjust(4_999);
    expect(result.pollUnsafe() === undefined).toBe(true);
    yield* TestClock.adjust(1);
    expect(route(yield* Fiber.join(result))).toBe("offer");
  }),
);

it.effect("wakes a backed-off home again while the chat stays open", () =>
  Effect.gen(function* () {
    const firstAttempt = yield* Deferred.make<void>();
    const secondAttempt = yield* Deferred.make<void>();
    let attempts = 0;
    const read = yield* mountProbe({
      state: () => Effect.succeed(state("backoff")),
      stateChanges: () => (attempts === 1 ? Stream.never : Stream.succeed(state("connected"))),
      retryNow: () =>
        Effect.suspend(() => {
          attempts++;
          return Deferred.succeed(attempts === 1 ? firstAttempt : secondAttempt, undefined);
        }),
      run: () => Effect.fail(new StandbyError({ message: "No standby configured" })),
    });
    yield* Deferred.await(firstAttempt);
    yield* TestClock.adjust(5_000);
    expect(route(yield* read)).toBe("offer");
    yield* TestClock.adjust(5_000);
    expect(Deferred.isDoneUnsafe(secondAttempt)).toBe(true);
    expect(route(yield* read)).toBe("home");
    expect(classifyHomeProbeFailure(new StandbyError({ message: "No standby" }))).toBe("reachable");
    expect(classifyHomeProbeFailure({ _tag: "EnvironmentRpcUnavailableError" })).toBe(
      "unreachable",
    );
  }),
);

it.effect.each([
  ["authentication", 401, "home"],
  ["configuration", 502, "offer"],
] as const)(
  "uses the connection failure when establishment stops with %s HTTP %i",
  ([reason, httpStatus, expected]) =>
    Effect.gen(function* () {
      const latest = {
        ...state("blocked"),
        lastFailure: new ConnectionBlockedError({
          reason,
          detail: "Connection attempt failed",
          hop: "server",
          httpStatus,
        }),
      };
      const read = yield* mountProbe({
        state: () => Effect.succeed(latest),
        stateChanges: () => Stream.succeed(latest).pipe(Stream.concat(Stream.never)),
        retryNow: () => Effect.void,
        run: () => Effect.die("Home has no RPC session"),
      });
      yield* TestClock.adjust(5_000);
      expect(route(yield* read)).toBe(expected);
    }),
);
