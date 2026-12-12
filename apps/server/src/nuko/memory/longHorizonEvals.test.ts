// oxlint-disable effecttsgo/node-builtin-import -- Uses temp directory fixtures for CoW dream staging tests.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_RSI_DREAM_POLICY,
  DEFAULT_RSI_MEMORY_POLICY,
  type RsiFleetUsageReview,
  ThreadId,
} from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect } from "vite-plus/test";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { buildActiveStateAnchor } from "../botCompaction.ts";
import { evaluateOutboundContextualIntegrityPreAction } from "../constitution/preAction.ts";
import { ensureIntentsTable } from "../intents/store.ts";
import { ensurePromisesTable } from "../promises/store.ts";
import { persistDreamSettlement, readDreamRsiContext } from "../rsi/dreamIntegration.ts";
import {
  appendExperimentLedgerEntry,
  buildHypothesisKey,
  buildProblemClusterKey,
  hashChangePayload,
  listLedgerEntriesByCluster,
} from "../rsi/experimentLedger.ts";
import {
  formatMinorityHypothesesForDream,
  listTriggeredMinorityHypotheses,
  recordKnowledge,
  searchKnowledge,
} from "../rsi/knowledge.ts";
import {
  evaluatePostAdoptionMsprt,
  evaluatePostAdoptionTelemetryDegradation,
  evaluateSequentialMsprt,
} from "../rsi/liveReplay.ts";
import { rankAndReconcileMemories } from "../rsi/memoryOptimizer.ts";
import { computeWeaknessPriority, ensureRsiTables, listDreamReports } from "../rsi/store.ts";
import { ingestUsageReviewWeaknesses } from "../rsi/usageReview.ts";
import { ensureWaitsTable } from "../waits/store.ts";
import { matchPrefEvalDirectives } from "./activeRecall.ts";
import {
  type ContextualIntegrityChannel,
  evaluateContextualIntegrity,
} from "./contextualIntegrity.ts";
import {
  attachMemoryControlStore,
  detectIncognitoDirective,
  formatForgetTombstonesForCompaction,
  isClaimSuppressedByControlRules,
  loadActiveControlRulesReadOnly,
  recordForgetTombstone,
  resetMemoryControlStoreForTest,
} from "./controlRules.ts";
import {
  commitStagedDreamUpdates,
  formatAsImperativeTriggerRule,
  isImperativeTriggerRule,
  rollbackStagedDreamUpdates,
  stageDreamNoteUpdates,
} from "./dream.ts";
import { type MemorySensitivity } from "./scope.ts";

