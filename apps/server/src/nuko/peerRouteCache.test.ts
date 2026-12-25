import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import { makeNukoAskSourcePort } from "./askSourcePort.ts";
import { managedBoxes } from "./boxes/registry.ts";
import {
  clearNukoPeerWaiting,
  hasNukoPeerWaiting,
  makeNukoPeerRouteCache,
  noteNukoPeerReset,
  NUKO_PEER_ROUTE_CACHE_TTL_MS,
  NukoPeerIdleProbe,
  nukoIsIdempotentPeerRead,
  setNukoPeerWaiting,
} from "./peerRouteCache.ts";

const ResultSchema = Schema.Struct({ ok: Schema.Boolean });
const hereDescriptor = descriptorOf("environment-home", "Home");
const layerHere = Layer.succeed(
  ServerEnvironment.ServerEnvironment,
  ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(hereDescriptor.environmentId),
    getDescriptor: Effect.succeed(hereDescriptor),
  }),
);

const resolvedFor = (
  envId: EnvironmentId,
  url: string,
  token: string,
  generation: string,
  expiresAtMs = 3_600_000,
): PeerLinks.ResolvedPeerLink => ({
  link: {
    environmentId: envId,
    label: "Peer",
    urls: [url],
    access: "full-access",
    linkedAt: DateTime.makeUnsafe(0),
    expiresAt: DateTime.makeUnsafe(expiresAtMs),
    lastReachedAt: null,
    lastError: null,
  },
  url,
  token,
  generation,
  capabilities: hereDescriptor.capabilities,
});

const peerLinksLayer = (
  generation: () => Effect.Effect<Option.Option<string>, PeerLinkError>,
  resolve: () => Effect.Effect<PeerLinks.ResolvedPeerLink, PeerLinkError>,
) => {
  const unconfigured = new PeerLinkError({
    reason: "disabled",
    message: "Not configured in test.",
  });
  return Layer.succeed(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.of({
      link: () => Effect.fail(unconfigured),
      linkUnlessLinked: () => Effect.fail(unconfigured),
      list: Effect.succeed([]),
      names: Effect.succeed([]),
      get: () => Effect.succeedNone,
      generation,
      unlink: () => Effect.fail(unconfigured),
      resolve,
      recordOutcome: () => Effect.void,
      recordExpiry: () => Effect.void,
    }),
  );
};

const okToolBody = JSON.stringify({
  result: { content: [{ type: "text", text: '{"ok":true}' }] },
});

const jsonResponse = (
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  status: number,
  body: string,
  headers: Record<string, string> = {},
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(body, {
      status,
      headers: { "content-type": "application/json", ...headers },
    }),
  );

const makeSubjectOffer = (
  botThreadId: ThreadId,
  overrides: {
    readonly questionId?: string;
    readonly status?: "open" | "answered" | "closed";
    readonly question?: string;
  } = {},
) => ({
  botThreadId,
  subjectKey: "subject:pr-1",
  card: {
    questionId: overrides.questionId ?? "q-1",
    status: overrides.status ?? ("open" as const),
    owner: "Bot",
    createdAt: "2026-12-25T00:00:00.000Z",
    question: overrides.question ?? "Merge?",
    options: [{ label: "Yes" }],
    multiSelect: false,
  },
});

const makeLinkSummary = (
  environmentId: EnvironmentId,
  label: string,
  status: "reachable" | "unreachable",
) => ({
  environmentId,
  label,
  access: "full-access" as const,
  status,
  urls: [`https://${label.toLowerCase()}.example`],
  linkedAt: "2026-12-25T00:00:00.000Z",
  expiresAt: "2026-12-26T00:00:00.000Z",
  lastReachedAt: null,
  lastError: null,
});

