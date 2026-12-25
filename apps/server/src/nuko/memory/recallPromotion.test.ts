import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  attachRecallPromotionStore,
  dropRecallPromotionClaim,
  formatRecallPromotionCandidatesForDream,
  listRecallPromotionCandidates,
  markRecallCandidateGraduated,
  persistRecallPromotionStats,
  recordRecallPromotionHitsSync,
  resetRecallPromotionStoreForTest,
  scoreRecallPromotionCandidate,
} from "./recallPromotion.ts";

const withTestDb = <A, E>(run: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* run(sql);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

describe("recallPromotion (6-signal recall-driven graduation)", () => {
  it("ranks multi-day diverse recalls above single-day repetitive wake recalls", () => {
    resetRecallPromotionStoreForTest();
    const botId = ThreadId.make("bot-promo-1");
    const day1 = Date.parse("2026-12-01T10:00:00.000Z");
    const day2 = Date.parse("2026-12-03T10:00:00.000Z");
    const day3 = Date.parse("2026-12-06T10:00:00.000Z");
    const now = Date.parse("2026-12-07T10:00:00.000Z");

    const strongClaim =
      "Deployments to Railway require pnpm exec vp run check:changed and PR #402 smoke verification.";
    const weakClaim = "Check status ok.";

    // Strong claim: recalled across 3 distinct days & 4 distinct queries with high relevance.
    recordRecallPromotionHitsSync({
      botThreadId: botId,
      query: "how do we deploy to Railway?",
      matches: [{ text: strongClaim, engine: "hindsight", precomputedRelevance: 0.92 }],
      nowMs: day1,
    });
    recordRecallPromotionHitsSync({
      botThreadId: botId,
      query: "what smoke check runs before production push?",
      matches: [{ text: strongClaim, engine: "hindsight", precomputedRelevance: 0.88 }],
      nowMs: day2,
    });
    recordRecallPromotionHitsSync({
      botThreadId: botId,
      query: "pre-push validation command for Railway deploys",
      matches: [{ text: strongClaim, engine: "graphiti", precomputedRelevance: 0.9 }],
      nowMs: day3,
    });
    recordRecallPromotionHitsSync({
      botThreadId: botId,
      query: "shipping PR #402 checklist",
      matches: [{ text: strongClaim, engine: "hindsight", precomputedRelevance: 0.95 }],
      nowMs: now,
    });

    // Weak claim: repeated 3 times on the same day with identical query and low relevance.
    for (let i = 0; i < 3; i += 1) {
      recordRecallPromotionHitsSync({
        botThreadId: botId,
        query: "status check",
        matches: [{ text: weakClaim, engine: "hindsight", precomputedRelevance: 0.3 }],
        nowMs: day1 + i * 60_000,
      });
    }

    const candidates = listRecallPromotionCandidates(botId, {
      minScore: 0.2,
      minRecalls: 2,
      nowMs: now,
    });
    expect(candidates.length).toBe(2);
    expect(candidates[0]!.stat.claimText).toBe(strongClaim);
    expect(candidates[0]!.score).toBeGreaterThan(0.75);
    expect(candidates[0]!.score).toBeGreaterThan(candidates[1]!.score + 0.2);

    const breakdown = scoreRecallPromotionCandidate(candidates[0]!.stat, now);
    expect(breakdown.signals.multiDayConsolidation).toBe(1);
    expect(breakdown.signals.queryDiversity).toBe(1);

    const dreamText = formatRecallPromotionCandidatesForDream(candidates);
    expect(dreamText).toContain("Recall-validated graduation candidates");
    expect(dreamText).toContain("Railway");
  });

  it.effect(
    "persists recall stats to SQLite, reloads across restarts, and excludes graduated claims",
    () =>
      withTestDb((sql) =>
        Effect.gen(function* () {
          resetRecallPromotionStoreForTest();
          yield* attachRecallPromotionStore(sql);
          const botId = ThreadId.make("bot-promo-sql");
          const now = Date.parse("2026-12-10T12:00:00.000Z");

          const claim = "Ardia account ops@ardia.example owns staging Clerk OAuth apps.";
          const batch1 = recordRecallPromotionHitsSync({
            botThreadId: botId,
            query: "which account owns staging Clerk?",
            matches: [{ text: claim, engine: "hindsight", precomputedRelevance: 0.95 }],
            nowMs: now - 2 * 86_400_000,
          });
          yield* persistRecallPromotionStats(batch1, sql);
          const batch2 = recordRecallPromotionHitsSync({
            botThreadId: botId,
            query: "Ardia Clerk OAuth owner",
            matches: [{ text: claim, engine: "hindsight", precomputedRelevance: 0.9 }],
            nowMs: now,
          });
          yield* persistRecallPromotionStats(batch2, sql);

          // Simulate restart: wipe memory and re-attach from SQLite.
          resetRecallPromotionStoreForTest();
          yield* attachRecallPromotionStore(sql);
          const reloaded = listRecallPromotionCandidates(botId, { minScore: 0.5, nowMs: now });
          expect(reloaded.length).toBe(1);
          expect(reloaded[0]!.stat.recallCount).toBe(2);
          expect(reloaded[0]!.stat.distinctDays.length).toBe(2);

          // Graduating removes it from future dream suggestions.
          yield* markRecallCandidateGraduated(botId, reloaded[0]!.stat.claimHash, now, sql);
          const afterGraduation = listRecallPromotionCandidates(botId, {
            minScore: 0.1,
            nowMs: now,
          });
          expect(afterGraduation.length).toBe(0);
        }),
      ),
  );

  it.effect("drops a fact's recall statistics when its save is undone", () =>
    withTestDb((sql) =>
      Effect.gen(function* () {
        resetRecallPromotionStoreForTest();
        yield* attachRecallPromotionStore(sql);
        const botId = ThreadId.make("bot-promo-undo");
        const claim = "Invoices for Acme go out on the 3rd of each month.";
        for (const [day, query] of [
          ["2026-12-01", "when do invoices go out?"],
          ["2026-12-03", "Acme billing day"],
        ] as const) {
          const records = recordRecallPromotionHitsSync({
            botThreadId: botId,
            query,
            matches: [{ text: claim, engine: "hindsight", precomputedRelevance: 0.9 }],
            nowMs: Date.parse(`${day}T10:00:00.000Z`),
          });
          yield* persistRecallPromotionStats(records, sql);
        }
        const nowMs = Date.parse("2026-12-04T10:00:00.000Z");
        expect(listRecallPromotionCandidates(botId, { minScore: 0, nowMs }).length).toBe(1);

        yield* dropRecallPromotionClaim(botId, claim, sql);
        expect(listRecallPromotionCandidates(botId, { minScore: 0, nowMs })).toEqual([]);
        const rows = yield* sql`SELECT claim_hash FROM nuko_memory_recall_stats`;
        expect(rows).toEqual([]);
      }),
    ),
  );
});
