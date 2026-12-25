import * as SlowClock from "../../testkit/slowClock.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { managedBoxes } from "../nuko/boxes/registry.ts";
import { nukoWakeBox } from "../nuko/boxes/wake.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const Result = Schema.Struct({ modes: Schema.String });
const toolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Returns this request's mode limits.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("hold", {
    description: "Holds a tool request open.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

const hereDescriptor = descriptorOf("environment-a", "A");
const layerHere = Layer.succeed(
  ServerEnvironment.ServerEnvironment,
  ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(hereDescriptor.environmentId),
    getDescriptor: Effect.succeed(hereDescriptor),
  }),
);

const layerFixedPeerLink = (
  box: ReturnType<typeof descriptorOf>,
  overrides: Partial<PeerLinks.PeerLinks["Service"]> = {},
) =>
  Layer.succeed(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.of({
      link: () => Effect.die("unused"),
      linkUnlessLinked: () => Effect.die("unused"),
      list: Effect.succeed([]),
      names: Effect.succeed([]),
      get: () => Effect.succeedNone,
      unlink: () => Effect.die("unused"),
      resolve: () =>
        Effect.succeed({
          link: {
            environmentId: box.environmentId,
            label: box.label,
            urls: ["https://peer.example"],
            access: "auto",
            linkedAt: DateTime.makeUnsafe(0),
            expiresAt: DateTime.makeUnsafe(1),
            lastReachedAt: null,
            lastError: null,
          },
          url: "https://peer.example",
          token: "fixture",
          capabilities: box.capabilities,
        }),
      recordOutcome: () => Effect.void,
      recordExpiry: () => Effect.void,
      ...overrides,
    }),
  );

/** One `probe` call to a linked peer at a remote address, answered by `http`. */
const probeThrough = Effect.fn(function* (
  http: HttpClient.HttpClient,
  links: Partial<PeerLinks.PeerLinks["Service"]> = {},
) {
  const box = descriptorOf("environment-box", "Box");
  const context = yield* Layer.build(
    PeerMcpClient.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, http),
          layerHere,
          layerFixedPeerLink(box, links),
        ),
      ),
    ),
  );
  return Context.get(context, PeerMcpClient.PeerMcpClient).call({
    environmentId: box.environmentId,
    tool: "probe",
    arguments: {},
    limits: { runtimeMode: "approval-required", interactionMode: "plan" },
    success: Result,
  });
});

const probeResult = JSON.stringify({
  result: { content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }] },
});

