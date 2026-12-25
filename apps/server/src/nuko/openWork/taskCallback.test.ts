import * as SlowClock from "../../../testkit/slowClock.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Real loopback sockets verify keep-alive identity binding and replacement-peer isolation.
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import type * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import type * as PeerLinks from "../../peer/PeerLinks.ts";
import { descriptorOf } from "../../peer/PeerLinks.testkit.ts";
import {
  BRIDGE_PUMP_IDLE_MS,
  OPEN_WORK_TASK_BRIDGE_PATH,
  OPEN_WORK_TASK_BRIDGE_REPLY_PATH,
  OpenWorkTaskBridge,
  type OpenWorkTaskBridgeReply,
  type OpenWorkTaskBridgeRequest,
  callOpenWorkTaskCallback,
  createOpenWorkTaskBridgePump,
  layerOpenWorkTaskBridge,
  recordIncomingOpenWorkTaskCallback,
} from "./taskCallback.ts";

const homeEnv = EnvironmentId.make("env-home");
const otherEnv = EnvironmentId.make("env-other");
const workerEnv = EnvironmentId.make("env-worker");
const START = Date.UTC(2026, 11, 9, 14, 0, 0);

const makeMemorySecrets = () => {
  const store = new Map<string, Uint8Array>();
  return {
    get: (name: string) => Effect.succeed(Option.fromNullishOr(store.get(name))),
    set: (name: string, value: Uint8Array) =>
      Effect.sync(() => {
        store.set(name, value);
      }),
  } as unknown as ServerSecretStore.ServerSecretStore["Service"];
};

const recordDirectHeader = (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  sessionId: string,
  urls: ReadonlyArray<string>,
  token: string,
) =>
  recordIncomingOpenWorkTaskCallback({
    header: Buffer.from(JSON.stringify({ urls, token })).toString("base64url"),
    originEnvironmentId: homeEnv,
    sessionId,
    secrets,
  });

const makeWorkerLinks = (url = "http://127.0.0.1:19981") => {
  const link = {
    environmentId: workerEnv,
    label: "worker",
    urls: [url],
    access: "auto" as const,
    linkedAt: DateTime.makeUnsafe(START),
    expiresAt: DateTime.makeUnsafe(Date.UTC(2030, 0, 1)),
    lastReachedAt: null,
    lastError: null,
  };
  return {
    get: () => Effect.succeedSome(link),
    generation: () => Effect.succeedSome("gen-1"),
    resolve: () =>
      Effect.succeed({
        link,
        url,
        token: "tok-worker",
        generation: "gen-1",
        capabilities: descriptorOf(workerEnv, "worker").capabilities,
      }),
  } as unknown as PeerLinks.PeerLinks["Service"];
};

const makeRequest = (requestId: string): OpenWorkTaskBridgeRequest => ({
  requestId,
  tool: "t3_bot_open_work_task_claim_update",
  arguments: { id: "task-1", action: "complete" },
  sender: {
    environmentId: workerEnv,
    threadId: ThreadId.make("thread-worker-1"),
    title: "worker",
  },
});

const decodeBodyText = (body: unknown): string =>
  typeof body === "object" && body !== null && "body" in body && body.body instanceof Uint8Array
    ? new TextDecoder().decode(body.body)
    : "";

