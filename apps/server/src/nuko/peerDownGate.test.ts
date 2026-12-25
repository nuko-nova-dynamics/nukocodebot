import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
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
  makeNukoDownPeerGate,
  noteNukoPeerReset,
  NukoPeerCoalescedProbe,
  NukoPeerIdleProbe,
  setNukoPeerWaiting,
} from "./peerDownGate.ts";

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
    question: overrides.question ?? "Ship it?",
    options: [{ label: "Yes" }, { label: "No" }],
    multiSelect: false,
  },
});

describe("peerDownGate", () => {
  it.effect(
    "never caches positive routes or sends a bearer token to an impostor address, even under coalesced probes and concurrent recovery",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const envId = EnvironmentId.make("env-security-1");
          let isImpostor = false;
          let resolveCalls = 0;
          const impostorBearers: Array<string> = [];

          const http = HttpClient.make((request) =>
            Effect.suspend(() => {
              const auth = request.headers.authorization;
              if (isImpostor && auth !== undefined) {
                impostorBearers.push(auth);
              }
              const body =
                request.body._tag === "Uint8Array"
                  ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                      readonly method: string;
                    })
                  : { method: "" };
              if (body.method === "initialize") {
                return Effect.succeed(
                  jsonResponse(request, 200, "{}", { "mcp-session-id": "sess-sec-1" }),
                );
              }
              if (body.method === "notifications/initialized") {
                return Effect.succeed(jsonResponse(request, 200, "{}"));
              }
              return Effect.succeed(jsonResponse(request, 200, okToolBody));
            }),
          );

          const linksLayer = peerLinksLayer(
            () => Effect.succeedSome("gen-sec"),
            () =>
              Effect.suspend(() => {
                resolveCalls += 1;
                if (isImpostor) {
                  return Effect.fail(
                    new PeerLinkError({
                      reason: "unreachable",
                      message: "Peer did not answer as expected.",
                    }),
                  );
                }
                return Effect.succeed(
                  resolvedFor(envId, "https://peer-sec.example", "secret-token", "gen-sec"),
                );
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

          const first = yield* client
            .call({
              environmentId: envId,
              tool: "t3_thread_read",
              arguments: { threadId: "t-1" },
              limits,
              success: ResultSchema,
            })
            .pipe(Effect.provideService(NukoPeerCoalescedProbe, true));
          assert.isTrue(first.ok);
          assert.strictEqual(resolveCalls, 1);

          isImpostor = true;
          const blocked = yield* Effect.flip(
            client
              .call({
                environmentId: envId,
                tool: "t3_thread_read",
                arguments: { threadId: "t-1" },
                limits,
                success: ResultSchema,
              })
              .pipe(Effect.provideService(NukoPeerCoalescedProbe, true)),
          );
          assert.strictEqual(blocked.code, "orchestration_error");
          assert.strictEqual(resolveCalls, 2);
          assert.deepStrictEqual(impostorBearers, []);

          const gate = makeNukoDownPeerGate();
          const releaseLeader = yield* Deferred.make<void>();
          let concurrentResolves = 0;
          let failFirst = true;
          const recoveryLinks: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "generation"> = {
            generation: () => Effect.succeedSome("gen-rec"),
            resolve: () =>
              Effect.gen(function* () {
                concurrentResolves += 1;
                if (failFirst) {
                  failFirst = false;
                  return yield* new PeerLinkError({ reason: "unreachable", message: "Offline" });
                }
                if (concurrentResolves === 2) {
                  yield* Deferred.await(releaseLeader);
                }
                return resolvedFor(envId, "https://peer-rec.example", "tok-rec", "gen-rec");
              }),
          };

          yield* Effect.flip(
            gate
              .resolve(recoveryLinks, envId)
              .pipe(Effect.provideService(NukoPeerCoalescedProbe, true)),
          );
          yield* TestClock.adjust("5 seconds");
          const pair = yield* Effect.forkChild(
            Effect.all(
              [
                gate
                  .resolve(recoveryLinks, envId)
                  .pipe(Effect.provideService(NukoPeerCoalescedProbe, true)),
                gate
                  .resolve(recoveryLinks, envId)
                  .pipe(Effect.provideService(NukoPeerCoalescedProbe, true)),
              ],
              { concurrency: "unbounded" },
            ),
          );
          yield* TestClock.adjust("10 millis");
          yield* Deferred.succeed(releaseLeader, undefined);
          const [res1, res2] = yield* Fiber.join(pair);
          assert.strictEqual(res1.url, "https://peer-rec.example");
          assert.strictEqual(res2.url, "https://peer-rec.example");
          assert.strictEqual(concurrentResolves, 3);
        }),
      ),
  );

  it.effect(
    "shares one full-timeout down-peer check across concurrent callers and delivers a waiting result within 5 s when a machine returns after 10 minutes offline",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-recover-1");
        clearNukoPeerWaiting("test-wait");
        let online = false;
        let probeCalls = 0;
        const gate = makeNukoDownPeerGate();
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

        const initialFail = yield* Effect.forkChild(
          Effect.exit(gate.resolve(links, envId)).pipe(
            Effect.provideService(NukoPeerCoalescedProbe, true),
            Effect.provideService(NukoPeerIdleProbe, true),
          ),
        );
        yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(initialFail)));
        assert.strictEqual(probeCalls, 1);

        yield* TestClock.adjust("15 seconds");
        const sharedFive = yield* Effect.forkChild(
          Effect.all(
            Array.from({ length: 5 }, () => Effect.exit(gate.resolve(links, envId))),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.provideService(NukoPeerCoalescedProbe, true),
            Effect.provideService(NukoPeerIdleProbe, true),
          ),
        );
        yield* TestClock.adjust("10 seconds");
        const sharedExits = yield* Fiber.join(sharedFive);
        assert.strictEqual(probeCalls, 2);
        assert.isTrue(sharedExits.every(Exit.isFailure));

        const idleStart = yield* Clock.currentTimeMillis;
        while ((yield* Clock.currentTimeMillis) - idleStart < 600_000) {
          yield* TestClock.adjust("5 seconds");
          const tickFiber = yield* Effect.forkChild(
            Effect.exit(gate.resolve(links, envId)).pipe(
              Effect.provideService(NukoPeerCoalescedProbe, true),
              Effect.provideService(NukoPeerIdleProbe, true),
            ),
          );
          yield* TestClock.adjust("10 seconds");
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
          const attempt = yield* Effect.exit(
            gate.resolve(links, envId).pipe(Effect.provideService(NukoPeerCoalescedProbe, true)),
          );
          if (Exit.isSuccess(attempt)) {
            recoveredAt = yield* Clock.currentTimeMillis;
            assert.strictEqual(attempt.value.url, "https://peer-back.example");
            break;
          }
          yield* TestClock.adjust("1 second");
        }
        clearNukoPeerWaiting("test-wait");
        assert.isDefined(recoveredAt);
        assert.isAtMost(recoveredAt! - cameBackAt, 5_000);
      }).pipe(Effect.ensuring(Effect.sync(() => clearNukoPeerWaiting("test-wait")))),
  );

  it.effect("keeps managed boxes on full wake resolution without down-peer cooldown", () =>
    Effect.gen(function* () {
      const boxEnv = EnvironmentId.make("env-box-gate");
      managedBoxes.set(boxEnv, "https://box.example");
      let resolveCalls = 0;
      const gate = makeNukoDownPeerGate();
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

      const first = yield* Effect.flip(
        gate.resolve(links, boxEnv).pipe(Effect.provideService(NukoPeerCoalescedProbe, true)),
      );
      assert.strictEqual(first.reason, "unreachable");
      const second = yield* gate
        .resolve(links, boxEnv)
        .pipe(Effect.provideService(NukoPeerCoalescedProbe, true));
      assert.strictEqual(second.url, "https://box.example");
      assert.strictEqual(resolveCalls, 2);
    }).pipe(Effect.ensuring(Effect.sync(() => managedBoxes.delete("env-box-gate")))),
  );

  it.effect(
    "offers unconfirmed or changed cards every 5 s through the shared down-peer check without waiting 60 s",
    () =>
      Effect.gen(function* () {
        const homeEnv = EnvironmentId.make("env-home");
        const peerA = EnvironmentId.make("env-offer-wait-a");
        const botId = ThreadId.make("bot-1");
        let peerReachable = false;
        let listCalls = 0;
        let offerCalls = 0;
        let resolveProbes = 0;
        const gate = makeNukoDownPeerGate();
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
              return gate.resolve(peerLinks, peerA).pipe(Effect.as({ ok: true }));
            }) as never,
            readThread: () => Effect.die("unused"),
            links: () => {
              listCalls += 1;
              return Effect.succeed({
                links: [
                  {
                    environmentId: peerA,
                    label: "PeerA",
                    status: peerReachable ? ("reachable" as const) : ("unreachable" as const),
                    access: "full-access" as const,
                  },
                ],
              } as never);
            },
          },
          linkNames: () => Effect.succeed([{ environmentId: peerA, label: "PeerA" }]),
          linkGeneration: () => Effect.succeedSome("gen-a"),
          scopeFor: () => Effect.succeed(scope),
        });

        const offerV1 = makeSubjectOffer(botId, { question: "Ship v1?" });

        yield* port.offerSubjects!([offerV1]);
        assert.strictEqual(listCalls, 1);
        assert.strictEqual(offerCalls, 0);
        assert.isTrue(hasNukoPeerWaiting(peerA));

        const probeFiber = yield* Effect.forkChild(
          Effect.exit(
            gate
              .resolve(peerLinks, peerA)
              .pipe(Effect.provideService(NukoPeerCoalescedProbe, true)),
          ),
        );
        yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(probeFiber)));
        assert.strictEqual(resolveProbes, 1);

        yield* TestClock.adjust("5 seconds");
        const fastProbe = yield* Effect.forkChild(
          Effect.exit(
            gate
              .resolve(peerLinks, peerA)
              .pipe(Effect.provideService(NukoPeerCoalescedProbe, true)),
          ),
        );
        yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(fastProbe)));
        assert.strictEqual(resolveProbes, 2);

        peerReachable = true;
        yield* TestClock.adjust("5 seconds");
        yield* port.offerSubjects!([offerV1]);
        assert.strictEqual(listCalls, 2);
        assert.strictEqual(offerCalls, 1);
        assert.isFalse(hasNukoPeerWaiting(peerA));

        const offerV2 = makeSubjectOffer(botId, { question: "Ship v2?" });
        yield* TestClock.adjust("5 seconds");
        yield* port.offerSubjects!([offerV2]);
        assert.strictEqual(listCalls, 3);
        assert.strictEqual(offerCalls, 2);
      }).pipe(Effect.ensuring(Effect.sync(() => clearNukoPeerWaiting("askSource")))),
  );

  it.effect(
    "skips offerSubjects link calls for 60 s when every card is confirmed and peers stayed reachable, and re-offers immediately on peer restart or new link generation",
    () =>
      Effect.gen(function* () {
        const homeEnv = EnvironmentId.make("env-home");
        const peerA = EnvironmentId.make("env-offer-steady-a");
        const botId = ThreadId.make("bot-2");
        let listCalls = 0;
        let offerCalls = 0;
        let currentGen = "gen-1";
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
              return Effect.succeed({ ok: true });
            }) as never,
            readThread: () => Effect.die("unused"),
            links: () => {
              listCalls += 1;
              return Effect.succeed({
                links: [
                  {
                    environmentId: peerA,
                    label: "PeerA",
                    status: peerStatus,
                    access: "full-access" as const,
                  },
                ],
              } as never);
            },
          },
          linkNames: () => Effect.succeed([{ environmentId: peerA, label: "PeerA" }]),
          linkGeneration: () => Effect.succeedSome(currentGen),
          scopeFor: () => Effect.succeed(scope),
        });

        const offer = makeSubjectOffer(botId);

        yield* port.offerSubjects!([offer]);
        assert.strictEqual(listCalls, 1);
        assert.strictEqual(offerCalls, 1);

        for (let step = 0; step < 11; step += 1) {
          yield* TestClock.adjust("5 seconds");
          yield* port.offerSubjects!([offer]);
        }
        assert.strictEqual(listCalls, 1);
        assert.strictEqual(offerCalls, 1);

        yield* TestClock.adjust("5 seconds");
        yield* port.offerSubjects!([offer]);
        assert.strictEqual(listCalls, 2);
        assert.strictEqual(offerCalls, 1);

        yield* TestClock.adjust("5 seconds");
        currentGen = "gen-2";
        yield* port.offerSubjects!([offer]);
        assert.strictEqual(listCalls, 3);
        assert.strictEqual(offerCalls, 2);

        yield* TestClock.adjust("5 seconds");
        peerStatus = "unreachable";
        noteNukoPeerReset(peerA);
        yield* port.offerSubjects!([offer]);
        assert.strictEqual(listCalls, 4);
        assert.strictEqual(offerCalls, 2);

        yield* TestClock.adjust("5 seconds");
        peerStatus = "reachable";
        yield* port.offerSubjects!([offer]);
        assert.strictEqual(listCalls, 5);
        assert.strictEqual(offerCalls, 3);
      }).pipe(Effect.ensuring(Effect.sync(() => clearNukoPeerWaiting("askSource")))),
  );

  it.effect(
    "re-offers immediately when a peer restarts right after confirming a card, with no 60 s timer wait",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const homeEnv = EnvironmentId.make("env-home");
          const peerA = EnvironmentId.make("env-offer-restart-a");
          const botId = ThreadId.make("bot-3");
          let sessionCount = 0;
          let failNextCallWith404 = false;
          let offerCalls = 0;
          let listCalls = 0;

          const http = HttpClient.make((request) =>
            Effect.suspend(() => {
              const body =
                request.body._tag === "Uint8Array"
                  ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                      readonly method: string;
                    })
                  : { method: "" };
              if (body.method === "initialize") {
                sessionCount += 1;
                return Effect.succeed(
                  jsonResponse(request, 200, "{}", { "mcp-session-id": `sess-${sessionCount}` }),
                );
              }
              if (body.method === "notifications/initialized") {
                return Effect.succeed(jsonResponse(request, 200, "{}"));
              }
              if (failNextCallWith404) {
                failNextCallWith404 = false;
                return Effect.succeed(jsonResponse(request, 404, "{}"));
              }
              return Effect.succeed(jsonResponse(request, 200, okToolBody));
            }),
          );

          const linksLayer = peerLinksLayer(
            () => Effect.succeedSome("gen-restart"),
            () =>
              Effect.succeed(resolvedFor(peerA, "https://peer-r.example", "tok-r", "gen-restart")),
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
              call: (() => {
                offerCalls += 1;
                return client.call({
                  environmentId: peerA,
                  tool: "t3_thread_read",
                  arguments: { threadId: "t-offer" },
                  limits,
                  success: ResultSchema,
                });
              }) as never,
              readThread: () => Effect.die("unused"),
              links: () => {
                listCalls += 1;
                return Effect.succeed({
                  links: [
                    {
                      environmentId: peerA,
                      label: "PeerR",
                      status: "reachable" as const,
                      access: "full-access" as const,
                    },
                  ],
                } as never);
              },
            },
            linkNames: () => Effect.succeed([{ environmentId: peerA, label: "PeerR" }]),
            linkGeneration: () => Effect.succeedSome("gen-restart"),
            scopeFor: () => Effect.succeed(scope),
          });

          const offer = makeSubjectOffer(botId);

          yield* port.offerSubjects!([offer]);
          assert.strictEqual(offerCalls, 1);
          assert.strictEqual(listCalls, 1);

          yield* TestClock.adjust("5 seconds");
          failNextCallWith404 = true;
          yield* client.call({
            environmentId: peerA,
            tool: "t3_thread_read",
            arguments: { threadId: "t-ping" },
            limits,
            success: ResultSchema,
          });
          assert.strictEqual(sessionCount, 2);

          const restartedAt = yield* Clock.currentTimeMillis;
          yield* TestClock.adjust("5 seconds");
          yield* port.offerSubjects!([offer]);
          const reofferedAt = yield* Clock.currentTimeMillis;

          assert.strictEqual(listCalls, 2);
          assert.strictEqual(offerCalls, 2);
          assert.isAtMost(reofferedAt - restartedAt, 5_000);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => clearNukoPeerWaiting("askSource")))),
  );

  it.effect(
    "drops stale card acknowledgements on single-card offerSubject after peer restart, on findSubject outage, and on peer label changes",
    () =>
      Effect.gen(function* () {
        const homeEnv = EnvironmentId.make("env-home");
        const peerA = EnvironmentId.make("env-offer-single-a");
        const botId = ThreadId.make("bot-4");
        let listCalls = 0;
        let offerCalls = 0;
        let peerStatus: "reachable" | "unreachable" = "reachable";
        let peerLabel = "PeerA";

        const scope = { environmentId: homeEnv } as McpInvocationScope;
        const port = makeNukoAskSourcePort({
          environmentId: homeEnv,
          threads: {
            getThreadShell: () => Effect.succeed(null),
            getThreadRecords: () => Effect.die("unused"),
            dispatch: () => Effect.die("unused"),
          },
          forwarding: {
            call: ((_s: unknown, _t: unknown, _e: unknown, params: { readonly action: string }) => {
              if (params.action === "offer") {
                offerCalls += 1;
                return Effect.succeed({ ok: true });
              }
              return Effect.fail(
                new PeerLinkError({ reason: "unreachable", message: "find unreachable" }),
              );
            }) as never,
            readThread: () => Effect.die("unused"),
            links: () => {
              listCalls += 1;
              return Effect.succeed({
                links: [
                  {
                    environmentId: peerA,
                    label: peerLabel,
                    status: peerStatus,
                    access: "full-access" as const,
                  },
                ],
              } as never);
            },
          },
          linkNames: () => Effect.sync(() => [{ environmentId: peerA, label: peerLabel }]),
          linkGeneration: () => Effect.succeedSome("gen-single"),
          scopeFor: () => Effect.succeed(scope),
        });

        const offer1 = makeSubjectOffer(botId, { questionId: "q-1" });
        const offer2 = makeSubjectOffer(botId, { questionId: "q-2" });

        yield* port.offerSubjects!([offer1]);
        assert.strictEqual(offerCalls, 1);

        noteNukoPeerReset(peerA);
        yield* port.offerSubject!(offer2.botThreadId, offer2.subjectKey, offer2.card);
        assert.strictEqual(offerCalls, 2);

        yield* port.offerSubjects!([offer1, offer2]);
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

  it.effect(
    "resolves concurrent calls to a healthy peer in parallel without serializing behind inFlight",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-healthy-parallel");
        const gate = makeNukoDownPeerGate();
        let resolveCalls = 0;
        const links: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "generation"> = {
          generation: () => Effect.succeedSome("gen-par"),
          resolve: () =>
            Effect.gen(function* () {
              resolveCalls += 1;
              yield* Effect.sleep("1400 millis");
              return resolvedFor(envId, "https://healthy.example", "tok-h", "gen-par");
            }),
        };

        const startedAt = yield* Clock.currentTimeMillis;
        const four = yield* Effect.forkChild(
          Effect.all(
            Array.from({ length: 4 }, () =>
              gate.resolve(links, envId).pipe(Effect.provideService(NukoPeerCoalescedProbe, true)),
            ),
            { concurrency: "unbounded" },
          ),
        );
        yield* TestClock.adjust("1400 millis");
        const results = yield* Fiber.join(four);
        const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
        assert.strictEqual(results.length, 4);
        assert.strictEqual(resolveCalls, 4);
        assert.strictEqual(elapsed, 1_400);
      }),
  );

  it.effect(
    "recovers when a previously unreachable peer answers after 4 seconds, both with and without something waiting",
    () =>
      Effect.gen(function* () {
        for (const isIdle of [false, true] as const) {
          const envId = EnvironmentId.make(isIdle ? "env-slow-4s-idle" : "env-slow-4s-wait");
          const gate = makeNukoDownPeerGate();
          let online = false;
          let probes = 0;
          const links: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "generation"> = {
            generation: () => Effect.succeedSome("gen-4s"),
            resolve: () =>
              Effect.gen(function* () {
                probes += 1;
                if (!online) {
                  return yield* new PeerLinkError({ reason: "unreachable", message: "Offline" });
                }
                yield* Effect.sleep("4 seconds");
                return resolvedFor(envId, "https://slow-back.example", "tok-4s", "gen-4s");
              }),
          };
          const runResolve = gate
            .resolve(links, envId)
            .pipe(
              Effect.provideService(NukoPeerCoalescedProbe, true),
              Effect.provideService(NukoPeerIdleProbe, isIdle),
            );

          assert.isTrue(Exit.isFailure(yield* Effect.exit(runResolve)));
          assert.strictEqual(probes, 1);

          online = true;
          const failedAt = yield* Clock.currentTimeMillis;
          yield* TestClock.adjust(isIdle ? "15 seconds" : "5 seconds");
          const recoverFiber = yield* Effect.forkChild(runResolve);
          yield* TestClock.adjust("4 seconds");
          const resolved = yield* Fiber.join(recoverFiber);
          const elapsed = (yield* Clock.currentTimeMillis) - failedAt;
          assert.strictEqual(resolved.url, "https://slow-back.example");
          assert.strictEqual(probes, 2);
          assert.strictEqual(elapsed, isIdle ? 19_000 : 9_000);
        }
      }),
  );
});