it.effect("reuses an initialized session before its first call finishes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const modes = McpInvocationContext.McpInvocationContext.pipe(
        Effect.map((scope) => {
          const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
          return { modes: `${ceiling.runtimeMode}/${ceiling.interactionMode}` };
        }),
      );
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => modes),
        hold: McpToolAccess.reads(() =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(modes),
          ),
        ),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      const held = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "hold",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: Result,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      const before = (yield* Ref.get(b.bearers)).length;
      expect(
        yield* client.call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: Result,
        }),
      ).toEqual({ modes: "approval-required/plan" });
      // One tool POST; no second initialize or initialized notification.
      expect((yield* Ref.get(b.bearers)).length - before).toBe(1);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(held)).toEqual({ modes: "auto/default" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps the expiry the peer answers with, so a used link outlives its first 30 days", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      const linked = yield* linkTo(links, b);
      const day = 24 * 60 * 60 * 1000;
      const call = client.call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: Result,
      });
      const storedExpiry = links
        .get(box.environmentId)
        .pipe(
          Effect.map((link) => (Option.isSome(link) ? link.value.expiresAt.epochMilliseconds : 0)),
        );
      const expiryThere = b.linkedSessions.pipe(
        Effect.map((sessions) => sessions[0]?.expiresAt.epochMilliseconds),
      );
      const linkedAt = linked.linkedAt.epochMilliseconds;
      expect(yield* storedExpiry).toBe(linkedAt + 30 * day);

      yield* SlowClock.adjust("20 days");
      yield* call;
      expect(yield* expiryThere).toBe(linkedAt + 50 * day);
      expect(yield* storedExpiry).toBe(linkedAt + 50 * day);

      yield* SlowClock.adjust("20 days");
      expect(yield* call).toEqual({ modes: "" });
      expect(yield* storedExpiry).toBe(linkedAt + 70 * day);

      // Idle for the whole window, the link expires on both sides.
      yield* SlowClock.adjust("30 days");
      expect((yield* call.pipe(Effect.flip)).code).toBe("capability_denied");
      expect((yield* links.list)[0]?.status).toBe("expired");
      expect(yield* b.linkedSessions).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("renews a missing peer session once and reuses its replacement", () =>
  Effect.gen(function* () {
    const sessionHeaders: Array<string | undefined> = [];
    const statuses = [200, 202, 404, 200, 202, 200, 200, 200];
    const outcomes: Array<string | null> = [];
    const expiries: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const index = sessionHeaders.length;
        sessionHeaders.push(request.headers["mcp-session-id"]);
        const status = statuses[index];
        if (status === undefined) throw new Error("Unexpected retry");
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            index === 7
              ? "{}"
              : index >= 5
                ? JSON.stringify({
                    result: {
                      content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }],
                    },
                  })
                : "",
            {
              status,
              headers:
                index === 0
                  ? {
                      "mcp-session-id": "old",
                      [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: "1970-01-02T00:00:00.000Z",
                    }
                  : index === 3
                    ? { "mcp-session-id": "renewed" }
                    : {},
            },
          ),
        );
      }),
    );
    const probe = yield* probeThrough(http, {
      recordOutcome: (_, outcome) => Effect.sync(() => outcomes.push(outcome.error)),
      recordExpiry: (_, expiresAt) =>
        Effect.sync(() => expiries.push(DateTime.formatIso(expiresAt))),
    });
    for (let call = 0; call < 2; call++) {
      expect(yield* probe).toEqual({ modes: "approval-required/plan" });
    }
    // An answer with neither a result nor an error is the link's problem, not the call's.
    const empty = yield* probe.pipe(Effect.flip);
    expect(outcomes).toEqual([null, null, empty.message]);
    // Only the handshake answered with an expiry, and it is kept.
    expect(expiries).toEqual(["1970-01-02T00:00:00.000Z"]);
    expect(sessionHeaders).toEqual([
      undefined,
      "old",
      "old",
      undefined,
      "renewed",
      "renewed",
      "renewed",
      "renewed",
    ]);
  }),
);

it.effect("bounds the session handshake, not a tool call that waits longer", () =>
  Effect.gen(function* () {
    const arrived = yield* Queue.unbounded<number>();
    const answer = yield* Deferred.make<void>();
    let requests = 0;
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const index = requests++;
        yield* Queue.offer(arrived, index);
        // The first initialize, then the next initialized notification, never answer;
        // the third session's tool call answers late.
        if (index === 0 || index === 2) return yield* Effect.never;
        if (index === 5) yield* Deferred.await(answer);
        return HttpClientResponse.fromWeb(
          request,
          new Response(index === 5 ? probeResult : "", {
            status: index === 4 ? 202 : 200,
            headers: { "mcp-session-id": "session" },
          }),
        );
      }),
    );
    const probe = yield* probeThrough(http);

    for (const requestsBeforeStall of [1, 2]) {
      const stalled = yield* probe.pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.takeN(arrived, requestsBeforeStall);
      yield* SlowClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(stalled)).toMatchObject({
        code: "orchestration_error",
        message: PeerMcpClient.transportFailure.sessionNotStarted.message,
      });
    }

    const waiting = yield* Effect.forkScoped(probe);
    yield* Queue.takeN(arrived, 3);
    yield* SlowClock.adjust(Duration.minutes(1));
    yield* Deferred.succeed(answer, undefined);
    expect(yield* Fiber.join(waiting)).toEqual({ modes: "approval-required/plan" });
  }),
);