const makeQueuedPollClient = (
  queued: Ref.Ref<ReadonlyArray<OpenWorkTaskBridgeRequest>>,
  replies: Ref.Ref<ReadonlyArray<OpenWorkTaskBridgeReply>>,
  counts?: { readonly longPolls: Ref.Ref<number>; readonly closeDrains: Ref.Ref<number> },
) =>
  ({
    execute: (req: { readonly url: string; readonly method: string; readonly body?: unknown }) => {
      if (req.method === "POST" && req.url.includes(OPEN_WORK_TASK_BRIDGE_REPLY_PATH)) {
        const reply = JSON.parse(decodeBodyText(req.body)) as OpenWorkTaskBridgeReply;
        return Ref.update(replies, (list) => [...list, reply]).pipe(
          Effect.as({ status: 204, text: Effect.succeed("") }),
        );
      }
      return Effect.gen(function* () {
        const isClose = req.url.includes("waitMs=0");
        if (counts !== undefined) {
          yield* Ref.update(isClose ? counts.closeDrains : counts.longPolls, (n) => n + 1);
        }
        const batch = yield* Ref.getAndSet(queued, []);
        if (batch.length > 0) {
          return { status: 200, text: Effect.succeed(JSON.stringify({ requests: batch })) };
        }
        if (isClose) return { status: 204, text: Effect.succeed("") };
        yield* Effect.sleep(Duration.millis(10_000));
        const lateBatch = yield* Ref.getAndSet(queued, []);
        return lateBatch.length > 0
          ? { status: 200, text: Effect.succeed(JSON.stringify({ requests: lateBatch })) }
          : { status: 204, text: Effect.succeed("") };
      });
    },
  }) as unknown as HttpClient.HttpClient;

const makeBridgeHttpClient = (
  bridge: OpenWorkTaskBridge["Service"],
  sessionId: string,
  onDirect: (req: {
    readonly url: string;
    readonly method: string;
  }) => Effect.Effect<
    { readonly status: number; readonly text: Effect.Effect<string> },
    { readonly _tag: string }
  >,
  onPoll?: () => Effect.Effect<void>,
) =>
  ({
    execute: (req: { readonly url: string; readonly method: string; readonly body?: unknown }) => {
      if (req.method === "GET" && req.url.includes(OPEN_WORK_TASK_BRIDGE_PATH)) {
        const rawWait = URL.parse(req.url)?.searchParams.get("waitMs");
        const waitMs = rawWait !== null && rawWait !== undefined ? Number(rawWait) : undefined;
        return (onPoll !== undefined ? onPoll() : Effect.void).pipe(
          Effect.andThen(bridge.poll({ originEnvironmentId: homeEnv, sessionId, waitMs })),
          Effect.map((requests) =>
            requests.length === 0
              ? { status: 204, text: Effect.succeed("") }
              : { status: 200, text: Effect.succeed(JSON.stringify({ requests })) },
          ),
        );
      }
      if (req.method === "POST" && req.url.includes(OPEN_WORK_TASK_BRIDGE_REPLY_PATH)) {
        const reply = JSON.parse(decodeBodyText(req.body)) as OpenWorkTaskBridgeReply;
        return bridge
          .deliverReply({ originEnvironmentId: homeEnv, sessionId, reply })
          .pipe(Effect.as({ status: 204, text: Effect.succeed("") }));
      }
      return onDirect(req);
    },
  }) as unknown as HttpClient.HttpClient;

const listenServer = (server: NodeHttp.Server, port = 0) =>
  Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          const addr = server.address();
          resolve(typeof addr === "object" && addr !== null ? addr.port : 0);
        });
      }),
  );

const closeServer = (server: NodeHttp.Server) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );

const makeOriginServer = (
  envId: EnvironmentId,
  options: {
    readonly probeConnection?: string;
    readonly onPost: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void;
  },
) => {
  const probes: Array<string> = [];
  const server = NodeHttp.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/t3/environment") {
      probes.push(req.url);
      res.writeHead(200, {
        "content-type": "application/json",
        ...(options.probeConnection === undefined ? {} : { connection: options.probeConnection }),
      });
      res.end(JSON.stringify({ environmentId: envId }));
      return;
    }
    options.onPost(req, res);
  });
  return { server, probes };
};

