import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as BotService from "../../bots/BotService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { makeUserActivityAggregator } from "./collector.ts";
import { ExternalSessionConfig } from "./externalSessions.ts";
import {
  buildAlreadyHandledPrompt,
  makeGrayZoneClassifier,
  parseClassifierOutput,
  parseDayReviewClassification,
  resolveAlreadyHandledModels,
  scrubModelPromptText,
} from "./modelFallback.ts";
import { scoreUserActivity } from "./scorer.ts";
import { checkAlreadyHandledFromCacheOnly, evaluateAlreadyHandledEntries } from "./service.ts";
import { nukoBotAlreadyHandledAction } from "./tool.ts";
import type { UserActivityEntry } from "./types.ts";

const makeSqliteLayer = () => NodeSqliteClient.layer({ filename: ":memory:" });

const NOW_MS = Date.parse("2026-06-15T18:00:00.000Z");

const sampleEntries: ReadonlyArray<UserActivityEntry> = [
  {
    id: "codex:northwind-customs",
    source: "codex_session",
    machine: "dev-laptop",
    environmentId: "env-laptop",
    link: null,
    title: "Review Northwind Logistics June customs forms",
    project: "vendor-inbox",
    branch: null,
    pullRequests: [],
    model: "gpt-6.2-sol",
    status: "completed",
    settled: false,
    createdAt: "2026-06-15T16:00:00.000Z",
    updatedAt: "2026-06-15T16:12:00.000Z",
    firstUser:
      "Mateo forwarded 3 Northwind Logistics emails about June customs forms due June 19 in the supplier portal.",
    lastMsg: "Drafted the Spanish reply to Mateo confirming both customs documents are required.",
  },
  {
    id: "nuko-cartflow",
    source: "nuko",
    machine: "build-node",
    environmentId: "env-build",
    link: "[CartFlow checkout polish](t3-thread://v2/env-build/nuko-cartflow)",
    title: "Polish CartFlow iOS checkout transitions",
    project: "cartflow-ios",
    branch: "feat/checkout-motion",
    pullRequests: ["https://github.com/acme-labs/cartflow-ios/pull/42 (open)"],
    model: "claude-opus-5-5",
    status: "running",
    settled: false,
    createdAt: "2026-06-15T17:10:00.000Z",
    updatedAt: "2026-06-15T17:50:00.000Z",
    firstUser: "Polish the CartFlow iOS checkout UI, payment sheet transitions, and micro-copy.",
    lastMsg: "",
  },
];