/** Answers each request in order with a status, or drops the connection for "drop". */
const answering = (answers: ReadonlyArray<number | "drop">) => {
  let requests = 0;
  return HttpClient.make((request) => {
    const answer = answers[requests++];
    if (answer === undefined) return Effect.die("Unexpected retry");
    return answer === "drop"
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "ECONNRESET" }),
          }),
        )
      : Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("", { status: answer, headers: { "mcp-session-id": "session" } }),
          ),
        );
  });
};

it.effect.each([
  {
    name: "a session that never starts",
    answers: ["drop"],
    says: [/did not start a session/, /The call did not run there/, /Retry once/],
  },
  {
    name: "a gateway error before the session starts",
    answers: [502],
    says: [/answered HTTP 502 instead of T3 Code/, /The call did not run there/, /Retry once/],
  },
  {
    name: "a reply lost after the tool request left",
    answers: [200, 202, "drop"],
    says: [/dropped before its reply arrived/, /may still have run there/, /Retry a read once/],
  },
  {
    name: "a tunnel timeout on the tool request",
    answers: [200, 202, 524],
    says: [/answered HTTP 524 instead of T3 Code/, /may still have run there/, /Retry a read once/],
  },
] as const)("tells the agent what failed and whether to retry: $name", (failure) =>
  Effect.gen(function* () {
    const outcomes: Array<string | null> = [];
    const probe = yield* probeThrough(answering(failure.answers), {
      recordOutcome: (_environmentId, outcome) => Effect.sync(() => outcomes.push(outcome.error)),
    });
    const failed = yield* Effect.flip(probe);
    // Still the code RemoteDelegation follows again, unlike a revoked or expired link.
    expect(failed.code).toBe("orchestration_error");
    for (const said of failure.says) expect(failed.message).toMatch(said);
    // A lost transport says nothing lasting about the link, so the listing stays clean.
    expect(outcomes).toEqual([]);
  }),
);

it.effect(
  "maps JSON-RPC -32603 internal errors to orchestration_error (unknown outcome) and -32602 to invalid_request",
  () =>
    Effect.gen(function* () {
      const rpcHttp = (code: number, message: string) => {
        let n = 0;
        return HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                n++ < 2 ? "" : JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code, message } }),
                { status: 200, headers: { "mcp-session-id": "session" } },
              ),
            ),
          ),
        );
      };
      const internalErr = yield* Effect.flip(
        yield* probeThrough(rpcHttp(-32603, "Internal error after persist")),
      );
      expect(internalErr.code).toBe("orchestration_error");

      const invalidParamErr = yield* Effect.flip(
        yield* probeThrough(rpcHttp(-32602, "Tool 't3_peer_group_cas_commit' not found")),
      );
      expect(invalidParamErr.code).toBe("invalid_request");
    }),
);

const isWakeProbe = (url: string) => url.endsWith("/.well-known/t3/environment");

const rpcMethodOf = (request: { readonly body: unknown }): string | undefined => {
  const body = request.body as { readonly body?: Uint8Array } | undefined;
  if (!(body?.body instanceof Uint8Array)) return undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body.body)) as { readonly method?: string };
    return parsed.method;
  } catch {
    return undefined;
  }
};