it.effect(
  "stops idle bridge pump promptly when no active tasks remain, keeps active tasks alive past 70m, and restarts cleanly",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const pumpScope = yield* Scope.make();
      const activeTasks = yield* Ref.make(false);
      const longPolls = yield* Ref.make(0);
      const closeDrains = yield* Ref.make(0);
      const queued = yield* Ref.make<ReadonlyArray<OpenWorkTaskBridgeRequest>>([]);
      const replies = yield* Ref.make<ReadonlyArray<OpenWorkTaskBridgeReply>>([]);

      const pump = yield* createOpenWorkTaskBridgePump({
        links: makeWorkerLinks(),
        httpClient: makeQueuedPollClient(queued, replies, { longPolls, closeDrains }),
        executor: {
          execute: (input) =>
            Effect.gen(function* () {
              if (input.arguments.action === "complete") yield* Ref.set(activeTasks, false);
              return { ok: true, id: input.arguments.id };
            }),
          hasActiveTasks: () => Ref.get(activeTasks),
        },
        scope: pumpScope,
      });

      yield* pump.ensurePolling(workerEnv, "t3_thread_launch", "auto", "gen-1");
      for (let i = 0; i < 425; i++) yield* SlowClock.adjust("10 seconds");
      assert.strictEqual(yield* Ref.get(longPolls), 1);
      assert.strictEqual(yield* Ref.get(closeDrains), 1);

      yield* Ref.set(activeTasks, true);
      yield* Ref.set(longPolls, 0);
      yield* pump.ensurePolling(workerEnv, "t3_thread_launch", "auto", "gen-1");
      for (let i = 0; i < 450; i++) yield* SlowClock.adjust("10 seconds");
      assert.isAtLeast(yield* Ref.get(longPolls), 450);

      yield* Ref.set(queued, [makeRequest("req-complete-last")]);
      yield* SlowClock.adjust("10 seconds");
      assert.strictEqual((yield* Ref.get(replies))[0]?.requestId, "req-complete-last");
      assert.isFalse(yield* Ref.get(activeTasks));

      yield* Ref.set(queued, [makeRequest("req-post-complete-drain")]);
      yield* SlowClock.adjust("10 seconds");
      assert.strictEqual((yield* Ref.get(replies))[1]?.requestId, "req-post-complete-drain");

      const pollsAfterDrainCallback = yield* Ref.get(longPolls);
      for (let i = 0; i < 60; i++) yield* SlowClock.adjust("10 seconds");
      assert.strictEqual(yield* Ref.get(longPolls), pollsAfterDrainCallback);

      yield* Ref.set(queued, [makeRequest("req-after-restart")]);
      yield* pump.ensurePolling(workerEnv, "t3_thread_send", "auto", "gen-1");
      yield* SlowClock.adjust("10 seconds");
      assert.strictEqual((yield* Ref.get(replies))[2]?.requestId, "req-after-restart");

      const fallbackPolls = yield* Ref.make(0);
      const fallbackDrains = yield* Ref.make(0);
      const fallbackPump = yield* createOpenWorkTaskBridgePump({
        links: makeWorkerLinks(),
        httpClient: makeQueuedPollClient(queued, replies, {
          longPolls: fallbackPolls,
          closeDrains: fallbackDrains,
        }),
        executor: { execute: () => Effect.succeed({}) },
        scope: pumpScope,
      });
      yield* fallbackPump.ensurePolling(workerEnv, "t3_thread_launch", "auto", "gen-1");
      for (let i = 0; i < 365; i++) yield* SlowClock.adjust("10 seconds");
      assert.strictEqual(yield* Ref.get(fallbackPolls), 366);
      for (let i = 0; i < 65; i++) yield* SlowClock.adjust("10 seconds");
      assert.strictEqual(yield* Ref.get(fallbackPolls), BRIDGE_PUMP_IDLE_MS / 10_000);

      yield* Scope.close(pumpScope, Exit.void);
    }),
);

