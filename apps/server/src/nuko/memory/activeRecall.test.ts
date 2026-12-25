import * as SlowClock from "../../../testkit/slowClock.ts";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { recordKnowledge, scoreKnowledgeMatch, searchKnowledge } from "../rsi/knowledge.ts";
import { ensureRsiTables } from "../rsi/store.ts";
import {
  assessRecallUncertainty,
  detectComplexRecallIntent,
  isSemanticallyAlreadyInjected,
  matchPrefEvalDirectives,
  runActiveRecallLane2,
  shouldEscalateActiveRecall,
  triggerPhraseMatchesText,
} from "./activeRecall.ts";
import {
  addMemoryControlRule,
  attachMemoryControlStore,
  loadActiveControlRulesReadOnly,
  recordForgetTombstone,
  resetMemoryControlStoreForTest,
} from "./controlRules.ts";

const withTestDb = <A, E>(run: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRsiTables(sql);
    yield* attachMemoryControlStore(sql);
    return yield* run(sql);
  }).pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    Effect.scoped,
  );

describe("Two-Lane Active Recall, PrefEval Triggers, Semantic Dedup & SIRA", () => {
  it("matches PrefEval trigger phrases with Unicode boundaries and caps injection at 3 directives", () => {
    expect(triggerPhraseMatchesText("Please check auth settings", "auth")).toBe(true);
    expect(triggerPhraseMatchesText("Who is the author of this PR?", "auth")).toBe(false);
    expect(triggerPhraseMatchesText("我们需要更新数据库配置", "数据库")).toBe(true);

    const preferences = [
      "- Always run `vp run check:changed` before pushing. <!-- triggers: push, pr, deploy -->",
      "- Use when deploying staging: verify healthcheck endpoint first.",
      "- Always ask before merging to main. [triggers: merge, deploy]",
      "- Never modify prod secrets directly. [triggers: deploy, secrets]",
    ].join("\n");

    const matched = matchPrefEvalDirectives({
      query: "Ready to deploy staging and push the PR",
      preferencesText: preferences,
      noteTriggers: [
        {
          slug: "deploy-checklist",
          title: "Deploy Checklist",
          summary: "Check Railway rollout logs",
          triggers: ["deploy"],
        },
      ],
      recipePointers: [
        {
          id: "rec-deploy-check",
          name: "Staging Health Check",
          triggerKeywords: ["staging", "deploy"],
          summary: "Verify /healthz",
        },
      ],
    });

    expect(matched.items.length).toBeLessThanOrEqual(3);
    expect(matched.items.length).toBe(3);
    expect(matched.block).toContain("[Triggered directives matching this turn]");
    expect(matched.block).toContain("[End of triggered directives]");
  });

  it("suppresses near-duplicate repeats in session dedup without merging changed facts", () => {
    const alreadyInjected = new Set([
      JSON.stringify("Production API runs on instabox port 8080 behind Caddy."),
    ]);
    expect(
      isSemanticallyAlreadyInjected(
        "Production API runs on instabox port 8080 behind Caddy",
        alreadyInjected,
      ),
    ).toBe(true);
    // Reordered words can reverse a relationship, so word order counts.
    expect(
      isSemanticallyAlreadyInjected(
        "Production API runs on instabox behind Caddy port 8080.",
        alreadyInjected,
      ),
    ).toBe(false);
    expect(
      isSemanticallyAlreadyInjected(
        "Staging database uses SQLite WAL mode on mac-mini.",
        alreadyInjected,
      ),
    ).toBe(false);
    // A changed value is a different fact, not a paraphrase.
    expect(
      isSemanticallyAlreadyInjected(
        "Production API runs on instabox port 9090 behind Caddy.",
        alreadyInjected,
      ),
    ).toBe(false);
    // An added restriction is a different fact too.
    expect(
      isSemanticallyAlreadyInjected(
        "Ana envía cada informe mensual al cliente sin adjuntos.",
        new Set([JSON.stringify("Ana envía cada informe mensual al cliente.")]),
      ),
    ).toBe(false);
  });

  it("gates SEARCH_HINT and Lane-2 escalation on complex intent + information residual", () => {
    const simpleIntent = detectComplexRecallIntent("What port does staging use?");
    expect(simpleIntent.isComplex).toBe(false);

    const causalIntent = detectComplexRecallIntent(
      "Why did we switch from Fly.io to Railway last month?",
    );
    expect(causalIntent.isComplex).toBe(true);
    expect(causalIntent.kind).toBe("causal");
    expect(causalIntent.facets).toContain("causal_rationale");
    expect(causalIntent.facets).toContain("temporal_timeline");

    // High-confidence direct Lane-1 hit on simple query -> NOT uncertain, NO escalation.
    const crisp = assessRecallUncertainty({
      query: "What port does staging use?",
      lane1Matches: [
        {
          text: "Staging service uses port 8081.",
          confidence: 0.9,
          precomputedRelevance: 0.85,
        },
      ],
      unavailableCount: 0,
    });
    expect(crisp.uncertain).toBe(false);
    expect(
      shouldEscalateActiveRecall({
        query: "What port does staging use?",
        lane1Matches: [{ text: "Staging service uses port 8081.", confidence: 0.9 }],
      }).escalate,
    ).toBe(false);

    // Complex causal query with flat Lane-1 hit lacking rationale -> escalates to Lane-2!
    const complexGate = shouldEscalateActiveRecall({
      query: "Why did we switch from Fly.io to Railway last month?",
      lane1Matches: [{ text: "API runs on Railway.", confidence: 0.85 }],
    });
    expect(complexGate.escalate).toBe(true);
    expect(complexGate.uncertainty.missingFacets).toContain("causal_rationale");
  });

  it.effect(
    "runs Lane-2 composed local retrieval with graceful timeout fallback, SIRA alias match, and forget-tombstone respect",
    () =>
      withTestDb((sql) =>
        Effect.gen(function* () {
          const botId = ThreadId.make("bot-lane2-1");
          yield* recordKnowledge(sql, {
            botThreadId: botId,
            scope: "private",
            topic: "Hosting Migration",
            claim:
              "Switched from Fly.io to Railway on 2026-11-12 because Fly.io regional cold-start latency broke webhook timeouts.",
            evidence: ["owner decision #14"],
            sourceType: "owner",
            confidence: 0.92,
            aliases: ["hosting", "fly", "railway", "webhook-migration"],
          });
          yield* recordKnowledge(sql, {
            botThreadId: botId,
            scope: "private",
            topic: "Forgotten Server",
            claim: "Legacy server zeta-99 hosted old webhooks.",
            evidence: ["msg-old"],
            sourceType: "experience",
            confidence: 0.9,
          });
          yield* recordForgetTombstone(
            {
              botThreadId: botId,
              claim: "Legacy server zeta-99 hosted old webhooks.",
              reason: "Forget",
            },
            sql,
          );

          // SIRA alias search finds Hosting Migration even when querying an alias token.
          const aliasHits = yield* searchKnowledge(sql, {
            botThreadId: botId,
            allowedProjectIds: [],
            query: "webhook-migration",
          });
          expect(aliasHits.length).toBe(1);
          expect(
            scoreKnowledgeMatch(aliasHits[0]!, "webhook-migration", {
              aliases: ["webhook-migration"],
            }),
          ).toBeGreaterThan(0);

          const result = yield* runActiveRecallLane2({
            botThreadId: botId,
            query: "Why did we switch from Fly.io to Railway last month?",
            sql,
            allowedProjectIds: [],
            lane1Matches: [{ text: "API runs on Railway.", confidence: 0.85 }],
            queryCausalGraph: () =>
              Effect.succeed([
                {
                  text: "Railway migration CAUSED_BY Fly.io cold-start latency",
                  citation: "kg:edge-1",
                  score: 0.91,
                },
              ]),
          });
          expect(result.escalated).toBe(true);
          expect(result.timedOut).toBe(false);
          expect(result.block).toContain("Railway migration CAUSED_BY Fly.io cold-start latency");
          expect(result.block).toContain("2026-11-12");
          expect(result.block).not.toContain("zeta-99");

          // Graceful timeout fallback verified deterministically via TestClock.
          const fiber = yield* Effect.forkChild(
            runActiveRecallLane2({
              botThreadId: botId,
              query: "Why did we switch from Fly.io to Railway last month?",
              sql,
              allowedProjectIds: [],
              lane1Matches: [],
              timeoutMs: 200,
              synthesizer: () => Effect.never,
            }),
          );
          yield* SlowClock.adjust("500 millis");
          const timedOut = yield* Fiber.join(fiber);
          expect(timedOut.escalated).toBe(true);
          expect(timedOut.timedOut).toBe(true);
          expect(timedOut.block).toBeNull();
        }),
      ),
  );

  it.effect("checks a graph hit's privacy against its stored claim, not the wrapped text", () =>
    withTestDb((sql) =>
      Effect.gen(function* () {
        const outboundQuery =
          "Draft an email to the client explaining why we switched from Fly.io to Railway last month.";
        const hit = (claim: string) => () =>
          Effect.succeed([
            {
              text: `Fly.io REPLACED_BY Railway (${claim})`,
              citation: "kg:edge-1",
              score: 0.9,
              claim,
            },
          ]);
        const run = (claim: string) =>
          runActiveRecallLane2({
            botThreadId: ThreadId.make("bot-lane2-ci"),
            query: outboundQuery,
            sql,
            allowedProjectIds: [],
            lane1Matches: [],
            queryCausalGraph: hit(claim),
          });
        const restricted = yield* run(
          "[Scope: service=Railway; sensitivity=restricted; audience=owner_only] Switched from Fly.io to Railway because of the Atlas contract.",
        );
        expect(restricted.block ?? "").not.toContain("Atlas contract");
        const open = yield* run("Switched from Fly.io to Railway because of cold starts.");
        expect(open.block ?? "").toContain("cold starts");
      }),
    ),
  );

  it.effect(
    "reuses caller-provided activeControlRules without duplicate SQL and enforces rule expiry",
    () =>
      withTestDb((rawSql) =>
        Effect.gen(function* () {
          const botId = ThreadId.make("bot-lane2-reuse");
          const t0 = Date.parse("2026-12-10T12:00:00.000Z");
          yield* TestClock.setTime(t0);

          yield* addMemoryControlRule(
            {
              botThreadId: botId,
              mode: "withhold",
              claim: "Temporary project Orion caused the migration.",
              createdAtMs: t0,
              expiresAtMs: t0 + 10_000,
              reason: "temporary withhold",
            },
            rawSql,
          );

          let controlRuleQueries = 0;
          const countingSql = new Proxy(rawSql as unknown as Record<string | symbol, unknown>, {
            apply(_target, thisArg, argArray) {
              const strings = argArray[0];
              const text = Array.isArray(strings) ? strings.join("?") : String(strings ?? "");
              if (text.includes("nuko_memory_control_rules")) controlRuleQueries += 1;
              return (
                rawSql as unknown as (...args: ReadonlyArray<unknown>) => Effect.Effect<unknown>
              ).apply(thisArg === countingSql ? rawSql : thisArg, argArray);
            },
            get(target, prop, receiver) {
              const value = Reflect.get(target, prop, receiver);
              if (typeof value === "function") return value.bind(rawSql);
              return value;
            },
          }) as unknown as SqlClient.SqlClient;

          const preloadedRules = yield* loadActiveControlRulesReadOnly(rawSql, botId, {
            modes: ["forget", "withhold"],
            nowMs: t0,
          });
          expect(preloadedRules.length).toBe(1);

          const kgHit = () =>
            Effect.succeed([
              {
                text: "Temporary project Orion caused the migration.",
                citation: "kg:orion",
                score: 0.92,
              },
            ]);

          const withoutPreloaded = yield* runActiveRecallLane2({
            botThreadId: botId,
            query: "Why did we switch hosting providers last month?",
            sql: countingSql,
            allowedProjectIds: [],
            lane1Matches: [],
            queryCausalGraph: kgHit,
          });
          const queriesWithoutPreloaded = controlRuleQueries;
          expect(withoutPreloaded.block ?? "").not.toContain("Orion");

          controlRuleQueries = 0;
          const withPreloaded = yield* runActiveRecallLane2({
            botThreadId: botId,
            query: "Why did we switch hosting providers last month?",
            sql: countingSql,
            allowedProjectIds: [],
            activeControlRules: preloadedRules,
            lane1Matches: [],
            queryCausalGraph: kgHit,
          });
          const queriesWithPreloaded = controlRuleQueries;
          expect(withPreloaded.block ?? "").not.toContain("Orion");
          expect(queriesWithoutPreloaded - queriesWithPreloaded).toBe(2);

          yield* SlowClock.adjust("15 seconds");
          const afterExpiry = yield* runActiveRecallLane2({
            botThreadId: botId,
            query: "Why did we switch hosting providers last month?",
            sql: countingSql,
            allowedProjectIds: [],
            activeControlRules: preloadedRules,
            lane1Matches: [],
            queryCausalGraph: kgHit,
          });
          expect(afterExpiry.block ?? "").toContain("Orion");
        }),
      ),
  );
});