it.effect("skips redundant wake probes across a 100-call burst to a managed box", () =>
  Effect.gen(function* () {
    const box = descriptorOf("environment-box", "Box");
    managedBoxes.set(box.environmentId, "https://peer.example");
    let wakeProbes = 0;
    let toolCalls = 0;
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        if (isWakeProbe(request.url)) {
          wakeProbes += 1;
          return HttpClientResponse.fromWeb(
            request,
            new Response('{"environmentId":"environment-box"}', { status: 200 }),
          );
        }
        const method = rpcMethodOf(request);
        if (method === "tools/call") toolCalls += 1;
        return HttpClientResponse.fromWeb(
          request,
          new Response(method === "tools/call" ? probeResult : "", {
            status: method === "notifications/initialized" ? 202 : 200,
            headers: { "mcp-session-id": "session" },
          }),
        );
      }),
    );

    const probe = yield* probeThrough(http);
    for (let i = 0; i < 100; i++) {
      // Advance 10 s every 25 calls (30 s total): each successful call refreshes the 30 s awake TTL.
      if (i > 0 && i % 25 === 0) yield* SlowClock.adjust("10 seconds");
      expect(yield* probe).toEqual({ modes: "approval-required/plan" });
    }
    expect(toolCalls).toBe(100);
    // 1 initial probe across 100 calls = 99% probe reduction (>95%).
    expect(wakeProbes).toBe(1);
  }).pipe(Effect.ensuring(Effect.sync(() => managedBoxes.clear()))),
);

it.effect(
  "wakes a managed box that pauses inside the 30 s cache window and delivers the tool call exactly once",
  () =>
    Effect.gen(function* () {
      const box = descriptorOf("environment-box", "Box");
      managedBoxes.set(box.environmentId, "https://peer.example");

      // Case 1: box pauses mid-TTL and links.resolve fails with PeerLinkError { reason: "unreachable" }.
      let paused = false;
      let wakeProbes = 0;
      let wakeAttemptsWhilePaused = 0;
      let toolCalls = 0;
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          if (isWakeProbe(request.url)) {
            wakeProbes += 1;
            if (paused) {
              wakeAttemptsWhilePaused += 1;
              if (wakeAttemptsWhilePaused === 1) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response("resuming", { status: 503, headers: { "retry-after": "2" } }),
                );
              }
              paused = false;
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response('{"environmentId":"environment-box"}', { status: 200 }),
            );
          }
          const method = rpcMethodOf(request);
          if (method === "tools/call") toolCalls += 1;
          return HttpClientResponse.fromWeb(
            request,
            new Response(method === "tools/call" ? probeResult : "", {
              status: method === "notifications/initialized" ? 202 : 200,
              headers: { "mcp-session-id": "session" },
            }),
          );
        }),
      );

      const probe = yield* probeThrough(http, {
        resolve: () =>
          paused
            ? Effect.fail(
                new PeerLinkError({
                  reason: "unreachable",
                  message: "Box did not answer at https://peer.example.",
                }),
              )
            : Effect.succeed({
                link: {
                  environmentId: box.environmentId,
                  label: box.label,
                  urls: ["https://peer.example"],
                  access: "auto",
                  linkedAt: DateTime.makeUnsafe(0),
                  expiresAt: DateTime.makeUnsafe(1),
                  lastReachedAt: null,
                  lastError: null,
                },
                url: "https://peer.example",
                token: "fixture",
                capabilities: box.capabilities,
              }),
      });

      // Warm the 30 s awake cache.
      expect(yield* probe).toEqual({ modes: "approval-required/plan" });
      expect(wakeProbes).toBe(1);
      expect(toolCalls).toBe(1);

      // Pause the box 10 s later (inside the 30 s window) and send a second call.
      yield* SlowClock.adjust("10 seconds");
      paused = true;
      toolCalls = 0;
      const callDuringPause = yield* probe.pipe(Effect.forkChild);
      yield* SlowClock.adjust("2 seconds");
      expect(yield* Fiber.join(callDuringPause)).toEqual({ modes: "approval-required/plan" });
      // Woken via 503 -> 200 and delivered exactly once.
      expect(toolCalls).toBe(1);
      expect(wakeProbes).toBe(3);

      // Case 2: box pauses mid-TTL and openSession fails with HTTP 503 (toolRequestSent: false).
      managedBoxes.delete(box.environmentId);
      managedBoxes.set(box.environmentId, "https://peer.example");
      let sessionPaused = false;
      let sessionWakeProbes = 0;
      let sessionWakeWhilePaused = 0;
      let sessionToolCalls = 0;
      const sessionHttp = HttpClient.make((request) =>
        Effect.sync(() => {
          if (isWakeProbe(request.url)) {
            sessionWakeProbes += 1;
            if (sessionPaused) {
              sessionWakeWhilePaused += 1;
              if (sessionWakeWhilePaused === 1) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response("resuming", { status: 503, headers: { "retry-after": "2" } }),
                );
              }
              sessionPaused = false;
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response('{"environmentId":"environment-box"}', { status: 200 }),
            );
          }
          const method = rpcMethodOf(request);
          if (sessionPaused && method === "initialize") {
            return HttpClientResponse.fromWeb(request, new Response("resuming", { status: 503 }));
          }
          if (method === "tools/call") sessionToolCalls += 1;
          return HttpClientResponse.fromWeb(
            request,
            new Response(method === "tools/call" ? probeResult : "", {
              status: method === "notifications/initialized" ? 202 : 200,
              headers: { "mcp-session-id": "session-2" },
            }),
          );
        }),
      );
      // Warm awake cache before building a fresh client with no cached MCP session.
      expect(yield* nukoWakeBox(sessionHttp, box.environmentId)).toBe("awake");
      expect(sessionWakeProbes).toBe(1);
      yield* SlowClock.adjust("10 seconds");
      sessionPaused = true;
      const freshProbe = yield* probeThrough(sessionHttp);
      const handshakeCall = yield* freshProbe.pipe(Effect.forkChild);
      yield* SlowClock.adjust("2 seconds");
      expect(yield* Fiber.join(handshakeCall)).toEqual({ modes: "approval-required/plan" });
      expect(sessionToolCalls).toBe(1);
      expect(sessionWakeProbes).toBe(3);
    }).pipe(Effect.ensuring(Effect.sync(() => managedBoxes.clear()))),
);

