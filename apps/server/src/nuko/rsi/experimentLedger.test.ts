import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { describe } from "vite-plus/test";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  appendExperimentLedgerEntry,
  buildHypothesisKey,
  captureEvidenceWatermark,
  checkExperimentLedgerBeforePropose,
  ensureExperimentLedgerTable,
  extractEffectivePolicyPatch,
  hashChangePayload,
  listExperimentLedgerEntries,
} from "./experimentLedger.ts";
import { activatePolicyVersion, ensureRsiTables, savePolicyCheckpoint } from "./store.ts";

const BOT_A = ThreadId.make("bot-ledger-alpha");
const BOT_B = ThreadId.make("bot-ledger-beta");
const NOW_ISO = "2026-12-10T12:00:00.000Z";
const NOW_MS = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW_ISO));

const withLedgerDb = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRsiTables(sql);
    yield* ensureExperimentLedgerTable(sql);
    return yield* effect;
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

describe("experimentLedger", () => {
  it("normalizes payload hashes and hypothesis keys deterministically across key order and paraphrasing", () => {
    const hashA = hashChangePayload({ promptBudgetChars: 800, maxLines: 6 });
    const hashB = hashChangePayload({ maxLines: 6, promptBudgetChars: 800 });
    expect(hashA).toBe(hashB);

    const keyA = buildHypothesisKey({
      domain: "memory",
      targetArtifact: "policy:memory",
      title: "Shrink memory prompt budget",
      changePayload: { promptBudgetChars: 800 },
    });
    const keyB = buildHypothesisKey({
      domain: "memory",
      targetArtifact: "policy:memory",
      title: "Cut recall character budget aggressively",
      changePayload: { promptBudgetChars: 600 },
    });
    const keyDifferentParam = buildHypothesisKey({
      domain: "memory",
      targetArtifact: "policy:memory",
      title: "Adjust staleness cutoff",
      changePayload: { stalenessWindowHours: 16 },
    });

    expect(keyA).toBe(keyB);
    expect(keyA).not.toBe(keyDifferentParam);

    // Own __proto__ keys must be preserved during canonical JSON hashing.
    expect(hashChangePayload('{"__proto__":{"polluted":1},"a":1}')).not.toBe(
      hashChangePayload('{"a":1}'),
    );

    // Effective policy diff keying matches full-policy objects with partial patches and separates unrelated tweaks.
    const activeMemoryPolicy = {
      promptBudgetChars: 2000,
      stalenessWindowHours: 24,
      maxLines: 10,
    };
    const fullPolicyKey = buildHypothesisKey({
      domain: "memory",
      targetArtifact: "policy:memory",
      title: "Reflect full policy",
      changePayload: { ...activeMemoryPolicy, promptBudgetChars: 1400 },
      baselinePolicy: activeMemoryPolicy,
    });
    const partialPatchKey = buildHypothesisKey({
      domain: "memory",
      targetArtifact: "policy:memory",
      title: "Manual partial patch",
      changePayload: { promptBudgetChars: 1400 },
      baselinePolicy: activeMemoryPolicy,
    });
    const unrelatedFullPolicyKey = buildHypothesisKey({
      domain: "memory",
      targetArtifact: "policy:memory",
      title: "Reflect unrelated staleness tweak",
      changePayload: { ...activeMemoryPolicy, stalenessWindowHours: 16 },
      baselinePolicy: activeMemoryPolicy,
    });
    expect(fullPolicyKey).toBe(partialPatchKey);
    expect(
      hashChangePayload({ ...activeMemoryPolicy, promptBudgetChars: 1400 }, activeMemoryPolicy),
    ).toBe(hashChangePayload({ promptBudgetChars: 1400 }, activeMemoryPolicy));
    expect(fullPolicyKey).not.toBe(unrelatedFullPolicyKey);
    expect(
      extractEffectivePolicyPatch(
        { ...activeMemoryPolicy, promptBudgetChars: 1400 },
        activeMemoryPolicy,
      ),
    ).toEqual({ promptBudgetChars: 1400 });
  });

  it.effect(
    "blocks re-proposing rejected or rolled-back hypotheses until a newer evidence watermark satisfies the reopen condition",
    () =>
      withLedgerDb(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const hypothesisKey = buildHypothesisKey({
            domain: "memory",
            targetArtifact: "policy:memory",
            title: "Shrink recall budget",
            changePayload: { promptBudgetChars: 600 },
          });
          const payloadHash = hashChangePayload({ promptBudgetChars: 600 });

          // Append rejected experiment entry.
          const recorded = yield* appendExperimentLedgerEntry(sql, {
            experimentId: "imp-rej-1",
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
            hypothesisKey,
            changePayloadHash: payloadHash,
            verdict: "rejected",
            evidenceSummary: "Regressed paraphrase recall on holdout.",
            reopenCondition: "new_live_failure",
            evidenceWatermark: {
              telemetryTurns: 20,
              totalUsd7d: 4.5,
              liveEvalCount: 3,
              activePolicyVersion: 1,
            },
            createdAt: "2026-12-10T10:00:00.000Z",
          });
          expect(recorded.verdict).toBe("rejected");

          // Same bot, same hypothesis and same watermark -> blocked.
          const blockedExact = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
            title: "Rephrased title for same payload",
            changePayload: { promptBudgetChars: 600 },
            currentWatermark: {
              telemetryTurns: 25,
              totalUsd7d: 5.0,
              liveEvalCount: 4,
              activePolicyVersion: 1,
            },
          });
          expect(blockedExact.allowed).toBe(false);

          // Same hypothesis family with different value still blocked when liveEvalCount only grew by 1 (< 2).
          const blockedSimilar = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
            title: "Slightly tweaked recall budget",
            changePayload: { promptBudgetChars: 700 },
            currentWatermark: {
              telemetryTurns: 25,
              totalUsd7d: 5.0,
              liveEvalCount: 4,
              activePolicyVersion: 1,
            },
          });
          expect(blockedSimilar.allowed).toBe(false);

          // Different bot is unaffected.
          const otherBot = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_B,
            domain: "memory",
            targetArtifact: "policy:memory",
            title: "Shrink recall budget",
            changePayload: { promptBudgetChars: 600 },
            currentWatermark: {
              telemetryTurns: 10,
              totalUsd7d: 1.0,
              liveEvalCount: 0,
              activePolicyVersion: 1,
            },
          });
          expect(otherBot.allowed).toBe(true);

          // Once >= 2 new live eval cases arrive, a revised payload in the same family reopens.
          const reopenedByLiveCases = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
            title: "Revised recall budget after new failures",
            changePayload: { promptBudgetChars: 900 },
            currentWatermark: {
              telemetryTurns: 30,
              totalUsd7d: 5.0,
              liveEvalCount: 5,
              activePolicyVersion: 1,
            },
          });
          expect(reopenedByLiveCases.allowed).toBe(true);
          if (reopenedByLiveCases.allowed) {
            expect(reopenedByLiveCases.reopenedFrom?.experimentId).toBe("imp-rej-1");
          }

          // Exact same payload stays blocked unless activePolicyVersion changed or ownerReopen is set.
          const exactStillBlocked = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
            title: "Same exact failed payload",
            changePayload: { promptBudgetChars: 600 },
            currentWatermark: {
              telemetryTurns: 30,
              totalUsd7d: 5.0,
              liveEvalCount: 10,
              activePolicyVersion: 1,
            },
          });
          expect(exactStillBlocked.allowed).toBe(false);

          const exactReopenedByVersion = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
            title: "Same payload under newer policy baseline",
            changePayload: { promptBudgetChars: 600 },
            currentWatermark: {
              telemetryTurns: 30,
              totalUsd7d: 5.0,
              liveEvalCount: 10,
              activePolicyVersion: 2,
            },
          });
          expect(exactReopenedByVersion.allowed).toBe(true);
        }),
      ),
  );

  it.effect(
    "enforces owner_reopen and spend_regime_2x conditions and preserves append-only history",
    () =>
      withLedgerDb(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const ownerKey = buildHypothesisKey({
            domain: "behavior",
            targetArtifact: "policy:behavior",
            title: "Skip verification on small edits",
            changePayload: {},
          });
          yield* appendExperimentLedgerEntry(sql, {
            experimentId: "imp-owner-rej",
            botThreadId: BOT_A,
            domain: "behavior",
            targetArtifact: "policy:behavior",
            hypothesisKey: ownerKey,
            changePayloadHash: hashChangePayload({}),
            verdict: "rejected",
            evidenceSummary: "Owner rejected risky shortcut.",
            reopenCondition: "owner_reopen",
            evidenceWatermark: {
              telemetryTurns: 10,
              totalUsd7d: 2.0,
              liveEvalCount: 0,
              activePolicyVersion: 1,
            },
            createdAt: "2026-12-10T10:00:00.000Z",
          });

          // Even with massive watermark shift, owner_reopen blocks autonomous re-proposal.
          const blockedWithoutOwner = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_A,
            domain: "behavior",
            targetArtifact: "policy:behavior",
            title: "Skip verification on small edits",
            changePayload: {},
            currentWatermark: {
              telemetryTurns: 500,
              totalUsd7d: 100.0,
              liveEvalCount: 50,
              activePolicyVersion: 9,
            },
          });
          expect(blockedWithoutOwner.allowed).toBe(false);

          // Explicit ownerReopen unblocks it.
          const allowedWithOwner = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_A,
            domain: "behavior",
            targetArtifact: "policy:behavior",
            title: "Skip verification on small edits",
            changePayload: {},
            ownerReopen: true,
          });
          expect(allowedWithOwner.allowed).toBe(true);

          // spend_regime_2x reopens when 7-day spend doubles.
          const spendKey = buildHypothesisKey({
            domain: "dreaming",
            targetArtifact: "policy:dream",
            title: "Trim dream window",
            changePayload: { maxTokenBudgetPerDream: 20_000 },
          });
          yield* appendExperimentLedgerEntry(sql, {
            experimentId: "imp-spend-rb",
            botThreadId: BOT_A,
            domain: "dreaming",
            targetArtifact: "policy:dream",
            hypothesisKey: spendKey,
            changePayloadHash: hashChangePayload({ maxTokenBudgetPerDream: 20_000 }),
            verdict: "rolled_back",
            evidenceSummary: "Rolled back after telemetry regression.",
            reopenCondition: "spend_regime_2x",
            evidenceWatermark: {
              telemetryTurns: 40,
              totalUsd7d: 5.0,
              liveEvalCount: 2,
              activePolicyVersion: 1,
            },
            createdAt: "2026-12-10T10:05:00.000Z",
          });

          const spendStillBlocked = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_A,
            domain: "dreaming",
            targetArtifact: "policy:dream",
            title: "Trim dream window moderately",
            changePayload: { maxTokenBudgetPerDream: 30_000 },
            currentWatermark: {
              telemetryTurns: 50,
              totalUsd7d: 8.5,
              liveEvalCount: 2,
              activePolicyVersion: 1,
            },
          });
          expect(spendStillBlocked.allowed).toBe(false);

          const spendReopened = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_A,
            domain: "dreaming",
            targetArtifact: "policy:dream",
            title: "Trim dream window moderately",
            changePayload: { maxTokenBudgetPerDream: 30_000 },
            currentWatermark: {
              telemetryTurns: 50,
              totalUsd7d: 10.5,
              liveEvalCount: 2,
              activePolicyVersion: 1,
            },
          });
          expect(spendReopened.allowed).toBe(true);

          // Appending a newer validated entry preserves prior rows (append-only).
          yield* appendExperimentLedgerEntry(sql, {
            experimentId: "imp-spend-ok",
            botThreadId: BOT_A,
            domain: "dreaming",
            targetArtifact: "policy:dream",
            hypothesisKey: spendKey,
            changePayloadHash: hashChangePayload({ maxTokenBudgetPerDream: 30_000 }),
            verdict: "validated",
            evidenceSummary: "Validated after spend regime shift.",
            reopenCondition: "code_change_in_target",
            evidenceWatermark: {
              telemetryTurns: 50,
              totalUsd7d: 10.5,
              liveEvalCount: 2,
              activePolicyVersion: 2,
            },
            createdAt: "2026-12-10T11:00:00.000Z",
          });

          const entries = yield* listExperimentLedgerEntries(sql, BOT_A);
          expect(entries).toHaveLength(3);
          expect(entries[0]?.verdict).toBe("validated");
          expect(entries[1]?.verdict).toBe("rolled_back");
          expect(entries[2]?.verdict).toBe("rejected");

          // captureEvidenceWatermark works on live SQLite RSI tables cleanly.
          const watermark = yield* captureEvidenceWatermark(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
          });
          expect(watermark.telemetryTurns).toBe(0);
          expect(watermark.liveEvalCount).toBe(0);

          // SQLite triggers enforce append-only immutability on UPDATE, DELETE, and INSERT OR REPLACE (even with recursive_triggers OFF).
          const updateExit = yield* Effect.exit(
            sql`UPDATE nuko_rsi_experiment_ledger SET verdict = 'validated' WHERE experiment_id = 'imp-owner-rej'`,
          );
          expect(updateExit._tag).toBe("Failure");
          const deleteExit = yield* Effect.exit(
            sql`DELETE FROM nuko_rsi_experiment_ledger WHERE experiment_id = 'imp-owner-rej'`,
          );
          expect(deleteExit._tag).toBe("Failure");

          // Verify table is defined WITHOUT ROWID so `id` is the sole row identity, and INSERT OR REPLACE
          // with conflicting id or hidden rowid fails cleanly even when PRAGMA recursive_triggers = OFF.
          const ledgerDdl = yield* sql<{ readonly sql: string }>`
            SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'nuko_rsi_experiment_ledger'
          `;
          expect(ledgerDdl[0]?.sql.toUpperCase()).toContain("WITHOUT ROWID");
          yield* sql.unsafe("PRAGMA recursive_triggers = OFF");

          const existingOwnerRow = entries.find((entry) => entry.experimentId === "imp-owner-rej")!;
          const replaceSameIdExit = yield* Effect.exit(
            sql`
              INSERT OR REPLACE INTO nuko_rsi_experiment_ledger (
                id, experiment_id, bot_thread_id, domain, target_artifact, hypothesis_key,
                change_payload_hash, verdict, evidence_summary, reopen_condition, evidence_watermark, created_at
              ) VALUES (
                ${existingOwnerRow.id}, 'imp-owner-rej', ${BOT_A}, 'behavior', 'policy:behavior', ${ownerKey},
                ${hashChangePayload({})}, 'validated', 'Tampered replace', 'code_change_in_target', '{}', '2026-12-10T11:05:00.000Z'
              )
            `,
          );
          expect(replaceSameIdExit._tag).toBe("Failure");

          const replaceRowidExit = yield* Effect.exit(
            sql.unsafe(`
              INSERT OR REPLACE INTO nuko_rsi_experiment_ledger (
                rowid, id, experiment_id, bot_thread_id, domain, target_artifact, hypothesis_key,
                change_payload_hash, verdict, evidence_summary, reopen_condition, evidence_watermark, created_at
              ) VALUES (
                1, 'led-rowid-tamper', 'imp-rowid-tamper', '${BOT_A}', 'behavior', 'policy:behavior', '${ownerKey}',
                '${hashChangePayload({})}', 'validated', 'Tampered rowid', 'code_change_in_target', '{}', '2026-12-10T11:05:30.000Z'
              )
            `),
          );
          expect(replaceRowidExit._tag).toBe("Failure");

          const replaceSameExperimentExit = yield* Effect.exit(
            sql`
              INSERT OR REPLACE INTO nuko_rsi_experiment_ledger (
                id, experiment_id, bot_thread_id, domain, target_artifact, hypothesis_key,
                change_payload_hash, verdict, evidence_summary, reopen_condition, evidence_watermark, created_at
              ) VALUES (
                'led-forged-override', 'imp-owner-rej', ${BOT_A}, 'behavior', 'policy:behavior', ${ownerKey},
                ${hashChangePayload({})}, 'validated', 'Tampered override', 'code_change_in_target', '{}', '2026-12-10T11:06:00.000Z'
              )
            `,
          );
          expect(replaceSameExperimentExit._tag).toBe("Failure");

          // Validated -> rolled_back transition on the same experiment_id remains allowed as append-only history.
          const rollbackAfterValidated = yield* appendExperimentLedgerEntry(sql, {
            experimentId: "imp-spend-ok",
            botThreadId: BOT_A,
            domain: "dreaming",
            targetArtifact: "policy:dream",
            hypothesisKey: spendKey,
            changePayloadHash: hashChangePayload({ maxTokenBudgetPerDream: 30_000 }),
            verdict: "rolled_back",
            evidenceSummary: "Post-adoption rollback preserved append-only.",
            reopenCondition: "new_live_failure",
            evidenceWatermark: {
              telemetryTurns: 60,
              totalUsd7d: 11.0,
              liveEvalCount: 2,
              activePolicyVersion: 3,
            },
            createdAt: "2026-12-10T11:08:00.000Z",
          });
          expect(rollbackAfterValidated.verdict).toBe("rolled_back");

          // Exact payload rejection with owner_reopen cannot be shadowed by a newer validated variant in the same family.
          const familyKey = buildHypothesisKey({
            domain: "memory",
            targetArtifact: "policy:memory",
            title: "Budget tune",
            changePayload: { promptBudgetChars: 500 },
          });
          yield* appendExperimentLedgerEntry(sql, {
            experimentId: "imp-exact-a-rej",
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
            hypothesisKey: familyKey,
            changePayloadHash: hashChangePayload({ promptBudgetChars: 500 }),
            verdict: "rejected",
            evidenceSummary: "Owner rejected 500 char budget.",
            reopenCondition: "owner_reopen",
            evidenceWatermark: {
              telemetryTurns: 10,
              totalUsd7d: 1,
              liveEvalCount: 1,
              activePolicyVersion: 2,
            },
            createdAt: "2026-12-10T11:10:00.000Z",
          });
          yield* appendExperimentLedgerEntry(sql, {
            experimentId: "imp-variant-b-val",
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
            hypothesisKey: familyKey,
            changePayloadHash: hashChangePayload({ promptBudgetChars: 1100 }),
            verdict: "validated",
            evidenceSummary: "Validated 1100 char budget.",
            reopenCondition: "code_change_in_target",
            evidenceWatermark: {
              telemetryTurns: 15,
              totalUsd7d: 1.5,
              liveEvalCount: 2,
              activePolicyVersion: 3,
            },
            createdAt: "2026-12-10T11:20:00.000Z",
          });

          const shadowedCheck = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
            title: "Retry exact rejected payload A",
            changePayload: { promptBudgetChars: 500 },
            currentWatermark: {
              telemetryTurns: 50,
              totalUsd7d: 20,
              liveEvalCount: 20,
              activePolicyVersion: 4,
            },
          });
          expect(shadowedCheck.allowed).toBe(false);

          // Policy version rollback (3 -> 2) does NOT satisfy monotonic activePolicyVersion > prior check.
          const rollbackKey = buildHypothesisKey({
            domain: "memory",
            targetArtifact: "policy:memory",
            title: "Rollback monotonicity check",
            changePayload: { stalenessWindowHours: 12 },
          });
          yield* appendExperimentLedgerEntry(sql, {
            experimentId: "imp-mono-rej",
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
            hypothesisKey: rollbackKey,
            changePayloadHash: hashChangePayload({ stalenessWindowHours: 12 }),
            verdict: "rejected",
            evidenceSummary: "Rejected under policy v3.",
            reopenCondition: "code_change_in_target",
            evidenceWatermark: {
              telemetryTurns: 10,
              totalUsd7d: 1,
              liveEvalCount: 0,
              activePolicyVersion: 3,
            },
            createdAt: "2026-12-10T11:30:00.000Z",
          });
          const rolledBackVersion = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
            title: "Retry after rollback to v2",
            changePayload: { stalenessWindowHours: 12 },
            currentWatermark: {
              telemetryTurns: 10,
              totalUsd7d: 1,
              liveEvalCount: 0,
              activePolicyVersion: 2,
            },
          });
          expect(rolledBackVersion.allowed).toBe(false);

          // Monotonic live-eval evidence watermark survives live-pool eviction.
          yield* sql`
            INSERT INTO nuko_rsi_live_eval_cases (
              id, bot_thread_id, domain, source, split, fingerprint, summary, payload_json, occurrences, created_at, updated_at
            ) VALUES (
              'le-1', ${BOT_A}, 'memory', 'recall_miss', 'holdout', 'fp-1', 'miss 1', '{}', 1, '2026-12-10T11:00:00.000Z', '2026-12-10T11:00:00.000Z'
            )
          `;
          yield* sql`
            INSERT INTO nuko_rsi_live_eval_cases (
              id, bot_thread_id, domain, source, split, fingerprint, summary, payload_json, occurrences, created_at, updated_at
            ) VALUES (
              'le-2', ${BOT_A}, 'memory', 'recall_miss', 'holdout', 'fp-2', 'miss 2', '{}', 1, '2026-12-10T11:01:00.000Z', '2026-12-10T11:01:00.000Z'
            )
          `;
          const wmBeforeEviction = yield* captureEvidenceWatermark(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
          });
          expect(wmBeforeEviction.liveEvalCount).toBe(2);

          // Evict a row and insert a new one: pool size stays 2, monotonic watermark rises to 3.
          yield* sql`DELETE FROM nuko_rsi_live_eval_cases WHERE id = 'le-1'`;
          yield* sql`
            INSERT INTO nuko_rsi_live_eval_cases (
              id, bot_thread_id, domain, source, split, fingerprint, summary, payload_json, occurrences, created_at, updated_at
            ) VALUES (
              'le-3', ${BOT_A}, 'memory', 'recall_miss', 'holdout', 'fp-3', 'miss 3', '{}', 1, '2026-12-10T11:02:00.000Z', '2026-12-10T11:02:00.000Z'
            )
          `;
          const wmAfterEviction = yield* captureEvidenceWatermark(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
          });
          expect(wmAfterEviction.liveEvalCount).toBe(3);

          // Policy activation generation advances monotonically even when rolling back to an earlier checkpoint number.
          yield* savePolicyCheckpoint(sql, {
            id: "pol-mem-1",
            botThreadId: BOT_A,
            policyKind: "memory",
            policyJson: JSON.stringify({ promptBudgetChars: 2000 }),
            improvementId: null,
            reason: "Initial v1",
            nowIso: "2026-12-10T11:10:00.000Z",
          });
          const wmPol1 = yield* captureEvidenceWatermark(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
          });
          expect(wmPol1.activePolicyVersion).toBe(1);

          yield* savePolicyCheckpoint(sql, {
            id: "pol-mem-2",
            botThreadId: BOT_A,
            policyKind: "memory",
            policyJson: JSON.stringify({ promptBudgetChars: 1600 }),
            improvementId: "imp-pol-2",
            reason: "Upgrade v2",
            nowIso: "2026-12-10T11:11:00.000Z",
          });
          const wmPol2 = yield* captureEvidenceWatermark(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
          });
          expect(wmPol2.activePolicyVersion).toBe(2);

          // Rolling back to checkpoint v1 advances the monotonic activation generation to 3.
          yield* activatePolicyVersion(sql, BOT_A, "memory", 1);
          const wmPolRollback = yield* captureEvidenceWatermark(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
          });
          expect(wmPolRollback.activePolicyVersion).toBe(3);

          // Retrying rollback on an already-active checkpoint returns early without bumping activation_generation.
          const retried = yield* activatePolicyVersion(sql, BOT_A, "memory", 1);
          expect(retried?.version).toBe(1);
          expect(retried?.active).toBe(true);
          const wmPolRetry = yield* captureEvidenceWatermark(sql, {
            botThreadId: BOT_A,
            domain: "memory",
            targetArtifact: "policy:memory",
          });
          expect(wmPolRetry.activePolicyVersion).toBe(3);
          const watermarkRows = yield* sql<{ readonly activation_generation: number }>`
            SELECT activation_generation
            FROM nuko_rsi_policy_activation_watermark
            WHERE bot_thread_id = ${BOT_A} AND policy_kind = 'memory'
          `;
          expect(watermarkRows[0]?.activation_generation).toBe(3);
        }),
      ),
  );
});