it.effect(
  "handles boundary ensurePolling racing right as the pump checks hasActiveTasks before exiting",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const pumpScope = yield* Scope.make();
      const firstCheckStarted = yield* Deferred.make<void>();
      const releaseFirstCheck = yield* Deferred.make<void>();
      const checkCalls = yield* Ref.make(0);
      const queued = yield* Ref.make<ReadonlyArray<OpenWorkTaskBridgeRequest>>([]);
      const replies = yield* Ref.make<ReadonlyArray<OpenWorkTaskBridgeReply>>([]);

      const pump = yield* createOpenWorkTaskBridgePump({
        links: makeWorkerLinks(),
        httpClient: makeQueuedPollClient(queued, replies),
        executor: {
          execute: () => Effect.succeed({ ok: true }),
          hasActiveTasks: () =>
            Effect.gen(function* () {
              if ((yield* Ref.updateAndGet(checkCalls, (c) => c + 1)) === 1) {
                yield* Deferred.succeed(firstCheckStarted, undefined);
                yield* Deferred.await(releaseFirstCheck);
              }
              return false;
            }),
        },
        scope: pumpScope,
      });

      yield* pump.ensurePolling(workerEnv, "t3_thread_launch", "auto", "gen-1");
      yield* SlowClock.adjust("10 seconds");
      yield* Deferred.await(firstCheckStarted);

      yield* Ref.set(queued, [makeRequest("req-boundary-race")]);
      yield* pump.ensurePolling(workerEnv, "delegate_task", "auto", "gen-1");
      yield* Deferred.succeed(releaseFirstCheck, undefined);
      yield* SlowClock.adjust("10 seconds");

      const delivered = yield* Ref.get(replies);
      assert.strictEqual(delivered.length, 1);
      assert.strictEqual(delivered[0]?.requestId, "req-boundary-race");
      assert.isTrue(delivered[0]?.ok);

      yield* Scope.close(pumpScope, Exit.void);
    }),
);

const makeDirectPathHandler = (directHits: Ref.Ref<number>) => (req: { readonly method: string }) =>
  req.method === "GET"
    ? Effect.succeed({
        status: 200,
        text: Effect.succeed(JSON.stringify({ environmentId: homeEnv })),
      })
    : Ref.update(directHits, (n) => n + 1).pipe(
        Effect.as({
          status: 200,
          text: Effect.succeed(JSON.stringify({ ok: true, result: { path: "direct" } })),
        }),
      );

const invokeClaimPath = (input: {
  readonly sessionId: string;
  readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
  readonly httpClient: HttpClient.HttpClient;
  readonly bridge: OpenWorkTaskBridge["Service"];
  readonly args?: Record<string, unknown>;
}) =>
  callOpenWorkTaskCallback({
    originEnvironmentId: homeEnv,
    sessionId: input.sessionId,
    tool: "t3_bot_open_work_task_claim",
    arguments: input.args ?? {},
    sender: { environmentId: workerEnv, threadId: ThreadId.make("w-1"), title: "w" },
    success: Schema.Struct({ path: Schema.String }),
    secrets: input.secrets,
    httpClient: input.httpClient,
    bridge: input.bridge,
  });

it.effect(
  "clears bridge lead-active state on pump shutdown and routes late callbacks directly without hanging",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const pumpScope = yield* Scope.make();
      const bridgeCtx = yield* Layer.build(layerOpenWorkTaskBridge);
      const bridge = Context.get(bridgeCtx, OpenWorkTaskBridge);
      const sessionId = "sess-bridge-shutdown";
      const secrets = makeMemorySecrets();
      yield* recordDirectHeader(secrets, sessionId, ["http://127.0.0.1:19984"], "tok-direct-s2");

      const directHits = yield* Ref.make(0);
      const bridgeClient = makeBridgeHttpClient(
        bridge,
        sessionId,
        makeDirectPathHandler(directHits),
      );
      const pump = yield* createOpenWorkTaskBridgePump({
        links: makeWorkerLinks(),
        httpClient: bridgeClient,
        executor: {
          execute: () => Effect.succeed({ path: "bridge" }),
          hasActiveTasks: () => Effect.succeed(false),
        },
        scope: pumpScope,
      });

      yield* pump.ensurePolling(workerEnv, "t3_thread_launch", "auto", "gen-1");
      yield* SlowClock.adjust("10 seconds");
      assert.isFalse(yield* bridge.isLeadActive(homeEnv, sessionId));

      const afterShutdown = yield* invokeClaimPath({
        sessionId,
        secrets,
        httpClient: bridgeClient,
        bridge,
      });
      assert.isTrue(Option.isSome(afterShutdown) && afterShutdown.value.path === "direct");
      assert.strictEqual(yield* Ref.get(directHits), 1);
      yield* Scope.close(pumpScope, Exit.void);
    }),
);