it.effect(
  "invalidates awake cache without retrying when 503 or transport drop occurs after tools/call is sent",
  () =>
    Effect.gen(function* () {
      const box = descriptorOf("environment-box", "Box");
      managedBoxes.set(box.environmentId, "https://peer.example");
      let wakeProbes = 0;
      let toolCalls = 0;
      let nextToolBehavior: "ok" | "503" | "drop" = "ok";

      const http = HttpClient.make((request) => {
        if (isWakeProbe(request.url)) {
          wakeProbes += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response('{"environmentId":"environment-box"}', { status: 200 }),
            ),
          );
        }
        const method = rpcMethodOf(request);
        if (method === "tools/call") {
          toolCalls += 1;
          const behavior = nextToolBehavior;
          nextToolBehavior = "ok";
          if (behavior === "503") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("resuming", { status: 503 })),
            );
          }
          if (behavior === "drop") {
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request, cause: "ECONNRESET" }),
              }),
            );
          }
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(method === "tools/call" ? probeResult : "", {
              status: method === "notifications/initialized" ? 202 : 200,
              headers: { "mcp-session-id": "session" },
            }),
          ),
        );
      });

      const probe = yield* probeThrough(http);

      // Call 1 warms the 30 s awake cache and caches the MCP session.
      expect(yield* probe).toEqual({ modes: "approval-required/plan" });
      expect(wakeProbes).toBe(1);
      expect(toolCalls).toBe(1);

      // Call 2: 503 AFTER tools/call was sent (toolRequestSent: true) -> never retried, cache invalidated.
      yield* SlowClock.adjust("5 seconds");
      toolCalls = 0;
      nextToolBehavior = "503";
      const gatewayFail = yield* Effect.flip(probe);
      expect(gatewayFail.code).toBe("orchestration_error");
      expect(gatewayFail.message).toMatch(/answered HTTP 503/);
      expect(gatewayFail.message).toMatch(/may still have run there/);
      expect(toolCalls).toBe(1);
      expect(wakeProbes).toBe(1);

      // Call 3 (still inside the original 30 s window) must re-probe because Call 2 invalidated the cache.
      toolCalls = 0;
      expect(yield* probe).toEqual({ modes: "approval-required/plan" });
      expect(toolCalls).toBe(1);
      expect(wakeProbes).toBe(2);

      // Call 4: transport drop AFTER tools/call was sent -> never retried, cache invalidated.
      yield* SlowClock.adjust("5 seconds");
      toolCalls = 0;
      nextToolBehavior = "drop";
      const dropFail = yield* Effect.flip(probe);
      expect(dropFail.code).toBe("orchestration_error");
      expect(dropFail.message).toMatch(/dropped before its reply arrived/);
      expect(toolCalls).toBe(1);
      expect(wakeProbes).toBe(2);

      // Call 5 (still inside the 30 s window) re-probes before calling.
      toolCalls = 0;
      expect(yield* probe).toEqual({ modes: "approval-required/plan" });
      expect(toolCalls).toBe(1);
      expect(wakeProbes).toBe(3);

      // Call 6: tools/call returns 404 and session renewal fails with 503 -> never replays tools/call, invalidates cache.
      yield* SlowClock.adjust("5 seconds");
      let renewBehavior: "ok" | "503" = "503";
      let renewToolCalls = 0;
      let renewWakeProbes = 0;
      let renewAttempt = 0;
      managedBoxes.delete(box.environmentId);
      managedBoxes.set(box.environmentId, "https://peer.example");
      const renewHttp = HttpClient.make((request) =>
        Effect.sync(() => {
          if (isWakeProbe(request.url)) {
            renewWakeProbes += 1;
            return HttpClientResponse.fromWeb(
              request,
              new Response('{"environmentId":"environment-box"}', { status: 200 }),
            );
          }
          const method = rpcMethodOf(request);
          if (method === "initialize") {
            renewAttempt += 1;
            if (renewAttempt === 2 && renewBehavior === "503") {
              return HttpClientResponse.fromWeb(request, new Response("resuming", { status: 503 }));
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response("", { status: 200, headers: { "mcp-session-id": `s-${renewAttempt}` } }),
            );
          }
          if (method === "tools/call") {
            renewToolCalls += 1;
            if (renewToolCalls === 2) {
              return HttpClientResponse.fromWeb(request, new Response("", { status: 404 }));
            }
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(method === "tools/call" ? probeResult : "", {
              status: method === "notifications/initialized" ? 202 : 200,
              headers: { "mcp-session-id": `s-${renewAttempt}` },
            }),
          );
        }),
      );
      const renewProbe = yield* probeThrough(renewHttp);
      expect(yield* renewProbe).toEqual({ modes: "approval-required/plan" });
      expect(renewWakeProbes).toBe(1);
      expect(renewToolCalls).toBe(1);

      const renewFail = yield* Effect.flip(renewProbe);
      expect(renewFail.code).toBe("orchestration_error");
      expect(renewFail.message).toMatch(/answered HTTP 503/);
      // Sent tools/call once (got 404), renewal failed with 503 -> no replay, cache invalidated.
      expect(renewToolCalls).toBe(2);
      expect(renewWakeProbes).toBe(1);

      renewBehavior = "ok";
      expect(yield* renewProbe).toEqual({ modes: "approval-required/plan" });
      expect(renewWakeProbes).toBe(2);
    }).pipe(Effect.ensuring(Effect.sync(() => managedBoxes.clear()))),
);

