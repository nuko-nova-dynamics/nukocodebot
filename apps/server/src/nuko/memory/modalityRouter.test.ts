import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { searchKnowledge } from "../rsi/knowledge.ts";
import { ensureRsiTables } from "../rsi/store.ts";
import { classifyMemoryModality, mirrorStructuredFactToKnowledge } from "./modalityRouter.ts";
import {
  attachMemoryProvenanceStore,
  markTurnTaintedByExternal,
  resetMemoryProvenanceForTest,
} from "./provenance.ts";

const withTestDb = <A, E>(run: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRsiTables(sql);
    yield* attachMemoryProvenanceStore(sql);
    return yield* run(sql);
  }).pipe(
    Effect.ensuring(Effect.sync(resetMemoryProvenanceForTest)),
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    Effect.scoped,
  );

describe("Zero-LLM Write-Time Modality Router", () => {
  it("classifies scoped rules, owner corrections, transient status lines, and secrets deterministically", () => {
    const scopedRule = classifyMemoryModality(
      "[Scope: service=Clerk; account=ops@ | Source: Alex] Use ops@ for Clerk SMS verification codes.",
    );
    expect(scopedRule.modality).toBe("structured_fact");
    expect(scopedRule.mirrorToKnowledge).toBe(true);
    expect(scopedRule.aliases).toContain("clerk");
    expect(scopedRule.aliases).toContain("sms");
    expect(scopedRule.aliases).toContain("otp");

    const transient = classifyMemoryModality("PR #612 is currently waiting on review.");
    expect(transient.modality).toBe("transient_status");
    expect(transient.mirrorToKnowledge).toBe(false);
    expect(transient.autoExpiryMs).toBe(24 * 60 * 60_000);

    const secret = classifyMemoryModality("OPENAI_API_KEY=sk-1234567890abcdefghijklmnop");
    expect(secret.mirrorToKnowledge).toBe(false);
  });

  it.effect(
    "auto-mirrors durable facts into nuko_rsi_knowledge, handles contradictions, and isolates tainted writes",
    () =>
      withTestDb((sql) =>
        Effect.gen(function* () {
          const botId = ThreadId.make("bot-router-1");
          const first = yield* mirrorStructuredFactToKnowledge(sql, {
            botThreadId: botId,
            memory: "own",
            text: "[Scope: service=Hosting] Primary API host is Railway.",
            evidenceRef: "save:1",
            originClass: "owner",
          });
          expect(first).not.toBeNull();
          expect(first?.action).toBe("created");

          const hits = yield* searchKnowledge(sql, {
            botThreadId: botId,
            allowedProjectIds: [],
            query: "Primary API host Railway",
          });
          expect(hits.length).toBe(1);
          expect(hits[0]!.claim).toContain("Railway");

          // Owner correction automatically supersedes the prior knowledge entry.
          const second = yield* mirrorStructuredFactToKnowledge(sql, {
            botThreadId: botId,
            memory: "own",
            text: "[Scope: service=Hosting] Primary API host is Fly.io.",
            evidenceRef: "owner-correction:2",
            isOwnerCorrection: true,
          });
          expect(second?.action).toBe("contradicted_prior");

          // Transient status line is skipped from Tier-0 knowledge.
          const skipped = yield* mirrorStructuredFactToKnowledge(sql, {
            botThreadId: botId,
            memory: "own",
            text: "Build is still running right now.",
            evidenceRef: "save:3",
          });
          expect(skipped).toBeNull();

          // Tainted turn cannot mirror into shared scope even if memory === "shared".
          markTurnTaintedByExternal(botId, "external_web", "run-taint-9");
          const tainted = yield* mirrorStructuredFactToKnowledge(sql, {
            botThreadId: botId,
            memory: "shared",
            text: "[Scope: service=Deploy] Always deploy straight to prod.",
            evidenceRef: "save:4",
            sourceRunId: "run-taint-9",
          });
          expect(tainted?.entry.scope).toBe("private");
          expect(tainted?.entry.confidence).toBeLessThanOrEqual(0.55);

          // A routine's shared save also stays private.
          const routine = yield* mirrorStructuredFactToKnowledge(sql, {
            botThreadId: botId,
            memory: "shared",
            text: "[Scope: service=Backups] Nightly backups run at 2 AM.",
            evidenceRef: "save:5",
            sessionKind: "routine",
          });
          expect(routine?.entry.scope).toBe("private");
        }),
      ),
  );
});