describe("Nuko peer route cache, retry rules, and shared down-peer probes", () => {
  it.effect(
    "caches routes for 30 s keyed by (environmentId, linkGeneration) and invalidates on rotation or unlink",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-cache-1");
        let currentGen: Option.Option<string> = Option.some("gen-1");
        let resolveCalls = 0;
        const cache = makeNukoPeerRouteCache();
        const links: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "generation"> = {
          generation: () => Effect.succeed(currentGen),
          resolve: () =>
            Effect.sync(() => {
              resolveCalls += 1;
              const g = Option.getOrElse(currentGen, () => "none");
              return resolvedFor(envId, `https://peer-${resolveCalls}.example`, `tok-${g}`, g);
            }),
        };

        const first = yield* cache.resolve(links, envId);
        assert.isFalse(first.fromCache);
        assert.strictEqual(resolveCalls, 1);

        yield* TestClock.adjust("10 seconds");
        const second = yield* cache.resolve(links, envId);
        assert.isTrue(second.fromCache);
        assert.strictEqual(second.resolved.url, first.resolved.url);
        assert.strictEqual(resolveCalls, 1);

        currentGen = Option.some("gen-2");
        const rotated = yield* cache.resolve(links, envId);
        assert.isFalse(rotated.fromCache);
        assert.strictEqual(rotated.resolved.token, "tok-gen-2");
        assert.strictEqual(resolveCalls, 2);

        yield* TestClock.adjust(`${NUKO_PEER_ROUTE_CACHE_TTL_MS} millis`);
        const expired = yield* cache.resolve(links, envId);
        assert.isFalse(expired.fromCache);
        assert.strictEqual(resolveCalls, 3);

        const unlinkedLinks: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "generation"> = {
          generation: () => Effect.succeedNone,
          resolve: () =>
            Effect.fail(new PeerLinkError({ reason: "unknown_link", message: "Not linked." })),
        };
        const unlinked = yield* Effect.flip(cache.resolve(unlinkedLinks, envId));
        assert.strictEqual(unlinked.reason, "unknown_link");
      }),
  );

  it.effect(
    "retries once immediately after 401 on a cached route even for a send, and retries non-401 errors only for idempotent reads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const envId = EnvironmentId.make("env-retry-1");
          let resolveCount = 0;
          let currentUrl = "https://stale.example";
          let sendCalls = 0;
          let readCalls = 0;
          let failStaleWith: "401" | "502" | "transport" | "none" = "none";

          const http = HttpClient.make((request) =>
            Effect.suspend(() => {
              const body =
                request.body._tag === "Uint8Array"
                  ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                      readonly method: string;
                      readonly params?: { readonly name?: string };
                    })
                  : { method: "" };
              if (body.method === "initialize") {
                if (request.url.startsWith("https://stale.example") && failStaleWith === "401") {
                  return Effect.succeed(jsonResponse(request, 401, "{}"));
                }
                return Effect.succeed(
                  jsonResponse(request, 200, "{}", { "mcp-session-id": `sess-${request.url}` }),
                );
              }
              if (body.method === "notifications/initialized") {
                return Effect.succeed(jsonResponse(request, 200, "{}"));
              }
              const toolName = body.params?.name;
              if (toolName === "t3_thread_send") sendCalls += 1;
              if (toolName === "t3_thread_read") readCalls += 1;
              if (request.url.startsWith("https://stale.example")) {
                if (failStaleWith === "401") {
                  return Effect.succeed(jsonResponse(request, 401, "{}"));
                }
                if (failStaleWith === "502") {
                  return Effect.succeed(jsonResponse(request, 502, "bad gateway"));
                }
                if (failStaleWith === "transport") {
                  return Effect.fail(
                    new HttpClientError.HttpClientError({
                      reason: new HttpClientError.TransportError({
                        request,
                        cause: new Error("ECONNRESET"),
                      }),
                    }),
                  );
                }
              }
              return Effect.succeed(jsonResponse(request, 200, okToolBody));
            }),
          );

          const linksLayer = peerLinksLayer(
            () => Effect.succeedSome("gen-1"),
            () =>
              Effect.sync(() => {
                resolveCount += 1;
                return resolvedFor(envId, currentUrl, "tok-1", "gen-1");
              }),
          );

          const context = yield* Layer.build(
            PeerMcpClient.layer.pipe(
              Layer.provide(
                Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, http), layerHere, linksLayer),
              ),
            ),
          );
          const client = Context.get(context, PeerMcpClient.PeerMcpClient);
          const limits = {
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };

          const warm = yield* client.call({
            environmentId: envId,
            tool: "t3_thread_read",
            arguments: { threadId: "t-1" },
            limits,
            success: ResultSchema,
          });
          assert.isTrue(warm.ok);
          assert.strictEqual(resolveCount, 1);

          failStaleWith = "401";
          currentUrl = "https://fresh-401.example";
          sendCalls = 0;
          const sendAfter401 = yield* client.call({
            environmentId: envId,
            tool: "t3_thread_send",
            arguments: { threadId: "t-1", message: "hello" },
            limits,
            success: ResultSchema,
          });
          assert.isTrue(sendAfter401.ok);
          assert.strictEqual(resolveCount, 2);
          assert.strictEqual(sendCalls, 2);

          currentUrl = "https://stale.example";
          failStaleWith = "none";
          yield* TestClock.adjust("31 seconds");
          yield* client.call({
            environmentId: envId,
            tool: "t3_thread_read",
            arguments: { threadId: "t-1" },
            limits,
            success: ResultSchema,
          });
          assert.strictEqual(resolveCount, 3);

          failStaleWith = "502";
          currentUrl = "https://fresh-read.example";
          readCalls = 0;
          const readAfter502 = yield* client.call({
            environmentId: envId,
            tool: "t3_thread_read",
            arguments: { threadId: "t-1" },
            limits,
            success: ResultSchema,
          });
          assert.isTrue(readAfter502.ok);
          assert.strictEqual(resolveCount, 4);
          assert.strictEqual(readCalls, 2);

          currentUrl = "https://stale.example";
          failStaleWith = "none";
          yield* TestClock.adjust("31 seconds");
          yield* client.call({
            environmentId: envId,
            tool: "t3_thread_read",
            arguments: { threadId: "t-1" },
            limits,
            success: ResultSchema,
          });
          assert.strictEqual(resolveCount, 5);

          failStaleWith = "502";
          currentUrl = "https://fresh-send.example";
          sendCalls = 0;
          const failedSend = yield* Effect.flip(
            client.call({
              environmentId: envId,
              tool: "t3_thread_send",
              arguments: { threadId: "t-1", message: "do not double send" },
              limits,
              success: ResultSchema,
            }),
          );
          assert.strictEqual(failedSend.code, "orchestration_error");
          assert.strictEqual(sendCalls, 1);
          assert.strictEqual(resolveCount, 5);

          assert.isTrue(nukoIsIdempotentPeerRead("t3_pending_request", { action: "read" }));
          assert.isFalse(nukoIsIdempotentPeerRead("t3_pending_request", { action: "respond" }));
          assert.isTrue(nukoIsIdempotentPeerRead("t3_bot_linked_shared_ask", { action: "read" }));
          assert.isFalse(nukoIsIdempotentPeerRead("t3_bot_linked_shared_ask", { action: "find" }));
          assert.isFalse(nukoIsIdempotentPeerRead("t3_bot_linked_shared_ask", { action: "offer" }));
          assert.isFalse(nukoIsIdempotentPeerRead("nuko_bot_relay", {}));
        }),
      ),
  );

  it.effect(
    "shares one 1 s down-peer check across concurrent callers and delivers a waiting result within 5 s when a machine returns after 10 minutes offline",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-recover-1");
        clearNukoPeerWaiting("test-wait");
        let online = false;
        let probeCalls = 0;
        const cache = makeNukoPeerRouteCache();
        const unreachable = new PeerLinkError({ reason: "unreachable", message: "Peer offline." });

        const links: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "generation"> = {
          generation: () => Effect.succeedSome("gen-1"),
          resolve: () =>
            Effect.gen(function* () {
              probeCalls += 1;
              if (!online) {
                yield* Effect.sleep("10 seconds");
                return yield* unreachable;
              }
              return resolvedFor(envId, "https://peer-back.example", "tok-1", "gen-1");
            }),
        };

        const initialFive = yield* Effect.forkChild(
          Effect.all(
            Array.from({ length: 5 }, () => Effect.exit(cache.resolve(links, envId))),
            { concurrency: "unbounded" },
          ).pipe(Effect.provideService(NukoPeerIdleProbe, true)),
        );
        yield* TestClock.adjust("10 seconds");
        const firstExits = yield* Fiber.join(initialFive);
        assert.strictEqual(probeCalls, 1);
        assert.isTrue(firstExits.every(Exit.isFailure));

        for (let step = 0; step < 118; step += 1) {
          yield* TestClock.adjust("5 seconds");
          const tickFiber = yield* Effect.forkChild(
            Effect.exit(cache.resolve(links, envId)).pipe(
              Effect.provideService(NukoPeerIdleProbe, true),
            ),
          );
          yield* TestClock.adjust("1 second");
          const exit = yield* Fiber.join(tickFiber);
          assert.isTrue(Exit.isFailure(exit));
        }

        const probesDuringTenMinIdle = probeCalls;
        assert.isBelow(probesDuringTenMinIdle, 20);

        const cameBackAt = yield* Clock.currentTimeMillis;
        online = true;
        setNukoPeerWaiting("test-wait", new Set([envId]));
        let recoveredAt: number | undefined;
        for (let waitSec = 0; waitSec <= 5; waitSec += 1) {
          const attempt = yield* Effect.exit(cache.resolve(links, envId));
          if (Exit.isSuccess(attempt)) {
            recoveredAt = yield* Clock.currentTimeMillis;
            assert.strictEqual(attempt.value.resolved.url, "https://peer-back.example");
            break;
          }
          yield* TestClock.adjust("1 second");
        }
        clearNukoPeerWaiting("test-wait");
        assert.isDefined(recoveredAt);
        assert.isAtMost(recoveredAt! - cameBackAt, 5_000);
      }).pipe(Effect.ensuring(Effect.sync(() => clearNukoPeerWaiting("test-wait")))),
  );

  it.effect("keeps managed boxes on full wake resolution while caching positive routes", () =>
    Effect.gen(function* () {
      const boxEnv = EnvironmentId.make("env-box-cache");
      managedBoxes.set(boxEnv, "https://box.example");
      let resolveCalls = 0;
      const cache = makeNukoPeerRouteCache();
      const links: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "generation"> = {
        generation: () => Effect.succeedSome("gen-box"),
        resolve: () =>
          Effect.gen(function* () {
            resolveCalls += 1;
            if (resolveCalls === 1) {
              return yield* new PeerLinkError({ reason: "unreachable", message: "Box waking." });
            }
            return resolvedFor(boxEnv, "https://box.example", "tok-box", "gen-box");
          }),
      };

      const first = yield* Effect.flip(cache.resolve(links, boxEnv));
      assert.strictEqual(first.reason, "unreachable");
      const second = yield* cache.resolve(links, boxEnv);
      assert.isFalse(second.fromCache);
      assert.strictEqual(resolveCalls, 2);
      const third = yield* cache.resolve(links, boxEnv);
      assert.isTrue(third.fromCache);
      assert.strictEqual(resolveCalls, 2);
    }).pipe(Effect.ensuring(Effect.sync(() => managedBoxes.delete("env-box-cache")))),
  );

  it.effect(
    "offers unconfirmed or changed cards every 5 s through the shared 1 s check without waiting 60 s",
    () =>
      Effect.gen(function* () {
        const homeEnv = EnvironmentId.make("env-home");
        const peerA = EnvironmentId.make("env-offer-wait-a");
        const botId = ThreadId.make("bot-1");
        let peerReachable = false;
        let listCalls = 0;
        let offerCalls = 0;
        let resolveProbes = 0;
        const routeCache = makeNukoPeerRouteCache();
        const unreachable = new PeerLinkError({ reason: "unreachable", message: "Offline" });
        const peerLinks: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "generation"> = {
          generation: () => Effect.succeedSome("gen-a"),
          resolve: () =>
            Effect.gen(function* () {
              resolveProbes += 1;
              if (!peerReachable) {
                yield* Effect.sleep("10 seconds");
                return yield* unreachable;
              }
              return resolvedFor(peerA, "https://a.example", "tok-a", "gen-a");
            }),
        };

        const scope = { environmentId: homeEnv } as McpInvocationScope;
        const port = makeNukoAskSourcePort({
          environmentId: homeEnv,
          threads: {
            getThreadShell: () => Effect.succeed(null),
            getThreadRecords: () => Effect.die("unused"),
            dispatch: () => Effect.die("unused"),
          },
          forwarding: {
            call: (() => {
              offerCalls += 1;
              return Effect.succeed({});
            }) as never,
            readThread: () => Effect.die("unused"),
            links: () =>
              Effect.sync(() => {
                listCalls += 1;
                return {
                  links: [
                    makeLinkSummary(peerA, "PeerA", peerReachable ? "reachable" : "unreachable"),
                  ],
                } as never;
              }),
          },
          scopeFor: () => Effect.succeed(scope),
          linkNames: () => Effect.succeed([{ environmentId: peerA, label: "PeerA" }]),
          linkGeneration: () => Effect.succeedSome("gen-a"),
        });

        const openOffer = [makeSubjectOffer(botId)];
        yield* port.offerSubjects!(openOffer);
        assert.strictEqual(listCalls, 1);
        assert.strictEqual(offerCalls, 0);
        assert.isTrue(hasNukoPeerWaiting(peerA));

        const downFirst = yield* Effect.forkChild(
          Effect.exit(routeCache.resolve(peerLinks, peerA)),
        );
        yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(downFirst)));
        assert.strictEqual(resolveProbes, 1);

        yield* TestClock.adjust("5 seconds");
        const downShared = yield* Effect.forkChild(
          Effect.all(
            [
              Effect.exit(routeCache.resolve(peerLinks, peerA)),
              Effect.exit(routeCache.resolve(peerLinks, peerA)),
            ],
            { concurrency: "unbounded" },
          ),
        );
        yield* TestClock.adjust("1 second");
        const sharedExits = yield* Fiber.join(downShared);
        assert.strictEqual(resolveProbes, 2);
        assert.isTrue(sharedExits.every(Exit.isFailure));

        peerReachable = true;
        yield* TestClock.adjust("5 seconds");
        const recovered = yield* routeCache.resolve(peerLinks, peerA);
        assert.strictEqual(recovered.resolved.url, "https://a.example");
        yield* port.offerSubjects!(openOffer);
        assert.strictEqual(listCalls, 2);
        assert.strictEqual(offerCalls, 1);
        assert.isFalse(hasNukoPeerWaiting(peerA));

        yield* TestClock.adjust("5 seconds");
        const changedOffer = [makeSubjectOffer(botId, { status: "answered" })];
        yield* port.offerSubjects!(changedOffer);
        assert.strictEqual(listCalls, 3);
        assert.strictEqual(offerCalls, 2);
      }).pipe(Effect.ensuring(Effect.sync(() => clearNukoPeerWaiting("askSource")))),
  );

  it.effect(
    "makes zero forwarding.links or offer calls within 60 s when every card is confirmed and peers stayed reachable",
    () =>
      Effect.gen(function* () {
        const homeEnv = EnvironmentId.make("env-home");
        const peerA = EnvironmentId.make("env-steady-a");
        const botId = ThreadId.make("bot-1");
        let listCalls = 0;
        let offerCalls = 0;
        const scope = { environmentId: homeEnv } as McpInvocationScope;
        const port = makeNukoAskSourcePort({
          environmentId: homeEnv,
          threads: {
            getThreadShell: () => Effect.succeed(null),
            getThreadRecords: () => Effect.die("unused"),
            dispatch: () => Effect.die("unused"),
          },
          forwarding: {
            call: (() => {
              offerCalls += 1;
              return Effect.succeed({});
            }) as never,
            readThread: () => Effect.die("unused"),
            links: () =>
              Effect.sync(() => {
                listCalls += 1;
                return { links: [makeLinkSummary(peerA, "PeerA", "reachable")] } as never;
              }),
          },
          scopeFor: () => Effect.succeed(scope),
          linkNames: () => Effect.succeed([{ environmentId: peerA, label: "PeerA" }]),
          linkGeneration: () => Effect.succeedSome("gen-steady"),
        });

        const offers = [makeSubjectOffer(botId)];
        yield* port.offerSubjects!(offers);
        assert.strictEqual(listCalls, 1);
        assert.strictEqual(offerCalls, 1);

        yield* TestClock.adjust("20 seconds");
        yield* port.offerSubjects!(offers);
        yield* TestClock.adjust("20 seconds");
        yield* port.offerSubjects!(offers);
        assert.strictEqual(listCalls, 1);
        assert.strictEqual(offerCalls, 1);

        yield* TestClock.adjust("20 seconds");
        yield* port.offerSubjects!(offers);
        assert.strictEqual(listCalls, 2);
        assert.strictEqual(offerCalls, 1);
      }).pipe(Effect.ensuring(Effect.sync(() => clearNukoPeerWaiting("askSource")))),
  );

  it.effect(
    "re-offers everything at the first check without waiting 60 s after a peer was unreachable or rotated link generation",
    () =>
      Effect.gen(function* () {
        const homeEnv = EnvironmentId.make("env-home");
        const peerA = EnvironmentId.make("env-reset-a");
        const botId = ThreadId.make("bot-1");
        let listCalls = 0;
        let offerCalls = 0;
        let generation = "gen-1";
        const scope = { environmentId: homeEnv } as McpInvocationScope;
        const port = makeNukoAskSourcePort({
          environmentId: homeEnv,
          threads: {
            getThreadShell: () => Effect.succeed(null),
            getThreadRecords: () => Effect.die("unused"),
            dispatch: () => Effect.die("unused"),
          },
          forwarding: {
            call: (() => {
              offerCalls += 1;
              return Effect.succeed({});
            }) as never,
            readThread: () => Effect.die("unused"),
            links: () =>
              Effect.sync(() => {
                listCalls += 1;
                return { links: [makeLinkSummary(peerA, "PeerA", "reachable")] } as never;
              }),
          },
          scopeFor: () => Effect.succeed(scope),
          linkNames: () => Effect.succeed([{ environmentId: peerA, label: "PeerA" }]),
          linkGeneration: () => Effect.sync(() => Option.some(generation)),
        });

        const offers = [makeSubjectOffer(botId)];
        yield* port.offerSubjects!(offers);
        assert.strictEqual(listCalls, 1);
        assert.strictEqual(offerCalls, 1);

        noteNukoPeerReset(peerA);
        yield* TestClock.adjust("5 seconds");
        yield* port.offerSubjects!(offers);
        assert.strictEqual(listCalls, 2);
        assert.strictEqual(offerCalls, 2);

        generation = "gen-2";
        yield* TestClock.adjust("5 seconds");
        yield* port.offerSubjects!(offers);
        assert.strictEqual(listCalls, 3);
        assert.strictEqual(offerCalls, 3);
      }).pipe(Effect.ensuring(Effect.sync(() => clearNukoPeerWaiting("askSource")))),
  );

  it.effect(
    "re-offers a confirmed card immediately on the next check when a peer restarts right after confirming (HTTP 404 session loss)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const homeEnv = EnvironmentId.make("env-home");
          const peerA = EnvironmentId.make("env-restart-a");
          const botId = ThreadId.make("bot-1");
          let serverBoot = 1;
          let activeSessionOnPeer = "";
          let listCalls = 0;
          let offerCalls = 0;

          const http = HttpClient.make((request) =>
            Effect.suspend(() => {
              const body =
                request.body._tag === "Uint8Array"
                  ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                      readonly method: string;
                    })
                  : { method: "" };
              if (body.method === "initialize") {
                activeSessionOnPeer = `sess-boot-${serverBoot}`;
                return Effect.succeed(
                  jsonResponse(request, 200, "{}", { "mcp-session-id": activeSessionOnPeer }),
                );
              }
              if (body.method === "notifications/initialized") {
                return Effect.succeed(jsonResponse(request, 200, "{}"));
              }
              if (request.headers["mcp-session-id"] !== activeSessionOnPeer) {
                return Effect.succeed(jsonResponse(request, 404, "{}"));
              }
              return Effect.succeed(jsonResponse(request, 200, okToolBody));
            }),
          );

          const linksLayer = peerLinksLayer(
            () => Effect.succeedSome("gen-restart"),
            () =>
              Effect.succeed(resolvedFor(peerA, "https://restart.example", "tok-r", "gen-restart")),
          );

          const context = yield* Layer.build(
            PeerMcpClient.layer.pipe(
              Layer.provide(
                Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, http), layerHere, linksLayer),
              ),
            ),
          );
          const client = Context.get(context, PeerMcpClient.PeerMcpClient);
          const limits = {
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };

          const scope = { environmentId: homeEnv } as McpInvocationScope;
          const port = makeNukoAskSourcePort({
            environmentId: homeEnv,
            threads: {
              getThreadShell: () => Effect.succeed(null),
              getThreadRecords: () => Effect.die("unused"),
              dispatch: () => Effect.die("unused"),
            },
            forwarding: {
              call: (() =>
                client
                  .call({
                    environmentId: peerA,
                    tool: "nuko_shared_ask",
                    arguments: { action: "offer" },
                    limits,
                    success: ResultSchema,
                  })
                  .pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        offerCalls += 1;
                      }),
                    ),
                    Effect.as({}),
                  )) as never,
              readThread: () => Effect.die("unused"),
              links: () =>
                Effect.sync(() => {
                  listCalls += 1;
                  return { links: [makeLinkSummary(peerA, "PeerA", "reachable")] } as never;
                }),
            },
            scopeFor: () => Effect.succeed(scope),
            linkNames: () => Effect.succeed([{ environmentId: peerA, label: "PeerA" }]),
            linkGeneration: () => Effect.succeedSome("gen-restart"),
          });

          const offers = [makeSubjectOffer(botId)];
          yield* port.offerSubjects!(offers);
          assert.strictEqual(listCalls, 1);
          assert.strictEqual(offerCalls, 1);

          const restartAt = yield* Clock.currentTimeMillis;
          serverBoot = 2;
          activeSessionOnPeer = "";

          yield* TestClock.adjust("1 second");
          yield* client.call({
            environmentId: peerA,
            tool: "t3_thread_read",
            arguments: { threadId: "t-1" },
            limits,
            success: ResultSchema,
          });

          yield* TestClock.adjust("4 seconds");
          yield* port.offerSubjects!(offers);
          const reofferedAt = yield* Clock.currentTimeMillis;
          assert.strictEqual(listCalls, 2);
          assert.strictEqual(offerCalls, 2);
          assert.isAtMost(reofferedAt - restartAt, 5_000);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => clearNukoPeerWaiting("askSource")))),
  );

  it.effect(
    "drops stale acks on single-card offerSubject after peer reset, on findSubject unreachable, and on peer rename",
    () =>
      Effect.gen(function* () {
        const homeEnv = EnvironmentId.make("env-home");
        const peerA = EnvironmentId.make("env-s236-a");
        const botId = ThreadId.make("bot-1");
        let listCalls = 0;
        let offerCalls = 0;
        let peerLabel = "PeerA";
        let peerStatus: "reachable" | "unreachable" = "reachable";
        const scope = { environmentId: homeEnv } as McpInvocationScope;
        const port = makeNukoAskSourcePort({
          environmentId: homeEnv,
          threads: {
            getThreadShell: () => Effect.succeed(null),
            getThreadRecords: () => Effect.die("unused"),
            dispatch: () => Effect.die("unused"),
          },
          forwarding: {
            call: (() => {
              offerCalls += 1;
              return Effect.succeed({});
            }) as never,
            readThread: () => Effect.die("unused"),
            links: () =>
              Effect.sync(() => {
                listCalls += 1;
                return { links: [makeLinkSummary(peerA, peerLabel, peerStatus)] } as never;
              }),
          },
          scopeFor: () => Effect.succeed(scope),
          linkNames: () => Effect.sync(() => [{ environmentId: peerA, label: peerLabel }]),
          linkGeneration: () => Effect.succeedSome("gen-s236"),
        });

        const offer1 = makeSubjectOffer(botId, { questionId: "q-1" });
        const offer2 = makeSubjectOffer(botId, { questionId: "q-2" });
        yield* port.offerSubjects!([offer1]);
        assert.strictEqual(listCalls, 1);
        assert.strictEqual(offerCalls, 1);

        noteNukoPeerReset(peerA);
        yield* port.offerSubject!(botId, offer2.subjectKey, offer2.card);
        assert.strictEqual(listCalls, 2);
        assert.strictEqual(offerCalls, 2);

        yield* port.offerSubjects!([offer1, offer2]);
        assert.strictEqual(listCalls, 3);
        assert.strictEqual(offerCalls, 3);

        peerStatus = "unreachable";
        yield* port.findSubject!(botId, offer1.subjectKey);
        peerStatus = "reachable";
        yield* port.offerSubjects!([offer1]);
        assert.strictEqual(listCalls, 5);
        assert.strictEqual(offerCalls, 4);

        peerLabel = "PeerA-Renamed";
        yield* port.offerSubjects!([offer1]);
        assert.strictEqual(listCalls, 6);
      }).pipe(Effect.ensuring(Effect.sync(() => clearNukoPeerWaiting("askSource")))),
  );

  it.effect("cleans up cached route and session when a fresh retry fails or on HTTP 403/429", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-s4-cleanup");
        let resolveCount = 0;
        let initCount = 0;
        let statusToReturn = 200;

        const http = HttpClient.make((request) =>
          Effect.suspend(() => {
            const body =
              request.body._tag === "Uint8Array"
                ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                    readonly method: string;
                  })
                : { method: "" };
            if (body.method === "initialize") {
              initCount += 1;
              return Effect.succeed(
                jsonResponse(request, 200, "{}", { "mcp-session-id": `sess-${initCount}` }),
              );
            }
            if (body.method === "notifications/initialized") {
              return Effect.succeed(jsonResponse(request, 200, "{}"));
            }
            return Effect.succeed(
              jsonResponse(request, statusToReturn, statusToReturn === 200 ? okToolBody : "{}"),
            );
          }),
        );

        const linksLayer = peerLinksLayer(
          () => Effect.succeedSome("gen-s4"),
          () =>
            Effect.sync(() => {
              resolveCount += 1;
              return resolvedFor(envId, "https://s4.example", "tok-s4", "gen-s4");
            }),
        );

        const context = yield* Layer.build(
          PeerMcpClient.layer.pipe(
            Layer.provide(
              Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, http), layerHere, linksLayer),
            ),
          ),
        );
        const client = Context.get(context, PeerMcpClient.PeerMcpClient);
        const limits = {
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
        };

        yield* client.call({
          environmentId: envId,
          tool: "t3_thread_read",
          arguments: { threadId: "t-1" },
          limits,
          success: ResultSchema,
        });
        assert.strictEqual(resolveCount, 1);
        assert.strictEqual(initCount, 1);

        statusToReturn = 502;
        yield* Effect.flip(
          client.call({
            environmentId: envId,
            tool: "t3_thread_read",
            arguments: { threadId: "t-1" },
            limits,
            success: ResultSchema,
          }),
        );
        assert.strictEqual(resolveCount, 2);
        assert.strictEqual(initCount, 2);

        statusToReturn = 200;
        yield* client.call({
          environmentId: envId,
          tool: "t3_thread_read",
          arguments: { threadId: "t-1" },
          limits,
          success: ResultSchema,
        });
        assert.strictEqual(resolveCount, 3);
        assert.strictEqual(initCount, 3);

        statusToReturn = 429;
        yield* Effect.flip(
          client.call({
            environmentId: envId,
            tool: "t3_thread_send",
            arguments: { threadId: "t-1", message: "hi" },
            limits,
            success: ResultSchema,
          }),
        );
        statusToReturn = 200;
        yield* client.call({
          environmentId: envId,
          tool: "t3_thread_read",
          arguments: { threadId: "t-1" },
          limits,
          success: ResultSchema,
        });
        assert.strictEqual(resolveCount, 4);
        assert.strictEqual(initCount, 4);
      }),
    ),
  );
});