it.effect(
  "does not mark a replacement box URL awake when an in-flight call to the old URL finishes",
  () =>
    Effect.gen(function* () {
      const box = descriptorOf("environment-box", "Box");
      managedBoxes.set(box.environmentId, "https://old.example");
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const probedUrls: Array<string> = [];
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (isWakeProbe(request.url)) {
            probedUrls.push(request.url);
            return HttpClientResponse.fromWeb(
              request,
              new Response('{"environmentId":"environment-box"}', { status: 200 }),
            );
          }
          const method = rpcMethodOf(request);
          if (method === "tools/call") {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(method === "tools/call" ? probeResult : "", {
              status: method === "notifications/initialized" ? 202 : 200,
              headers: { "mcp-session-id": "session" },
            }),
          );
        }),
      );

      const probe = yield* probeThrough(http);
      const inflight = yield* probe.pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      expect(probedUrls).toEqual(["https://old.example/.well-known/t3/environment"]);

      managedBoxes.set(box.environmentId, "https://new.example");
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(inflight)).toEqual({ modes: "approval-required/plan" });

      expect(yield* nukoWakeBox(http, box.environmentId)).toBe("awake");
      expect(probedUrls).toEqual([
        "https://old.example/.well-known/t3/environment",
        "https://new.example/.well-known/t3/environment",
      ]);

      // Replacing the box while a cached attempt fails pre-send must not force-wake or retry on the replacement.
      const replacementUrls: Array<string> = [];
      let resolveCalls = 0;
      const replaceHttp = HttpClient.make((request) =>
        Effect.sync(() => {
          replacementUrls.push(request.url);
          return HttpClientResponse.fromWeb(
            request,
            new Response('{"environmentId":"environment-box"}', { status: 200 }),
          );
        }),
      );
      const failingProbe = yield* probeThrough(replaceHttp, {
        resolve: () =>
          Effect.suspend(() => {
            resolveCalls += 1;
            managedBoxes.set(box.environmentId, "https://replacement.example");
            return Effect.fail(
              new PeerLinkError({
                reason: "unreachable",
                message: "Old box did not answer.",
              }),
            );
          }),
      });
      const replaceFail = yield* Effect.flip(failingProbe);
      expect(replaceFail.code).toBe("orchestration_error");
      expect(resolveCalls).toBe(1);
      expect(replacementUrls).toEqual([]);

      // Two cached calls fail pre-send, forced-wake leader is interrupted, and box is replaced before follower resumes.
      managedBoxes.set(box.environmentId, "https://pre-handoff.example");
      const handoffWakeEntered = yield* Deferred.make<void>();
      const handoffWakeHold = yield* Deferred.make<void>();
      const bothInResolve = yield* Deferred.make<void>();
      const releaseResolve = yield* Deferred.make<void>();
      const handoffProbeUrls: Array<string> = [];
      let handoffWarmed = false;
      let inResolveCount = 0;
      const handoffHttp = HttpClient.make((request) =>
        Effect.gen(function* () {
          handoffProbeUrls.push(request.url);
          if (handoffWarmed) {
            yield* Deferred.succeed(handoffWakeEntered, undefined);
            yield* Deferred.await(handoffWakeHold);
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response('{"environmentId":"environment-box"}', { status: 200 }),
          );
        }),
      );
      expect(yield* nukoWakeBox(handoffHttp, box.environmentId)).toBe("awake");
      handoffWarmed = true;
      const handoffProbe = yield* probeThrough(handoffHttp, {
        resolve: () =>
          Effect.gen(function* () {
            inResolveCount += 1;
            if (inResolveCount === 2) yield* Deferred.succeed(bothInResolve, undefined);
            yield* Deferred.await(releaseResolve);
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: "Paused box did not answer.",
            });
          }),
      });
      const leaderCall = yield* handoffProbe.pipe(Effect.flip, Effect.forkChild);
      const followerCall = yield* handoffProbe.pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(bothInResolve);
      yield* Deferred.succeed(releaseResolve, undefined);
      yield* Deferred.await(handoffWakeEntered);
      yield* Effect.yieldNow;
      managedBoxes.set(box.environmentId, "https://post-handoff.example");
      yield* Fiber.interrupt(leaderCall);
      const followerErr = yield* Fiber.join(followerCall);
      expect(followerErr.code).toBe("orchestration_error");
      expect(handoffProbeUrls).toEqual([
        "https://pre-handoff.example/.well-known/t3/environment",
        "https://pre-handoff.example/.well-known/t3/environment",
      ]);
    }).pipe(Effect.ensuring(Effect.sync(() => managedBoxes.clear()))),
);
