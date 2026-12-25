import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { recordKnowledge, retractKnowledge, withdrawKnowledgeEvidence } from "./knowledge.ts";
import {
  ensureKnowledgeGraphTables,
  extractAndRecordCausalEdges,
  extractCausalEdgesFromClaim,
  invalidateCausalEdge,
  queryCausalSubgraph,
  upsertCausalEdge,
} from "./knowledgeGraph.ts";
import { ensureRsiTables } from "./store.ts";

const withTestDb = <A, E>(run: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* run(sql);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

describe("knowledgeGraph (local bitemporal/causal KG + 2-hop PPR)", () => {
  it("deterministically extracts causal, replacement, and dependency triples with zero LLM calls", () => {
    const migration = extractCausalEdgesFromClaim(
      "Switched from Fly.io to Railway on 2026-11-12 because Fly.io cold-start latency broke webhook timeouts.",
    );
    expect(migration.map((t) => t.relationType)).toEqual([
      "REPLACED_BY",
      "SUPERSEDES",
      "CAUSED_BY",
    ]);
    expect(migration[0]?.sourceLabel).toBe("Fly.io");
    expect(migration[0]?.targetLabel).toBe("Railway");

    const req = extractCausalEdgesFromClaim(
      "Railway production deploy requires smoke-test pass on staging.",
    );
    expect(req.some((t) => t.relationType === "REQUIRES")).toBe(true);
  });

  it.effect(
    "traverses 2-hop causal chains via PPR and honors bitemporal valid-time invalidation",
    () =>
      withTestDb((sql) =>
        Effect.gen(function* () {
          const botId = ThreadId.make("bot-kg-1");

          // Hop 1: Webhook timeouts -> Fly.io cold starts -> Railway migration
          yield* extractAndRecordCausalEdges(sql, {
            botThreadId: botId,
            claim:
              "Switched from Fly.io to Railway on 2026-11-12 because Fly.io cold-start latency broke webhook timeouts.",
            confidence: 0.92,
            validFrom: "2026-11-12T00:00:00.000Z",
            evidence: ["owner-decision-14"],
          });

          // Hop 2: Railway -> Staging canary gate
          const gateEdgeId = yield* upsertCausalEdge(sql, {
            botThreadId: botId,
            sourceLabel: "Railway",
            targetLabel: "Staging canary gate",
            relationType: "REQUIRES",
            claim: "Railway deploys require passing the staging canary gate first.",
            confidence: 0.9,
            validFrom: "2026-11-15T00:00:00.000Z",
            evidence: ["runbook-deploy"],
          });
          expect(gateEdgeId).not.toBeNull();

          // Query starting at Fly.io should reach both Railway (hop 1) AND Staging canary gate (hop 2).
          const hits = yield* queryCausalSubgraph(sql, {
            botThreadId: botId,
            query: "Why did we leave Fly.io and what deploy requirements apply now?",
            maxHops: 2,
            limit: 6,
          });
          expect(hits.length).toBeGreaterThanOrEqual(3);
          expect(hits.some((h) => h.relationType === "CAUSED_BY")).toBe(true);
          expect(hits.some((h) => h.targetLabel === "Staging canary gate")).toBe(true);

          // Invalidate the gate edge and confirm active subgraph excludes it while historical view keeps it.
          yield* invalidateCausalEdge(sql, gateEdgeId!, "2026-12-01T00:00:00.000Z");
          const activeAfter = yield* queryCausalSubgraph(sql, {
            botThreadId: botId,
            query: "Railway staging canary gate",
          });
          expect(activeAfter.some((h) => h.edgeId === gateEdgeId)).toBe(false);

          const historical = yield* queryCausalSubgraph(sql, {
            botThreadId: botId,
            query: "Railway staging canary gate",
            includeInvalidated: true,
            atIso: "2026-11-20T00:00:00.000Z",
          });
          expect(historical.some((h) => h.edgeId === gateEdgeId)).toBe(true);
        }),
      ),
  );

  it.effect("extracts active-voice causal chains and bridges phrasing variants across 2 hops", () =>
    Effect.provide(SqlitePersistence.layerMemory)(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const botId = ThreadId.make("bot-kg-active-causal");

        const hop1 = yield* extractAndRecordCausalEdges(sql, {
          botThreadId: botId,
          claim: "Expired TLS certificate broke ingress-proxy handshake.",
          confidence: 0.9,
        });
        const hop2 = yield* extractAndRecordCausalEdges(sql, {
          botThreadId: botId,
          claim: "ingress-proxy handshake failure blocked mobile sync jobs.",
          confidence: 0.9,
        });
        expect(hop1.length).toBeGreaterThanOrEqual(1);
        expect(hop2.length).toBeGreaterThanOrEqual(1);

        const hits = yield* queryCausalSubgraph(sql, {
          botThreadId: botId,
          query: "What blocked mobile sync jobs?",
          maxHops: 2,
          limit: 6,
        });
        const combined = hits
          .map((h) => `${h.sourceLabel} ${h.targetLabel} ${h.text}`.toLowerCase())
          .join(" ");
        expect(combined).toContain("tls certificate");
      }),
    ),
  );

  it.effect("live recall follows each edge's own knowledge row by id", () =>
    withTestDb((sql) =>
      Effect.gen(function* () {
        yield* ensureRsiTables(sql);
        const botId = ThreadId.make("bot-kg-backing");
        const record = (topic: string, claim: string, ref: string, expiresAt?: string) =>
          Effect.gen(function* () {
            const recorded = yield* recordKnowledge(sql, {
              botThreadId: botId,
              scope: "private",
              topic,
              claim,
              evidence: [ref],
              sourceType: "owner",
              confidence: 0.9,
              ...(expiresAt === undefined ? {} : { expiresAt }),
            });
            const edges = yield* extractAndRecordCausalEdges(sql, {
              botThreadId: botId,
              claim,
              evidence: [ref],
              knowledgeId: recorded.entry.id,
            });
            return { id: recorded.entry.id, edges };
          });
        // Two different facts that open with the same 600 characters, and a multi-line one.
        const opening = `Railway production deploy requires smoke-test pass on staging. ${"Context. ".repeat(70)}`;
        const first = yield* record("deploy gate", `${opening}First detail.`, "save-kg-1");
        const second = yield* record("deploy gate two", `${opening}Second detail.`, "save-kg-2");
        const multiLine = yield* record(
          "worker gate",
          "Worker deploys:\nKestrel worker requires a warm cache.",
          "save-kg-3",
        );
        yield* record(
          "release tag",
          "Fly.io release requires a signed release tag.",
          "save-kg-expired",
          "2020-01-01T00:00:00.000Z",
        );
        const query = (text: string, requireActiveKnowledge = true) =>
          queryCausalSubgraph(sql, {
            botThreadId: botId,
            query: text,
            atIso: "2026-12-12T00:00:00.000Z",
            requireActiveKnowledge,
            limit: 10,
          });
        const deployQuery = "What does the Railway production deploy require?";

        expect((yield* query(deployQuery)).length).toBe(2);
        expect((yield* query("What does the Kestrel worker require?")).length).toBe(1);
        expect(yield* query("What does the Fly.io release require?")).toEqual([]);

        yield* retractKnowledge(sql, {
          botThreadId: botId,
          knowledgeId: first.id,
          reason: "forgotten",
        });
        const afterFirst = yield* query(deployQuery);
        expect(afterFirst.length).toBe(1);
        expect(second.edges).toContain(afterFirst[0]!.edgeId);
        expect(first.edges).not.toContain(afterFirst[0]!.edgeId);

        yield* retractKnowledge(sql, {
          botThreadId: botId,
          knowledgeId: second.id,
          reason: "undone",
        });
        expect(yield* query(deployQuery)).toEqual([]);
        expect((yield* query(deployQuery, false)).length).toBe(2);

        yield* retractKnowledge(sql, {
          botThreadId: botId,
          knowledgeId: multiLine.id,
          reason: "undone",
        });
        expect(yield* query("What does the Kestrel worker require?")).toEqual([]);
      }),
    ),
  );

  it.effect("links edges from before knowledge ids to their one matching row, once", () =>
    withTestDb((sql) =>
      Effect.gen(function* () {
        yield* ensureRsiTables(sql);
        const botId = ThreadId.make("bot-kg-legacy");
        const claim = "Railway production deploy requires smoke-test pass on staging.";
        const kept = yield* recordKnowledge(sql, {
          botThreadId: botId,
          scope: "private",
          topic: "deploy gate",
          claim,
          evidence: ["save-legacy"],
          sourceType: "owner",
          confidence: 0.9,
        });
        yield* sql`
          CREATE TABLE nuko_kg_edges (
            edge_id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'private',
            source_node_id TEXT NOT NULL, target_node_id TEXT NOT NULL, relation_type TEXT NOT NULL,
            claim TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 0.75, valid_from TEXT, valid_to TEXT,
            ingested_at TEXT NOT NULL, invalidated_at TEXT, evidence_json TEXT NOT NULL DEFAULT '[]'
          )
        `;
        yield* sql`
          INSERT INTO nuko_kg_edges
            (edge_id, bot_thread_id, scope, source_node_id, target_node_id, relation_type, claim, ingested_at)
          VALUES
            ('kge_old_match', ${botId}, 'private', 'a', 'b', 'REQUIRES', ${claim}, '2026-12-01T00:00:00.000Z'),
            ('kge_old_orphan', ${botId}, 'private', 'a', 'c', 'REQUIRES', 'No row says this.', '2026-12-01T00:00:00.000Z')
        `;

        yield* ensureKnowledgeGraphTables(sql);
        yield* ensureKnowledgeGraphTables(sql);
        const linked = yield* sql<{
          readonly edge_id: string;
          readonly knowledge_id: string | null;
        }>`
          SELECT edge_id, knowledge_id FROM nuko_kg_edges ORDER BY edge_id
        `;
        expect(linked).toEqual([
          { edge_id: "kge_old_match", knowledge_id: kept.entry.id },
          { edge_id: "kge_old_orphan", knowledge_id: null },
        ]);
      }),
    ),
  );

  it.effect("Undo ends an edge only the undone save supported", () =>
    withTestDb((sql) =>
      Effect.gen(function* () {
        yield* ensureRsiTables(sql);
        const botId = ThreadId.make("bot-kg-undo");
        const row = yield* recordKnowledge(sql, {
          botThreadId: botId,
          scope: "shared",
          topic: "deploy gate",
          claim: "Railway production deploy requires smoke-test pass on staging.",
          evidence: ["save-1", "save-2"],
          sourceType: "owner",
          confidence: 0.9,
        });
        const edges = (claim: string, ref: string) =>
          extractAndRecordCausalEdges(sql, {
            botThreadId: botId,
            scope: "shared",
            claim,
            evidence: [ref],
            knowledgeId: row.entry.id,
          });
        yield* edges("Railway production deploy requires smoke-test pass on staging.", "save-1");
        yield* edges("Railway production deploy requires smoke-test pass on staging.", "save-2");
        const manual = yield* edges(
          "Railway production deploy requires manual approval.",
          "save-2",
        );
        const live = () =>
          queryCausalSubgraph(sql, {
            botThreadId: ThreadId.make("bot-kg-peer"),
            query: "What does the Railway production deploy require?",
            atIso: "2026-12-12T00:00:00.000Z",
            requireActiveKnowledge: true,
            limit: 10,
          }).pipe(Effect.map((hits) => hits.map((hit) => hit.edgeId).toSorted()));
        expect((yield* live()).length).toBe(2);

        yield* withdrawKnowledgeEvidence(sql, {
          evidenceRef: "save-2",
          reason: "Memory save undone",
        });
        const after = yield* live();
        expect(after.length).toBe(1);
        expect(manual).not.toContain(after[0]);
      }),
    ),
  );

  it.effect("a graph hit carries its knowledge row's current privacy header", () =>
    withTestDb((sql) =>
      Effect.gen(function* () {
        yield* ensureRsiTables(sql);
        const botId = ThreadId.make("bot-kg-privacy");
        const restricted =
          "[Scope: service=Atlas; sensitivity=restricted; audience=owner_only] Atlas requires Vega.";
        const row = yield* recordKnowledge(sql, {
          botThreadId: botId,
          scope: "private",
          topic: "atlas",
          claim: restricted,
          evidence: ["save-restricted"],
          sourceType: "owner",
          confidence: 0.9,
        });
        // A later save of the same fact without the privacy fields rewrites the edge's claim.
        yield* extractAndRecordCausalEdges(sql, {
          botThreadId: botId,
          claim: "[Scope: service=Atlas] Atlas requires Vega.",
          evidence: ["save-open"],
          knowledgeId: row.entry.id,
        });
        const hits = yield* queryCausalSubgraph(sql, {
          botThreadId: botId,
          query: "What does Atlas require?",
          atIso: "2026-12-12T00:00:00.000Z",
          requireActiveKnowledge: true,
        });
        expect(hits.length).toBeGreaterThan(0);
        expect(hits.every((hit) => hit.claim === restricted)).toBe(true);
      }),
    ),
  );
});
