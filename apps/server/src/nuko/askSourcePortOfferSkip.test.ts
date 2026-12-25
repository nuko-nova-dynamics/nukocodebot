import * as SlowClock from "../../testkit/slowClock.ts";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
import { noteNukoPeerReset } from "./peerResetSeq.ts";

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
): PeerLinks.ResolvedPeerLink => ({
  link: {
    environmentId: envId,
    label: "Peer",
    urls: [url],
    access: "full-access",
    linkedAt: DateTime.makeUnsafe(0),
    expiresAt: DateTime.makeUnsafe(3_600_000),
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

describe("askSourcePort offerSubjects 60 s skip", () => {
  it.effect("keeps offering unconfirmed or changed cards every 5 s without waiting 60 s", () =>
    Effect.gen(function* () {
      const homeEnv = EnvironmentId.make("env-home");
      const peerA = EnvironmentId.make("env-offer-wait-a");
      const botId = ThreadId.make("bot-1");
      let peerReachable = false;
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

      yield* SlowClock.adjust("5 seconds");
      yield* port.offerSubjects!([offerV1]);
      assert.strictEqual(listCalls, 2);
      assert.strictEqual(offerCalls, 0);

      peerReachable = true;
      yield* SlowClock.adjust("5 seconds");
      yield* port.offerSubjects!([offerV1]);
      assert.strictEqual(listCalls, 3);
      assert.strictEqual(offerCalls, 1);

      const offerV2 = makeSubjectOffer(botId, { question: "Ship v2?" });
      yield* SlowClock.adjust("5 seconds");
      yield* port.offerSubjects!([offerV2]);
      assert.strictEqual(listCalls, 4);
      assert.strictEqual(offerCalls, 2);
    }),
  );

  it.effect(
    "skips offerSubjects link calls for 60 s when every card is confirmed and peers stayed reachable, and re-offers immediately on peer reset or new link generation",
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
          yield* SlowClock.adjust("5 seconds");
          yield* port.offerSubjects!([offer]);
        }
        assert.strictEqual(listCalls, 1);
        assert.strictEqual(offerCalls, 1);

        yield* SlowClock.adjust("5 seconds");
        yield* port.offerSubjects!([offer]);
        assert.strictEqual(listCalls, 2);
        assert.strictEqual(offerCalls, 1);

        yield* SlowClock.adjust("5 seconds");
        currentGen = "gen-2";
        yield* port.offerSubjects!([offer]);
        assert.strictEqual(listCalls, 3);
        assert.strictEqual(offerCalls, 2);

        yield* SlowClock.adjust("5 seconds");
        peerStatus = "unreachable";
        noteNukoPeerReset(peerA);
        yield* port.offerSubjects!([offer]);
        assert.strictEqual(listCalls, 4);
        assert.strictEqual(offerCalls, 2);

        yield* SlowClock.adjust("5 seconds");
        peerStatus = "reachable";
        yield* port.offerSubjects!([offer]);
        assert.strictEqual(listCalls, 5);
        assert.strictEqual(offerCalls, 3);
      }),
  );

  it.effect(
    "re-offers immediately when a peer restarts (HTTP 404 session loss) right after confirming a card, with no 60 s timer wait",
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

          yield* SlowClock.adjust("5 seconds");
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
          yield* SlowClock.adjust("5 seconds");
          yield* port.offerSubjects!([offer]);
          const reofferedAt = yield* Clock.currentTimeMillis;

          assert.strictEqual(listCalls, 2);
          assert.strictEqual(offerCalls, 2);
          assert.isAtMost(reofferedAt - restartedAt, 5_000);
        }),
      ),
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
        assert.strictEqual(offerCalls, 5);
      }),
  );
});