describe("AlreadyHandled scorer, fallback classifier, service, and tool", () => {
  it.effect(
    "scores strong matches, in-progress threads, and clear negatives without calling any model",
    () =>
      Effect.gen(function* () {
        let modelCalls = 0;
        const trackingClassifier = () =>
          Effect.sync(() => {
            modelCalls += 1;
            return null;
          });

        const strong = yield* evaluateAlreadyHandledEntries({
          topic:
            "Mateo forwarded 3 Northwind Logistics emails; June customs forms due June 19; draft Spanish reply.",
          entries: sampleEntries,
          nowMs: NOW_MS,
          classifier: trackingClassifier,
        });
        expect(strong.verdict).toBe("already_handled");
        expect(strong.stage).toBe("code_strong");
        expect(strong.matched?.id).toBe("codex:northwind-customs");
        expect(strong.matched?.updatedAtEt).toContain("PM");
        expect(modelCalls).toBe(0);

        const running = yield* evaluateAlreadyHandledEntries({
          topic: "Polish CartFlow iOS checkout UI and payment sheet transitions",
          entries: sampleEntries,
          nowMs: NOW_MS,
          classifier: trackingClassifier,
        });
        expect(running.verdict).toBe("in_progress");
        expect(running.stage).toBe("code_strong");
        expect(running.matched?.id).toBe("nuko-cartflow");
        expect(modelCalls).toBe(0);

        const unrelated = yield* evaluateAlreadyHandledEntries({
          topic: "Order replacement burrs for the breakroom coffee grinder",
          entries: sampleEntries,
          nowMs: NOW_MS,
          classifier: trackingClassifier,
        });
        expect(unrelated.verdict).toBe("new");
        expect(unrelated.stage).toBe("code_none");
        expect(unrelated.matched).toBeNull();
        expect(modelCalls).toBe(0);
      }),
  );

  it.effect(
    "never suppresses work when the matching thread is idle, failed, errored, cancelled, interrupted, stopped, or rolled back",
    () =>
      Effect.gen(function* () {
        for (const status of [
          "idle",
          "failed",
          "error",
          "cancelled",
          "interrupted",
          "stopped",
          "rolled_back",
        ]) {
          const entry: UserActivityEntry = {
            ...sampleEntries[0]!,
            id: `run-${status}`,
            status,
          };
          const fullRes = yield* evaluateAlreadyHandledEntries({
            topic: "Mateo forwarded 3 Northwind Logistics emails; June customs forms due June 19.",
            entries: [entry],
            nowMs: NOW_MS,
          });
          expect(fullRes.verdict).toBe("related_but_different");
          expect(fullRes.reason).toContain(status);

          const codeOnlyRes = yield* evaluateAlreadyHandledEntries({
            topic: "Mateo forwarded 3 Northwind Logistics emails; June customs forms due June 19.",
            entries: [entry],
            mode: "code_only",
            nowMs: NOW_MS,
          });
          expect(codeOnlyRes.verdict).toBe("related_but_different");
        }
      }),
  );

  it.effect(
    "resolves Ember low + Flash low, rejects hallucinated/low-confidence outputs, scrubs prompts, and fails over immediately past slow cleanup",
    () =>
      Effect.gen(function* () {
        const opencode = ProviderInstanceId.make("opencode");
        const providers: ReadonlyArray<ServerProvider> = [
          {
            instanceId: opencode,
            driver: ProviderDriverKind.make("opencode"),
            enabled: true,
            models: [
              { slug: "opencode/muse-ember-1.1-free", name: "Muse Ember" },
              { slug: "px/go-deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
            ],
          } as unknown as ServerProvider,
        ];

        const resolved = resolveAlreadyHandledModels(providers, {});
        expect(resolved.primary?.model).toBe("opencode/muse-ember-1.1-free");
        expect(resolved.primary?.options).toEqual([{ id: "variant", value: "low" }]);
        expect(resolved.fallback?.model).toBe("px/go-deepseek-v4.1-flash");
        expect(resolved.fallback?.options).toEqual([{ id: "variant", value: "low" }]);

        const overridden = resolveAlreadyHandledModels(providers, {
          NUKO_ALREADY_HANDLED_PRIMARY_MODEL: "custom:my-fast-model",
        });
        expect(overridden.primary?.instanceId).toBe("custom");
        expect(overridden.primary?.model).toBe("my-fast-model");

        const scrubbed = scrubModelPromptText(
          "Guest: Jordan Taylor and PATIENT: ALEX KIM booking: WEB:84271 in Room: 412 with lowercase VIN 1hgcm82633a004352 and prescription plan at pharmacy",
          400,
        );
        expect(scrubbed).not.toContain("Jordan Taylor");
        expect(scrubbed).not.toContain("ALEX KIM");
        expect(scrubbed).not.toContain("84271");
        expect(scrubbed).not.toContain("412");
        expect(scrubbed).not.toContain("1hgcm82633a004352");
        expect(scrubbed).not.toContain("prescription");
        expect(scrubbed).not.toContain("pharmacy");

        const scoredWithBranch = scoreUserActivity(
          "CartFlow transitions",
          [
            {
              ...sampleEntries[1]!,
              branch: "fix/booking_EX_9941/notes",
              pullRequests: ["https://github.com/acme-labs/app/pull/booking/REF_882"],
            },
          ],
          { nowMs: NOW_MS },
        );
        const prompt = buildAlreadyHandledPrompt(
          "CartFlow transitions",
          scoredWithBranch.candidates,
        );
        expect(prompt).not.toContain("EX_9941");
        expect(prompt).not.toContain("REF_882");

        const scored = scoreUserActivity("Northwind June customs forms", sampleEntries, {
          nowMs: NOW_MS,
        });

        // Rejects hallucinated candidate IDs
        expect(
          parseClassifierOutput(
            JSON.stringify({
              verdict: "already_handled",
              matchedId: "invented-id",
              confidence: 0.99,
              reason: "Hallucinated.",
            }),
            scored.candidates,
            "opencode/muse-ember-1.1-free",
            false,
          ),
        ).toBeNull();

        // Downgrades zero or 1% (default/omitted severity: 1) positives to related_but_different
        for (const severity of [0, 1, 50]) {
          const lowConf = parseDayReviewClassification(
            {
              findings: [
                {
                  kind: "already_handled",
                  severity,
                  machine: "dev-laptop",
                  threadId: "codex:northwind-customs",
                  evidence: "Uncertain.",
                  suggestedAction: "none",
                },
              ],
            },
            scored.candidates,
            "opencode/muse-ember-1.1-free",
            false,
          );
          expect(lowConf?.verdict).toBe("related_but_different");
        }

        // Positive verdict derives from verified run status (completed never reported as in_progress)
        const completedAsInProgress = parseDayReviewClassification(
          {
            findings: [
              {
                kind: "in_progress",
                severity: 92,
                machine: "dev-laptop",
                threadId: "codex:northwind-customs",
                evidence: "Same customs forms.",
                suggestedAction: "none",
              },
            ],
          },
          scored.candidates,
          "opencode/muse-ember-1.1-free",
          false,
        );
        expect(completedAsInProgress?.verdict).toBe("already_handled");
        const calls: Array<string> = [];
        const releaseFinalizer = yield* Deferred.make<void>();
        const failoverClassifier = makeGrayZoneClassifier({
          primary: resolved.primary,
          fallback: resolved.fallback,
          primaryTimeoutMs: 40,
          fallbackTimeoutMs: 500,
          callModel: ({ modelSelection }) => {
            calls.push(modelSelection.model);
            if (modelSelection.model === "opencode/muse-ember-1.1-free") {
              return Effect.acquireUseRelease(
                Effect.void,
                () => Effect.never,
                () => Deferred.await(releaseFinalizer).pipe(Effect.uninterruptible),
              );
            }
            return Effect.succeed({
              findings: [
                {
                  kind: "already_handled",
                  severity: 95,
                  machine: "dev-laptop",
                  threadId: "codex:northwind-customs",
                  evidence: "Same Northwind June customs forms task.",
                  suggestedAction: "none",
                },
              ],
            });
          },
        });

        const failoverFiber = yield* Effect.forkChild(
          failoverClassifier({
            topic: "Northwind June customs forms",
            candidates: scored.candidates,
          }),
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("50 millis");
        const failoverResult = yield* Fiber.join(failoverFiber);
        expect(calls).toEqual(["opencode/muse-ember-1.1-free", "px/go-deepseek-v4.1-flash"]);
        expect(failoverResult?.verdict).toBe("already_handled");
        expect(failoverResult?.usedFailover).toBe(true);
        expect(failoverResult?.modelUsed).toBe("px/go-deepseek-v4.1-flash");
        yield* Deferred.succeed(releaseFinalizer, undefined);

        // Both fail -> fails open cleanly in evaluateAlreadyHandledEntries
        const failingClassifier = makeGrayZoneClassifier({
          primary: resolved.primary,
          fallback: resolved.fallback,
          callModel: () =>
            Effect.fail(
              new TextGenerationError({ operation: "generateDayReview", detail: "down" }),
            ),
        });
        const failOpen = yield* evaluateAlreadyHandledEntries({
          topic: "Northwind portal password reset for Mateo",
          entries: sampleEntries,
          nowMs: NOW_MS,
          classifier: failingClassifier,
        });
        expect(["fail_open", "code_none"]).toContain(failOpen.stage);
        expect(failOpen.verdict).not.toBe("already_handled");
      }),
  );

  it.effect(
    "filters expired/revoked/disabled peer snapshots without network probing and gates t3_bot_already_handled to Bots",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TABLE nuko_user_activity_cache (
            cache_key TEXT PRIMARY KEY,
            fetched_at_ms INTEGER NOT NULL,
            snapshot_json TEXT NOT NULL
          )
        `;
        yield* sql`
          INSERT INTO nuko_user_activity_cache VALUES (
            'peer:env-active:7:150',
            ${NOW_MS - 30_000},
            ${JSON.stringify({
              machine: "build-node",
              environmentId: "env-active",
              collectedAt: "2026-06-15T17:59:30.000Z",
              truncated: false,
              entries: [sampleEntries[1]],
            })}
          )
        `;
        yield* sql`
          INSERT INTO nuko_user_activity_cache VALUES (
            'peer:env-revoked:7:150',
            ${NOW_MS - 30_000},
            ${JSON.stringify({
              machine: "dev-laptop",
              environmentId: "env-revoked",
              collectedAt: "2026-06-15T17:59:30.000Z",
              truncated: false,
              entries: [sampleEntries[0]],
            })}
          )
        `;
        yield* sql`
          INSERT INTO nuko_user_activity_cache VALUES (
            'peer:env-disabled:7:150',
            ${NOW_MS - 30_000},
            ${JSON.stringify({
              machine: "staging-node",
              environmentId: "env-disabled",
              collectedAt: "2026-06-15T17:59:30.000Z",
              truncated: false,
              entries: [sampleEntries[0]],
            })}
          )
        `;
        yield* sql`
          CREATE TABLE peer_environment_links (
            environment_id TEXT PRIMARY KEY,
            access TEXT NOT NULL,
            expires_at TEXT NOT NULL
          )
        `;
        yield* sql`
          INSERT INTO peer_environment_links VALUES
            ('env-active', 'full-access', '2026-06-25T00:00:00.000Z'),
            ('env-revoked', 'full-access', '2026-06-10T00:00:00.000Z')
        `;

        // Ensure cache-only never calls PeerLinks.list (which probes peers over the network)
        const linksLayer = Layer.mock(PeerLinks.PeerLinks)({
          enabled: Effect.succeed(true),
          list: Effect.die("checkAlreadyHandledFromCacheOnly must not probe peers via list()"),
        });

        const activeRes = yield* checkAlreadyHandledFromCacheOnly(sql, {
          topic: "Polish CartFlow iOS checkout UI and payment sheet transitions",
          lookbackDays: 7,
          nowMs: NOW_MS,
        }).pipe(Effect.provide(linksLayer));
        expect(activeRes.verdict).toBe("in_progress");
        expect(activeRes.matched?.id).toBe("nuko-cartflow");

        const revokedRes = yield* checkAlreadyHandledFromCacheOnly(sql, {
          topic: "Mateo forwarded 3 Northwind Logistics emails; June customs forms due June 19.",
          lookbackDays: 7,
          nowMs: NOW_MS,
        }).pipe(Effect.provide(linksLayer));
        expect(revokedRes.verdict).toBe("new");

        // Full collector refuses stale cache for expired links, capability_denied, and Linked environments turned off (HTTP 403)
        const aggregator = makeUserActivityAggregator({
          sql,
          localMachine: "home-server",
          localEnvironmentId: "env-home",
          listPeers: Effect.succeed([
            { environmentId: "env-revoked", label: "dev-laptop", status: "expired" },
            { environmentId: "env-active", label: "build-node", status: "reachable" },
            { environmentId: "env-disabled", label: "staging-node", status: "reachable" },
          ]),
          fetchPeer: ({ environmentId }) =>
            environmentId === "env-disabled"
              ? Effect.fail({
                  code: "orchestration_error",
                  message:
                    "The linked environment has Linked environments turned off. Turn it on in its Settings → Labs.",
                })
              : Effect.fail({
                  code: "capability_denied",
                  message: `Link revoked for ${environmentId}`,
                }),
        });
        const agg = yield* aggregator.collect({
          lookbackDays: 7,
          limitPerMachine: 150,
          forceRefresh: true,
        });
        expect(agg.entries).toHaveLength(0);
        expect(agg.machines.find((m) => m.environmentId === "env-disabled")).toMatchObject({
          reachable: false,
          cached: false,
          entryCount: 0,
        });

        // Non-Bot caller is denied on t3_bot_already_handled
        const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("env-home"),
            label: "home-server",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.1.0",
            capabilities: { terminalPanel: true },
          }),
        } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

        const nonBotDenied = yield* Effect.flip(
          nukoBotAlreadyHandledAction({ topic: "test" }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(SqlClient.SqlClient, sql),
                envLayer,
                Layer.succeed(ExternalSessionConfig, { paths: null }),
                Layer.mock(BotService.BotService)({ isBot: () => Effect.succeed(false) }),
                Layer.succeed(McpInvocationContext.McpInvocationContext, {
                  environmentId: EnvironmentId.make("env-home"),
                  thread: { threadId: ThreadId.make("user-thread") },
                } as unknown as McpInvocationContext.McpInvocationScope),
              ),
            ),
          ),
        );
        expect(nonBotDenied).toMatchObject({ code: "capability_denied" });
      }).pipe(Effect.provide(makeSqliteLayer())),
  );
});