it.live(
  "falls back to direct on stale bridge state while keeping requests queued during slow replies over unreachable direct URLs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const bridgeCtx = yield* Layer.build(layerOpenWorkTaskBridge);
        const bridge = Context.get(bridgeCtx, OpenWorkTaskBridge);
        const secrets = makeMemorySecrets();

        const staleSession = "sess-bridge-stale-fallback";
        yield* recordDirectHeader(secrets, staleSession, ["http://127.0.0.1:19985"], "tok-stale");
        yield* bridge.poll({ originEnvironmentId: homeEnv, sessionId: staleSession, waitMs: 5 });
        assert.isTrue(yield* bridge.isLeadActive(homeEnv, staleSession));

        const directHits = yield* Ref.make(0);
        const directClient = makeBridgeHttpClient(
          bridge,
          staleSession,
          makeDirectPathHandler(directHits),
        );
        const fallbackRes = yield* invokeClaimPath({
          sessionId: staleSession,
          secrets,
          httpClient: directClient,
          bridge,
        });
        assert.isTrue(Option.isSome(fallbackRes) && fallbackRes.value.path === "direct");
        assert.strictEqual(yield* Ref.get(directHits), 1);
        assert.isFalse(yield* bridge.isLeadActive(homeEnv, staleSession));

        const slowSession = "sess-slow-bridge";
        yield* recordDirectHeader(secrets, slowSession, ["http://127.0.0.1:19986"], "tok-slow");
        const pollEntered = yield* Deferred.make<void>();
        const slowStarted = yield* Deferred.make<void>();
        const directProbeStarted = yield* Deferred.make<void>();
        const releaseSlow = yield* Deferred.make<void>();
        let callNum = 0;
        const slowClient = makeBridgeHttpClient(
          bridge,
          slowSession,
          () => Deferred.succeed(directProbeStarted, undefined).pipe(Effect.andThen(Effect.never)),
          () => Deferred.succeed(pollEntered, undefined).pipe(Effect.asVoid),
        );
        const slowScope = yield* Scope.make();
        const slowPump = yield* createOpenWorkTaskBridgePump({
          links: makeWorkerLinks(),
          httpClient: slowClient,
          executor: {
            execute: (input) =>
              Effect.gen(function* () {
                if (++callNum === 1) {
                  yield* Deferred.succeed(slowStarted, undefined);
                  yield* Deferred.await(releaseSlow);
                }
                return { path: `bridge-${String(input.arguments.seq)}` };
              }),
            hasActiveTasks: () => Effect.succeed(false),
          },
          scope: slowScope,
        });
        yield* slowPump.ensurePolling(workerEnv, "t3_thread_launch", "auto", "gen-1");
        yield* Deferred.await(pollEntered);

        const firstFiber = yield* invokeClaimPath({
          sessionId: slowSession,
          secrets,
          httpClient: slowClient,
          bridge,
          args: { seq: 1 },
        }).pipe(Effect.forkChild);
        yield* Deferred.await(slowStarted);
        const secondFiber = yield* invokeClaimPath({
          sessionId: slowSession,
          secrets,
          httpClient: slowClient,
          bridge,
          args: { seq: 2 },
        }).pipe(Effect.forkChild);
        yield* Deferred.await(directProbeStarted);
        yield* Deferred.succeed(releaseSlow, undefined);

        const firstRes = yield* Fiber.join(firstFiber);
        const secondRes = yield* Fiber.join(secondFiber);
        assert.isTrue(Option.isSome(firstRes) && firstRes.value.path === "bridge-1");
        assert.isTrue(Option.isSome(secondRes) && secondRes.value.path === "bridge-2");
        yield* Scope.close(slowScope, Exit.void);
      }),
    ),
);

