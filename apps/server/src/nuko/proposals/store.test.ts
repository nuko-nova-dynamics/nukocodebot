import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ensureProposalsTable, priorOwnerDecision } from "./store.ts";

it.effect("seeks the exact owner-decided card without reading the Bot's unrelated history", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const card = {
      botThreadId: ThreadId.make("fixture-bot"),
      title: "A fictional card",
      rationale: "A fixture rationale",
      proposedAction: "Check the fixture index",
    };
    yield* ensureProposalsTable(sql);
    // Simulate a database saved before this index existed, with its real table and other indexes.
    yield* sql`DROP INDEX IF EXISTS nuko_bot_proposals_owner_content_idx`;
    yield* sql`
      WITH RECURSIVE fixture(n) AS (
        VALUES (1) UNION ALL SELECT n + 1 FROM fixture WHERE n < 1500
      )
      INSERT INTO nuko_bot_proposals
        (proposal_id, bot_thread_id, dedup_key, title, rationale, proposed_action,
         state, created_at, decided_at, decided_by)
      SELECT 'fixture-id-' || n, ${card.botThreadId}, 'fixture-key-' || n,
        ${card.title}, ${card.rationale}, 'Unrelated action ' || n,
        CASE n % 2 WHEN 1 THEN 'accepted' ELSE 'dismissed' END,
        '2026-01-01T00:00:00.000Z', '2026-01-01T10:00:00.000Z', 'julio'
      FROM fixture
    `;
    // The real service performs the same idempotent bootstrap before reads on upgrade.
    yield* ensureProposalsTable(sql);
    yield* ensureProposalsTable(sql);
    const query = priorOwnerDecision(sql, card);
    assert.deepStrictEqual(yield* query, []);
    const plan = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN ${query}`;
    const details = plan.map(({ detail }) => detail).join("\n");
    assert.match(
      details,
      /SEARCH nuko_bot_proposals USING (?:COVERING )?INDEX nuko_bot_proposals_owner_content_idx \(bot_thread_id=\? AND title=\? AND rationale=\? AND proposed_action=\? AND state=\?\)/u,
    );
    assert.notInclude(details, "TEMP B-TREE");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