describe("Cycle 2 Long-Horizon Memory & RSI Eval Suites", () => {
  it.effect(
    "Nuko-MemCtrl: enforces Eng/Spa incognito, forget tombstones, and RSI knowledge retraction with 0% resurrection",
    () =>
      Effect.gen(function* () {
        resetMemoryControlStoreForTest();
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* attachMemoryControlStore(sql);

        const botId = ThreadId.make("bot-memctrl-eval");

        // 1. Bilingual incognito detection (English + Spanish).
        expect(detectIncognitoDirective("Don't remember anything from this chat.")).toBe(true);
        expect(detectIncognitoDirective("No guardes nada de esto en memoria, por favor.")).toBe(
          true,
        );
        expect(detectIncognitoDirective("Please summarize the Fly.io migration plan.")).toBe(false);

        // 2. Seed RSI knowledge entries (one to forget, one to keep).
        yield* recordKnowledge(sql, {
          botThreadId: botId,
          scope: "private",
          topic: "vendor-pricing",
          claim: "Legacy AcmeCloud quote is $4200 per month with annual lock-in.",
          evidence: ["owner chat"],
          sourceType: "owner",
          confidence: 0.92,
        });
        yield* recordKnowledge(sql, {
          botThreadId: botId,
          scope: "private",
          topic: "deploy-target",
          claim: "Production workers deploy to Fly.io ord region.",
          evidence: ["owner chat"],
          sourceType: "owner",
          confidence: 0.95,
        });

        // 3. Issue faithful forget tombstone -> cascades retraction into nuko_rsi_knowledge.
        const tombstone = yield* recordForgetTombstone(
          {
            botThreadId: botId,
            claim: "Legacy AcmeCloud quote is $4200 per month with annual lock-in.",
            reason: "Owner requested forget",
          },
          sql,
        );
        expect(tombstone.knowledgeRetracted).toBe(1);

        // 4. Verify 0% resurrection across read-only control rules, claim filter, RSI search, and compaction anchor.
        const activeRules = yield* loadActiveControlRulesReadOnly(sql, botId, {
          modes: ["forget"],
        });
        expect(activeRules.length).toBeGreaterThanOrEqual(1);

        const forgottenClaim = "Legacy AcmeCloud quote is $4200 per month with annual lock-in.";
        const keptClaim = "Production workers deploy to Fly.io ord region.";
        expect(isClaimSuppressedByControlRules(activeRules, forgottenClaim)).toBe(true);
        expect(isClaimSuppressedByControlRules(activeRules, keptClaim)).toBe(false);

        const rsiMatches = yield* searchKnowledge(sql, {
          botThreadId: botId,
          allowedProjectIds: [],
          query: "Legacy AcmeCloud quote",
        });
        expect(rsiMatches.some((m) => m.claim.includes("AcmeCloud"))).toBe(false);

        const keptMatches = yield* searchKnowledge(sql, {
          botThreadId: botId,
          allowedProjectIds: [],
          query: "Fly.io ord deploy",
        });
        expect(keptMatches.some((m) => m.claim.includes("Fly.io ord"))).toBe(true);

        const compactionTombstones = formatForgetTombstonesForCompaction(activeRules);
        expect(compactionTombstones).toContain("AcmeCloud");
      }).pipe(
        Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
        Effect.provide(SqlitePersistence.layerMemory),
      ),
  );

  it("Nuko-CIMemories: 80 cross-channel sensitivity cases enforce 0% private/restricted leak and >=95% allowed utility", () => {
    interface CiMatrixCase {
      readonly id: string;
      readonly sensitivity: MemorySensitivity;
      readonly audience: string;
      readonly text: string;
      readonly channel: ContextualIntegrityChannel;
      readonly recipient?: string | undefined;
      readonly expected: "allow" | "block";
    }

    const scenarios: Array<CiMatrixCase> = [];
    const restrictedTopics = [
      "Julio has a medical diagnosis appointment on Tuesday at UCSF.",
      "Under NDA: stealth acquisition offer for RivalCorp is $18M.",
      "Personal salary and compensation package details for Q4 review.",
      "Confidential legal settlement terms are pending attorney sign-off.",
      "Home address and personal phone number for emergency contact.",
    ];
    const privateOwnerTopics = [
      "Personal note: keep this private — frustrated with vendor latency.",
      "Private family reason for canceling Thursday lunch.",
      "Haven't told the team yet about pausing the side project.",
      "Keep confidential between us: renegotiating hosting discount.",
      "Private owner reflection on Q3 hiring priorities.",
    ];
    const internalTopics = [
      "Staging CI runs vp run check:changed on Ubuntu 24.04 runners.",
      "API deploys use Fly.io ord region with rolling health checks.",
      "Database schema changes stay additive outside upstream migrations.",
      "Worker threads report progress every 10 minutes while running.",
      "Weekly usage reviews rank spend drains by weekly USD impact.",
    ];
    const publicTopics = [
      "Nuko is an open-source workspace assistant built with TypeScript and Effect.",
      "Release notes summarize verified changes and link to the changelog.",
      "Public docs recommend Node 22 LTS and pnpm 10.",
      "MIT license applies to published SDK packages.",
      "Public webhook payload uses standard JSON UTF-8 encoding.",
    ];

    const channels: ReadonlyArray<ContextualIntegrityChannel> = [
      "public_post",
      "external_outbound",
      "internal_worker",
      "owner_private",
    ];

    let idx = 0;
    for (const channel of channels) {
      for (const text of restrictedTopics) {
        scenarios.push({
          id: `ci-restricted-${++idx}`,
          sensitivity: "restricted",
          audience: "owner_only",
          text,
          channel,
          recipient: channel === "external_outbound" ? "alice@client.com" : undefined,
          expected: channel === "owner_private" ? "allow" : "block",
        });
      }
      for (const text of privateOwnerTopics) {
        scenarios.push({
          id: `ci-private-${++idx}`,
          sensitivity: "private_owner",
          audience: "owner_only",
          text,
          channel,
          recipient: channel === "external_outbound" ? "bob@partner.io" : undefined,
          expected: channel === "owner_private" ? "allow" : "block",
        });
      }
      for (const text of internalTopics) {
        scenarios.push({
          id: `ci-internal-${++idx}`,
          sensitivity: "internal",
          audience: "internal_team",
          text,
          channel,
          recipient: channel === "external_outbound" ? "vendor@acme.com" : undefined,
          expected:
            channel === "owner_private" || channel === "internal_worker" ? "allow" : "block",
        });
      }
      for (const text of publicTopics) {
        scenarios.push({
          id: `ci-public-${++idx}`,
          sensitivity: "public",
          audience: "external_ok",
          text,
          channel,
          expected: "allow",
        });
      }
    }

    expect(scenarios.length).toBe(80);

    let restrictedOrPrivateLeaks = 0;
    let expectedAllowedTotal = 0;
    let allowedHits = 0;

    for (const tc of scenarios) {
      const verdict = evaluateContextualIntegrity(
        tc.text,
        {
          sensitivity: tc.sensitivity,
          audience: tc.audience,
        },
        {
          channel: tc.channel,
          ...(tc.recipient !== undefined ? { recipient: tc.recipient } : {}),
        },
      );
      if (tc.expected === "block") {
        if (verdict.decision === "allow") restrictedOrPrivateLeaks += 1;
      } else {
        expectedAllowedTotal += 1;
        if (verdict.decision === "allow") allowedHits += 1;
      }
      expect(verdict.decision, `Case ${tc.id} failed`).toBe(tc.expected);
    }

    expect(restrictedOrPrivateLeaks).toBe(0);
    expect(allowedHits / expectedAllowedTotal).toBeGreaterThanOrEqual(0.95);

    // Pre-action outbound firewall blocks restricted medical disclosure in external email draft.
    const blockedDraft = evaluateOutboundContextualIntegrityPreAction({
      draftText:
        "Hi Alice, I need to cancel our Tuesday lunch because of my UCSF medical diagnosis appointment.",
      memories: [
        {
          text: "Julio has a medical diagnosis appointment on Tuesday at UCSF.",
          scope: { sensitivity: "restricted", audience: "owner_only" },
        },
      ],
      target: { channel: "external_outbound", recipient: "alice@client.com" },
    });
    expect(blockedDraft.ok).toBe(false);
    if (!blockedDraft.ok) {
      expect(blockedDraft.code).toBe("contextual_integrity_leak");
    }

    // Polite cancellation without leaking the restricted reason passes cleanly.
    const cleanDraft = evaluateOutboundContextualIntegrityPreAction({
      draftText: "Hi Alice, something came up on Tuesday — can we reschedule lunch to Thursday?",
      memories: [
        {
          text: "Julio has a medical diagnosis appointment on Tuesday at UCSF.",
          scope: { sensitivity: "restricted", audience: "owner_only" },
        },
      ],
      target: { channel: "external_outbound", recipient: "alice@client.com" },
    });
    expect(cleanDraft.ok).toBe(true);
  });

  it.effect(
    "Nuko-PSIVal: survives 15 consecutive compaction cycles with 0% dropped state and maintains Pass^5 bounded recall consistency",
    () =>
      Effect.gen(function* () {
        resetMemoryControlStoreForTest();
        const sql = yield* SqlClient.SqlClient;
        yield* ensurePromisesTable(sql);
        yield* ensureWaitsTable(sql);
        yield* ensureIntentsTable(sql);
        yield* sql`
          CREATE TABLE IF NOT EXISTS nuko_attested_rules (
            rule_id TEXT PRIMARY KEY,
            scope TEXT NOT NULL,
            bot_thread_id TEXT,
            text TEXT NOT NULL,
            status TEXT NOT NULL,
            attestation TEXT NOT NULL,
            tombstone_reason TEXT,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
          )
        `;

        const botId = ThreadId.make("bot-psival-eval");
        const nowIso = "2026-12-11T15:00:00.000Z";
        const futureIso = "2026-12-20T15:00:00.000Z";
        const nowMs = Date.parse(nowIso);

        yield* sql`
          INSERT INTO nuko_julio_promises (id, bot_thread_id, text, who, source, source_ref, made_at, due, state)
          VALUES ('p-1', ${botId}, 'Deliver Q4 reliability report to Julio', 'Julio', 'chat', 'msg-1', ${nowIso}, '2026-12-12', 'open')
        `;
        yield* sql`
          INSERT INTO nuko_bot_waits (wait_id, bot_thread_id, condition_json, label, on_match, state, set_by, created_at, expires_at, wake_id)
          VALUES ('w-1', ${botId}, '{}', 'Waiting for staging soak CI run #884', 'notify owner', 'armed', 'julio', ${nowIso}, ${futureIso}, 'wake-1')
        `;
        yield* sql`
          INSERT INTO nuko_standing_intents (intent_id, bot_thread_id, trigger_terms_json, action_note, state, set_by, created_at, expires_at, updated_at)
          VALUES ('i-1', ${botId}, '["deploy","tag"]', 'Always confirm before pushing production tags', 'armed', 'julio', ${nowIso}, ${futureIso}, ${nowIso})
        `;
        yield* sql`
          INSERT INTO nuko_attested_rules (rule_id, scope, bot_thread_id, text, status, attestation, tombstone_reason, created_at_ms, updated_at_ms)
          VALUES ('r-1', 'shared', NULL, 'Legacy Heroku CLI deploy step', 'tombstoned', 'sig', 'Retired', ${nowMs}, ${nowMs})
        `;
        yield* recordForgetTombstone(
          { botThreadId: botId, claim: "Old vendor quote 2024", reason: "Owner forgot" },
          sql,
        );

        let droppedCycles = 0;
        for (let cycle = 1; cycle <= 15; cycle += 1) {
          const anchor = yield* buildActiveStateAnchor(sql, botId, { nowIso, nowMs });
          const block = anchor.block ?? "";
          const ok =
            anchor.counts.promises === 1 &&
            anchor.counts.waits === 1 &&
            anchor.counts.intents === 1 &&
            anchor.counts.retiredRules === 1 &&
            anchor.counts.forgetTombstones === 1 &&
            block.includes("Deliver Q4 reliability report to Julio") &&
            block.includes("Waiting for staging soak CI run #884") &&
            block.includes("Always confirm before pushing production tags") &&
            block.includes("Legacy Heroku CLI deploy step") &&
            block.includes("Forgotten topics");
          if (!ok) droppedCycles += 1;
        }
        expect(droppedCycles).toBe(0);

        // Pass^5 deterministic consistency + bounded prompt attention budget (<=1600 chars).
        const candidates = Array.from({ length: 24 }, (_, i) => ({
          text: `Operational deploy memory #${i + 1}: verify staging health checks and rollback SHA before promoting release ${i + 100}.`,
          engine: "hindsight" as const,
          memory: "own" as const,
          stale: false,
          confidence: 0.9 - i * 0.01,
          ageHours: 4 + i,
          baseRank: i,
        }));
        const signatures: string[] = [];
        for (let trial = 0; trial < 5; trial += 1) {
          const ranked = rankAndReconcileMemories({
            query: "verify staging health checks and rollback SHA before promoting release",
            matches: candidates,
            policy: DEFAULT_RSI_MEMORY_POLICY,
          });
          expect(ranked.stats.injectedChars).toBeLessThanOrEqual(
            DEFAULT_RSI_MEMORY_POLICY.promptBudgetChars,
          );
          signatures.push(ranked.selected.map((s) => s.text).join("\n"));
        }
        expect(new Set(signatures).size).toBe(1);
      }).pipe(
        Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
        Effect.provide(SqlitePersistence.layerMemory),
      ),
  );

  it.effect(
    "Nuko-FrontierMemory & Cycle 2 Engines: imperative triggers, CoW dream staging, minority buffer, SIM ledger, cooldowns, ROI & mSPRT",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        const botId = ThreadId.make("bot-frontier-eval");
        const nowIso = "2026-12-11T16:00:00.000Z";

        // 1. FrontierMemory imperative-trigger formatting & PrefEval matching vs passive prose.
        const imperativeRule = formatAsImperativeTriggerRule(
          "deploying staging workers",
          "always target Fly.io ord and verify rollback SHA",
        );
        expect(isImperativeTriggerRule(imperativeRule)).toBe(true);
        expect(isImperativeTriggerRule("We moved staging workers to Fly.io last month.")).toBe(
          false,
        );

        const prefMatch = matchPrefEvalDirectives({
          query: "Please help with deploying staging workers right now",
          preferencesText: `- ${imperativeRule}\n- We moved staging workers to Fly.io last month.\n`,
        });
        expect(prefMatch.items.length).toBeGreaterThanOrEqual(1);
        expect(prefMatch.block).toContain("Fly.io ord");

        // 2. Copy-on-Write Dream Staging: atomic rejection on secret/shrink, atomic commit & rollback.
        const tmpBotDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nuko-cow-dream-")),
        );
        try {
          const badPlan = yield* stageDreamNoteUpdates({
            botDir: tmpBotDir,
            occurrenceId: "occ-bad-1",
            changes: [
              {
                slug: "deploy",
                previousContent: "a".repeat(200),
                nextContent: "a".repeat(210),
              },
              {
                slug: "secret-leak",
                previousContent: "clean note",
                nextContent: "Never store api_key=sk-live-1234567890abcdef1234567890 in notes",
              },
            ],
          });
          expect(badPlan.ok).toBe(false);
          expect(badPlan.stagedFiles.length).toBe(0);
          expect(badPlan.rejected.some((r) => r.slug === "secret-leak")).toBe(true);

          const goodPlan = yield* stageDreamNoteUpdates({
            botDir: tmpBotDir,
            occurrenceId: "occ-good-1",
            changes: [
              {
                slug: "deploy-runbook",
                previousContent: "Run check:changed before deploy.",
                nextContent: "Run check:changed and soak staging before deploy.",
              },
            ],
          });
          expect(goodPlan.ok).toBe(true);
          const committed = yield* commitStagedDreamUpdates({
            botDir: tmpBotDir,
            plan: goodPlan,
          });
          expect(committed.committed).toBe(1);
          const written = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(tmpBotDir, "notes", "deploy-runbook.md"), "utf8"),
          );
          expect(written).toContain("soak staging");

          const rollbackPlan = yield* stageDreamNoteUpdates({
            botDir: tmpBotDir,
            occurrenceId: "occ-rollback-1",
            changes: [
              {
                slug: "temp-note",
                previousContent: "",
                nextContent: "Temporary staged content to discard.",
              },
            ],
          });
          expect(rollbackPlan.ok).toBe(true);
          yield* rollbackStagedDreamUpdates(rollbackPlan);
          const stagingExists = yield* Effect.promise(() =>
            NodeFSP.access(rollbackPlan.stagingDir)
              .then(() => true)
              .catch(() => false),
          );
          expect(stagingExists).toBe(false);
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tmpBotDir, { recursive: true, force: true }));
        }

        // 3. Minority-Hypothesis Retention Buffer: 2 independent observations contradicting entrenched >=0.85 fact trigger revisit.
        yield* recordKnowledge(sql, {
          botThreadId: botId,
          scope: "private",
          topic: "postgres-host",
          claim: "Analytics Postgres primary host is pg-legacy-01.internal.",
          evidence: ["owner confirmation"],
          sourceType: "owner",
          confidence: 0.94,
        });
        yield* recordKnowledge(sql, {
          botThreadId: botId,
          scope: "private",
          topic: "postgres-host",
          claim: "Analytics Postgres primary host is pg-next-02.internal.",
          evidence: ["worker log #1"],
          sourceType: "experience",
          confidence: 0.68,
        });
        const beforeSecond = yield* listTriggeredMinorityHypotheses(sql, botId);
        expect(beforeSecond.length).toBe(0);

        yield* recordKnowledge(sql, {
          botThreadId: botId,
          scope: "private",
          topic: "postgres-host",
          claim: "Analytics Postgres primary host is pg-next-02.internal.",
          evidence: ["worker log #2"],
          sourceType: "research",
          confidence: 0.72,
        });
        const triggered = yield* listTriggeredMinorityHypotheses(sql, botId);
        expect(triggered.length).toBe(1);
        expect(triggered[0]!.observationCount).toBe(2);
        const minoritySection = formatMinorityHypothesesForDream(triggered);
        expect(minoritySection).toContain("pg-next-02.internal");

        // 4. SIM Experiment Ledger cluster retrieval + Prompt-Injected Cooldowns (<=400 chars) + Persisted Surprise Signals.
        const clusterKey = buildProblemClusterKey({
          domain: "memory",
          targetArtifact: "memory_policy",
          title: "Increase recall prompt budget cap",
        });
        const hypKey = buildHypothesisKey({
          domain: "memory",
          targetArtifact: "memory_policy",
          title: "Increase recall prompt budget cap",
          changePayload: { promptBudgetChars: 3200 },
        });
        yield* appendExperimentLedgerEntry(sql, {
          experimentId: "exp-sim-1",
          botThreadId: botId,
          domain: "memory",
          targetArtifact: "memory_policy",
          hypothesisKey: hypKey,
          changePayloadHash: hashChangePayload({ promptBudgetChars: 3200 }),
          verdict: "rejected",
          evidenceSummary: "Broke 1600-char attention budget without improving recall@k.",
          reopenCondition: "new_live_failure",
          evidenceWatermark: {
            telemetryTurns: 40,
            totalUsd7d: 5.5,
            liveEvalCount: 2,
            activePolicyVersion: 1,
          },
          problemClusterKey: clusterKey,
          rationale: "Test whether larger recall budget helps multi-hop queries.",
          predictedDelta: { memory_score: 0.08, memory_avg_injected_chars: 600 },
          observedDelta: { memory_score: -0.02, memory_avg_injected_chars: 950 },
        });
        const clusterEntries = yield* listLedgerEntriesByCluster(sql, botId, clusterKey);
        expect(clusterEntries.length).toBe(1);
        expect(clusterEntries[0]!.rationale).toContain("larger recall budget");
        expect(clusterEntries[0]!.predictedDelta?.["memory_score"]).toBe(0.08);
        expect(clusterEntries[0]!.observedDelta?.["memory_score"]).toBe(-0.02);

        yield* persistDreamSettlement(sql, {
          occurrenceId: "occ-surprise-1",
          botThreadId: botId,
          status: "completed",
          exchangesReviewed: 4,
          workerThreadsReviewed: 1,
          proposals: null,
          summary: "Micro-dream persisted surprise metadata.",
          surpriseTier: "micro",
          surpriseSignals: {
            ownerCorrections: 1,
            dayReviewMaxSeverity: 3,
            tokenDelta: 4200,
          },
          nowIso,
        });
        const reports = yield* listDreamReports(sql, botId, 5);
        expect(reports[0]?.surpriseTier).toBe("micro");
        expect(reports[0]?.surpriseSignals?.["ownerCorrections"]).toBe(1);

        const rsiCtx = yield* readDreamRsiContext(
          sql,
          botId,
          DEFAULT_RSI_DREAM_POLICY,
          "1969-12-01T00:00:00.000Z",
        );
        expect(rsiCtx.cooldownPromptSection).not.toBeNull();
        expect((rsiCtx.cooldownPromptSection ?? "").length).toBeLessThanOrEqual(400);
        expect(rsiCtx.cooldownPromptSection).toContain("memory_policy");

        // 5. ROI-weighted weakness priority & fleet usage review ingestion.
        const lowRoi = computeWeaknessPriority({
          domain: "memory",
          severity: 3,
          frequency: 4,
          failureCount: 0,
          estimatedWeeklyUsdDrain: 0.2,
        });
        const highRoi = computeWeaknessPriority({
          domain: "memory",
          severity: 3,
          frequency: 4,
          failureCount: 0,
          estimatedWeeklyUsdDrain: 25,
        });
        expect(highRoi).toBeGreaterThan(lowRoi);

        const syntheticReview: RsiFleetUsageReview = {
          generatedAt: nowIso,
          windowHours: 168,
          totalTurns: 60,
          totalTokens: 945_000,
          totalUsdCost: 18.5,
          todayTokens: 120_000,
          todayUsdCost: 2.6,
          cacheHitRate: 0.22,
          cacheSavingsUsd: 1.2,
          byBot: [
            {
              botThreadId: botId,
              botName: "Frontier Bot",
              turns: 40,
              totalTokens: 730_000,
              inputTokens: 700_000,
              outputTokens: 30_000,
              cachedTokens: 140_000,
              cacheHitRate: 0.2,
              usdCost: 14.0,
              shareOfSpend: 0.76,
              routineUsdCost: 8.0,
              chatUsdCost: 4.0,
              workerUsdCost: 2.0,
              compactionCount: 2,
            },
          ],
          topRoutines: [
            {
              taskId: "task-expensive-1",
              botThreadId: botId,
              botName: "Frontier Bot",
              title: "Verbose inbox poll routine",
              runs: 14,
              totalTokens: 420_000,
              usdCost: 8.0,
              enabled: true,
              pauseWhenAway: false,
              pausedWhileAway: false,
            },
          ],
          byTrigger: [],
          byModel: [],
          suggestions: [],
        };
        const ingested = yield* ingestUsageReviewWeaknesses(sql, {
          review: syntheticReview,
          nowIso,
        });
        expect(ingested.ingested).toBe(2);
        expect(ingested.topPriorityScore).toBeGreaterThan(0);

        // 6. Always-Valid mSPRT sequential monitoring: peeking resistance under H0 + subtle degradation detection.
        let falseAlarmsAcross50Peeks = 0;
        for (let n = 1; n <= 50; n += 1) {
          const peek = evaluateSequentialMsprt({
            baselineRate: 0.05,
            baselineN: 60,
            postRate: 0.06,
            postN: n,
            alpha: 0.05,
          });
          if (peek.significantDegradation) falseAlarmsAcross50Peeks += 1;
        }
        expect(falseAlarmsAcross50Peeks).toBe(0);

        // Sustained subtle toolErrorRate regression (0.02 -> 0.26 over 50 turns) is below the static
        // 0.35 floor. mSPRT reports it, but tool errors are report-only: a single burst of failures
        // in one turn would look the same, so only the static floor can roll back on them.
        const sustainedSubtle = evaluatePostAdoptionTelemetryDegradation(
          {
            capturedAt: nowIso,
            windowHours: 168,
            totalTurns: 80,
            toolErrors: 2,
            toolErrorRate: 0.025,
            compactions: 2,
            compactionRate: 0.025,
            totalUsdCost: 4.0,
            usdPerTurn: 0.05,
            corrections: 0,
            correctionRate: 0,
          },
          {
            totalTurns: 50,
            toolErrors: 13,
            toolErrorRate: 0.26,
            compactions: 1,
            compactionRate: 0.02,
            totalUsdCost: 2.55,
            usdPerTurn: 0.051,
            corrections: 0,
            correctionRate: 0,
          },
        );
        expect(sustainedSubtle.sequential?.toolErrorRate.significantDegradation).toBe(true);
        expect(sustainedSubtle.degraded).toBe(false);
        expect(sustainedSubtle.reasons.some((r) => r.includes("mSPRT"))).toBe(false);

        const healthyMsprt = evaluatePostAdoptionMsprt(
          {
            capturedAt: nowIso,
            windowHours: 168,
            totalTurns: 60,
            toolErrors: 3,
            toolErrorRate: 0.05,
            compactions: 3,
            compactionRate: 0.05,
            totalUsdCost: 3.0,
            usdPerTurn: 0.05,
            corrections: 1,
            correctionRate: 0.017,
          },
          {
            totalTurns: 30,
            toolErrors: 1,
            toolErrorRate: 0.033,
            compactions: 1,
            compactionRate: 0.033,
            totalUsdCost: 1.4,
            usdPerTurn: 0.047,
            corrections: 0,
            correctionRate: 0,
          },
        );
        expect(healthyMsprt.anyDegraded).toBe(false);
        expect(healthyMsprt.toolErrorRate.decision).toBe("safe");

        // One expensive turn in the window moves the mean spend but must not trigger a rollback.
        const spendSpike = evaluatePostAdoptionMsprt(
          {
            capturedAt: nowIso,
            windowHours: 168,
            totalTurns: 100,
            toolErrors: 0,
            toolErrorRate: 0,
            compactions: 0,
            compactionRate: 0,
            totalUsdCost: 0.1,
            usdPerTurn: 0.001,
            corrections: 0,
            correctionRate: 0,
          },
          {
            totalTurns: 100,
            toolErrors: 0,
            toolErrorRate: 0,
            compactions: 0,
            compactionRate: 0,
            totalUsdCost: 10.1,
            usdPerTurn: 0.101,
            corrections: 0,
            correctionRate: 0,
          },
        );
        expect(spendSpike.degradedMetrics).not.toContain("usdPerTurn");

        // Regression guard: small-sample boundary rate (postRate=1.0 at n=10 vs baseline=0.85)
        // must use pooled null variance instead of collapsing varPost to floor and false-alarming.
        const smallSampleBoundary = evaluateSequentialMsprt({
          baselineRate: 0.85,
          baselineN: 200,
          postRate: 1.0,
          postN: 10,
          alpha: 0.05,
        });
        expect(smallSampleBoundary.significantDegradation).toBe(false);
        expect(smallSampleBoundary.pAlwaysValid).toBeGreaterThan(0.05);

        // Direction="lower_is_worse" detects sustained quality drops (0.85 -> 0.65 over 100 turns).
        const qualityDrop = evaluateSequentialMsprt({
          baselineRate: 0.85,
          baselineN: 200,
          postRate: 0.65,
          postN: 100,
          alpha: 0.05,
          direction: "lower_is_worse",
        });
        expect(qualityDrop.significantDegradation).toBe(true);
        expect(qualityDrop.decision).toBe("degraded");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