it.live(
  "reuses verified keep-alive socket without /.well-known re-probes, skips Connection: close probes, never sends credentials to a replacement peer, and never replays an ambiguous dropped POST",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const closeOnlyPosts: Array<string> = [];
        const srvClose = makeOriginServer(homeEnv, {
          probeConnection: "close",
          onPost: (req, res) => {
            closeOnlyPosts.push(req.url ?? "");
            res.writeHead(401);
            res.end();
          },
        });
        const srvAPosts: Array<string> = [];
        const srvA = makeOriginServer(homeEnv, {
          onPost: (req, res) => {
            srvAPosts.push(req.url ?? "");
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: { via: "srvA" } }));
          },
        });
        let dropMidReplyAndClose = false;
        const srvCPosts: Array<string> = [];
        const srvC = makeOriginServer(homeEnv, {
          onPost: (req, res) => {
            srvCPosts.push(req.url ?? "");
            if (dropMidReplyAndClose) {
              req.socket.destroy();
              srvC.server.closeAllConnections();
              srvC.server.close();
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: { via: "srvC" } }));
          },
        });
        const portClose = yield* listenServer(srvClose.server);
        const portA = yield* listenServer(srvA.server);
        const portC = yield* listenServer(srvC.server);
        const urlClose = `http://127.0.0.1:${portClose}`;
        const urlA = `http://127.0.0.1:${portA}`;
        const urlC = `http://127.0.0.1:${portC}`;

        let srvB: NodeHttp.Server | undefined;
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* closeServer(srvClose.server);
            yield* closeServer(srvA.server);
            yield* closeServer(srvC.server);
            if (srvB !== undefined) yield* closeServer(srvB);
          }),
        );

        const secrets = makeMemorySecrets();
        yield* recordDirectHeader(secrets, "sess-real-socket", [urlClose, urlA, urlC], "tok");
        const httpCtx = yield* Layer.build(FetchHttpClient.layer);
        const httpClient = Context.get(httpCtx, HttpClient.HttpClient);

        let bridgeCalls = 0;
        const fakeBridge: OpenWorkTaskBridge["Service"] = {
          isLeadActive: () => Effect.succeed(false),
          request: () => {
            bridgeCalls++;
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "orchestration_error", message: "unexpected" }),
            );
          },
          poll: () => Effect.succeed([]),
          deliverReply: () => Effect.succeed(false),
        };
        const invoke = () =>
          callOpenWorkTaskCallback({
            originEnvironmentId: homeEnv,
            sessionId: "sess-real-socket",
            tool: "t3_bot_open_work_task_claim",
            arguments: { secretPayload: "do-not-leak" },
            sender: { environmentId: workerEnv, threadId: ThreadId.make("w-real"), title: "w" },
            success: Schema.Struct({ via: Schema.String }),
            secrets,
            httpClient,
            bridge: fakeBridge,
          });

        for (let i = 0; i < 5; i++) {
          const res = yield* invoke();
          assert.isTrue(Option.isSome(res) && res.value.via === "srvA");
        }
        assert.strictEqual(srvClose.probes.length, 1);
        assert.deepStrictEqual(closeOnlyPosts, []);
        assert.strictEqual(srvA.probes.length, 1);
        assert.strictEqual(srvAPosts.length, 5);

        yield* closeServer(srvA.server);
        const replacementPosts: Array<{
          readonly url: string | undefined;
          readonly auth: string | undefined;
        }> = [];
        const replacement = makeOriginServer(otherEnv, {
          onPost: (req, res) => {
            replacementPosts.push({ url: req.url, auth: req.headers.authorization });
            res.writeHead(401);
            res.end();
          },
        });
        srvB = replacement.server;
        yield* listenServer(srvB, portA);

        const failoverRes = yield* invoke();
        assert.isTrue(Option.isSome(failoverRes) && failoverRes.value.via === "srvC");
        assert.strictEqual(replacement.probes.length, 1);
        assert.deepStrictEqual(replacementPosts, []);
        assert.strictEqual(srvC.probes.length, 1);
        assert.strictEqual(srvCPosts.length, 1);

        const cachedCRes = yield* invoke();
        assert.isTrue(Option.isSome(cachedCRes) && cachedCRes.value.via === "srvC");
        assert.strictEqual(srvC.probes.length, 1);
        assert.strictEqual(srvCPosts.length, 2);

        dropMidReplyAndClose = true;
        const droppedRes = yield* invoke().pipe(Effect.result);
        assert.strictEqual(droppedRes._tag, "Failure");
        assert.strictEqual(srvCPosts.length, 3);
        assert.strictEqual(bridgeCalls, 0);
        assert.deepStrictEqual(replacementPosts, []);
      }),
    ),
);
