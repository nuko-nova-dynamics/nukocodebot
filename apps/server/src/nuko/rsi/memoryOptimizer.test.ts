import { describe, expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_RSI_MEMORY_POLICY,
  RsiMemoryPolicy,
  type RsiTelemetrySummary,
} from "@t3tools/contracts/nuko/rsi";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { MemoryEngine, MemoryMatch } from "../memory/engines.ts";
import {
  appendRecall,
  makeTurnMemory,
  TURN_RECALL_FRAME,
  type TurnRecallStats,
} from "../memory/turnMemory.ts";
import {
  evaluateMemoryPolicy,
  type MemoryCandidate,
  type MemoryEvalCase,
  proposeAdaptiveMemoryPolicy,
  rankAndReconcileMemories,
} from "./memoryOptimizer.ts";

const decodeMemoryPolicy = Schema.decodeUnknownSync(RsiMemoryPolicy);

const makeTelemetry = (overrides: Partial<RsiTelemetrySummary> = {}): RsiTelemetrySummary => ({
  windowHours: 168,
  totalTurns: 20,
  totalTokens: 120_000,
  totalUsdCost: 1.5,
  todayTokens: 30_000,
  todayUsdCost: 0.35,
  avgTurnDurationMs: 2_400,
  toolErrorRate: 0.05,
  compactionCount: 0,
  stallCount: 0,
  recallCount: 12,
  recallAvgInjectedChars: 800,
  recallStaleFiltered: 2,
  recallDuplicatesFiltered: 2,
  byCategory: [],
  ...overrides,
});

describe("RSI Recursive Memory Optimizer", () => {
  describe("rankAndReconcileMemories", () => {
    it("filters stale items and aged transient status lines while keeping durable older facts", () => {
      const matches: MemoryCandidate[] = [
        {
          text: "Staging deployment uses pnpm build and runs smoke tests.",
          engine: "hindsight",
          memory: "own",
          ageHours: 120,
          confidence: 0.9,
        },
        {
          text: "Production is running PostgreSQL 16 for staging and prod.",
          engine: "hindsight",
          memory: "own",
          ageHours: 96,
          confidence: 0.85,
        },
        {
          text: "The staging deployment is currently running.",
          engine: "hindsight",
          memory: "own",
          ageHours: 72,
          confidence: 0.9,
        },
        {
          text: "Staging rollout ended last week",
          engine: "graphiti",
          memory: "own",
          stale: true,
          ageHours: 2,
          confidence: 0.95,
        },
      ];

      const result = rankAndReconcileMemories({
        query: "staging deployment postgres",
        matches,
        policy: { ...DEFAULT_RSI_MEMORY_POLICY, stalenessWindowHours: 24 },
      });

      expect(result.selected.map((m) => m.text)).toEqual([
        "Staging deployment uses pnpm build and runs smoke tests.",
        "Production is running PostgreSQL 16 for staging and prod.",
      ]);
      expect(result.stats.staleFiltered).toBe(2);
      expect(result.stats.selectedCount).toBe(2);
    });

    it("deduplicates near-duplicates keeping the higher-scored fresher match", () => {
      const matches: MemoryCandidate[] = [
        {
          text: "Staging builds always run typecheck before deploy",
          engine: "graphiti",
          memory: "own",
          ageHours: 48,
          confidence: 0.7,
          baseRank: 0,
        },
        {
          text: "Staging builds always run typecheck before deploy.",
          engine: "hindsight",
          memory: "own",
          ageHours: 2,
          confidence: 0.95,
          baseRank: 1,
        },
        {
          text: "Deploy staging uses blue-green routing",
          engine: "hindsight",
          memory: "shared",
          ageHours: 10,
          confidence: 0.85,
          baseRank: 2,
        },
      ];

      const result = rankAndReconcileMemories({
        query: "staging deploy typecheck",
        matches,
      });

      expect(result.selected).toHaveLength(2);
      expect(result.selected[0]?.ageHours).toBe(2);
      expect(result.selected[0]?.confidence).toBe(0.95);
      expect(result.stats.duplicatesFiltered).toBe(1);
    });

    it("reconciles contradicting candidates in favor of the fresher / higher-confidence entry", () => {
      const matches: MemoryCandidate[] = [
        {
          text: "API server listens on port 3000",
          engine: "hindsight",
          memory: "own",
          ageHours: 72,
          confidence: 0.75,
          baseRank: 0,
        },
        {
          text: "API server listens on port 4000",
          engine: "graphiti",
          memory: "own",
          ageHours: 1,
          confidence: 0.92,
          baseRank: 2,
        },
        {
          text: "Auto-deploy is enabled on staging",
          engine: "hindsight",
          memory: "own",
          ageHours: 40,
          confidence: 0.7,
          baseRank: 1,
        },
        {
          text: "Auto-deploy is disabled on staging",
          engine: "hindsight",
          memory: "own",
          ageHours: 3,
          confidence: 0.9,
          baseRank: 3,
        },
      ];

      const result = rankAndReconcileMemories({
        query: "API server port staging auto-deploy",
        matches,
      });

      const texts = result.selected.map((m) => m.text);
      expect(texts).toContain("API server listens on port 4000");
      expect(texts).not.toContain("API server listens on port 3000");
      expect(texts).toContain("Auto-deploy is disabled on staging");
      expect(texts).not.toContain("Auto-deploy is enabled on staging");
      expect(result.stats.staleFiltered).toBe(2);
    });

    it("enforces minRelevanceScore, maxLines, and promptBudgetChars", () => {
      const matches: MemoryCandidate[] = [
        { text: "Alpha deployment uses canary pods.", engine: "hindsight", memory: "own" },
        { text: "Alpha deployment runs smoke checks.", engine: "hindsight", memory: "own" },
        { text: "Alpha deployment notifies Slack.", engine: "hindsight", memory: "own" },
        { text: "Alex likes dark roast espresso.", engine: "hindsight", memory: "own" },
      ];

      const result = rankAndReconcileMemories({
        query: "alpha deployment",
        matches,
        policy: {
          ...DEFAULT_RSI_MEMORY_POLICY,
          minRelevanceScore: 0.2,
          maxLines: 2,
          promptBudgetChars: 75,
        },
      });

      expect(result.stats.lowRelevanceFiltered).toBe(1);
      expect(result.selected.length).toBeLessThanOrEqual(2);
      expect(result.stats.injectedChars).toBeLessThanOrEqual(75);
      expect(result.selected.every((m) => m.text.includes("Alpha deployment"))).toBe(true);
    });

    it("preserves zero-lexical-overlap top semantic hits from Hindsight and Graphiti while dropping lower-ranked noise", () => {
      const matches: MemoryCandidate[] = [
        {
          text: "Production rollout procedure: verify database rollback and canary metrics.",
          engine: "hindsight",
          memory: "own",
          ageHours: 6,
          confidence: 0.92,
          baseRank: 0,
        },
        {
          text: "Verify blue-green switchover health endpoints before shifting traffic.",
          engine: "graphiti",
          memory: "own",
          ageHours: 12,
          confidence: 0.88,
          baseRank: 1,
        },
        {
          text: "Downtown espresso bar opens at 7 AM on weekdays.",
          engine: "hindsight",
          memory: "own",
          ageHours: 4,
          confidence: 0.9,
          baseRank: 3,
        },
      ];

      const result = rankAndReconcileMemories({
        query: "cutover checklist",
        matches,
        policy: DEFAULT_RSI_MEMORY_POLICY,
      });

      const texts = result.selected.map((m) => m.text);
      expect(texts).toContain(
        "Production rollout procedure: verify database rollback and canary metrics.",
      );
      expect(texts).toContain(
        "Verify blue-green switchover health endpoints before shifting traffic.",
      );
      expect(texts).not.toContain("Downtown espresso bar opens at 7 AM on weekdays.");
      expect(result.stats.lowRelevanceFiltered).toBe(1);
      expect(result.stats.avgRelevance).toBeGreaterThan(0);
    });

    it("protects query-relevant corrections and rescued contradictions while dropping unrelated cues, unconditional source tags, and multi-group zero-overlap noise", () => {
      const matches: MemoryCandidate[] = [
        {
          text: "Primary database host is pg-legacy-01.internal",
          engine: "hindsight",
          memory: "own",
          ageHours: 120,
          confidence: 0.72,
          baseRank: 0,
        },
        {
          text: "Primary database host is pg-green-02.internal",
          engine: "graphiti",
          memory: "own",
          ageHours: 2,
          confidence: 0.96,
          baseRank: 5,
        },
        {
          text: "Stop using pg-legacy-01 for staging reads, use pg-green-02 instead.",
          engine: "graphiti",
          memory: "own",
          ageHours: 3,
          confidence: 0.95,
          baseRank: 4,
        },
        {
          text: "Stop using ops@ Chrome for billing tasks, use Ardia instead.",
          engine: "graphiti",
          memory: "own",
          ageHours: 3,
          confidence: 0.95,
          baseRank: 4,
        },
        {
          text: "[Source: Alex] Coffee grinder dial stays at setting 14.",
          engine: "hindsight",
          memory: "own",
          ageHours: 2,
          confidence: 0.95,
          baseRank: 2,
        },
        {
          text: "Unrelated hiking trail map for weekend trip.",
          engine: "hindsight",
          memory: "own",
          ageHours: 1,
          confidence: 0.85,
          baseRank: 5,
        },
      ];

      const result = rankAndReconcileMemories({
        query: "pg-legacy-01 connection details",
        matches,
        policy: { ...DEFAULT_RSI_MEMORY_POLICY, minRelevanceScore: 0.5 },
      });

      const texts = result.selected.map((m) => m.text);
      // Fresher contradicting host rescues itself and replaces pg-legacy-01 despite rank 5 and low lexical overlap.
      expect(texts).toContain("Primary database host is pg-green-02.internal");
      expect(texts).not.toContain("Primary database host is pg-legacy-01.internal");
      // Query-relevant correction cue survives even below strict minRelevanceScore.
      expect(texts).toContain(
        "Stop using pg-legacy-01 for staging reads, use pg-green-02 instead.",
      );
      // Unrelated cue and unconditional [Source: Alex] noise are dropped.
      expect(texts).not.toContain("Stop using ops@ Chrome for billing tasks, use Ardia instead.");
      expect(texts).not.toContain("[Source: Alex] Coffee grinder dial stays at setting 14.");
      expect(texts).not.toContain("Unrelated hiking trail map for weekend trip.");
    });

    it("caps zero-lexical-overlap semantic survivors across all groups, reconciles all contradicted claims, and honors precomputedRelevance", () => {
      // Multi-group zero-lexical-overlap flood (4 groups x rank 0..1 = 8 noise items) is capped to 2 overall.
      const multiGroupNoise: MemoryCandidate[] = [
        {
          text: "Unrelated alpha fact one.",
          engine: "hindsight",
          memory: "own",
          baseRank: 0,
          confidence: 0.9,
        },
        {
          text: "Unrelated beta fact two.",
          engine: "hindsight",
          memory: "shared",
          baseRank: 0,
          confidence: 0.85,
        },
        {
          text: "Unrelated gamma fact three.",
          engine: "graphiti",
          memory: "own",
          baseRank: 0,
          confidence: 0.8,
        },
        {
          text: "Unrelated delta fact four.",
          engine: "graphiti",
          memory: "shared",
          baseRank: 0,
          confidence: 0.75,
        },
        {
          text: "Unrelated epsilon fact five.",
          engine: "hindsight",
          memory: "own",
          baseRank: 1,
          confidence: 0.9,
        },
        {
          text: "Unrelated zeta fact six.",
          engine: "graphiti",
          memory: "own",
          baseRank: 1,
          confidence: 0.85,
        },
      ];
      const capped = rankAndReconcileMemories({
        query: "cutover checklist",
        matches: multiGroupNoise,
        policy: DEFAULT_RSI_MEMORY_POLICY,
      });
      expect(capped.selected).toHaveLength(2);
      expect(capped.stats.lowRelevanceFiltered).toBe(4);

      // A fresher rescued contradiction reconciles against EVERY accepted claim it contradicts.
      const multiContradict: MemoryCandidate[] = [
        {
          text: "Staging deploys always require manual approval.",
          engine: "hindsight",
          memory: "own",
          ageHours: 96,
          confidence: 0.8,
          baseRank: 0,
        },
        {
          text: "Manual approval is enabled for staging deploys.",
          engine: "graphiti",
          memory: "own",
          ageHours: 72,
          confidence: 0.8,
          baseRank: 1,
        },
        {
          text: "Manual approval is never required for staging deploys.",
          engine: "graphiti",
          memory: "own",
          ageHours: 1,
          confidence: 0.98,
          baseRank: 5,
        },
      ];
      const reconciled = rankAndReconcileMemories({
        query: "staging deploys manual approval",
        matches: multiContradict,
        policy: DEFAULT_RSI_MEMORY_POLICY,
      });
      expect(reconciled.selected.map((m) => m.text)).toEqual([
        "Manual approval is never required for staging deploys.",
      ]);

      // Carried precomputedRelevance (e.g. Tier-0 BM25 topic match) preserves zero-claim-overlap entries.
      const topicOnlyMatch = rankAndReconcileMemories({
        query: "Release readiness",
        matches: [
          {
            text: "Run pnpm smoke:prod and verify Sentry error rate stays below 0.1%.",
            engine: "knowledge",
            memory: "own",
            confidence: 0.9,
            baseRank: 0,
            precomputedRelevance: 0.78,
          },
        ],
        policy: DEFAULT_RSI_MEMORY_POLICY,
      });
      expect(topicOnlyMatch.selected.map((m) => m.text)).toEqual([
        "Run pnpm smoke:prod and verify Sentry error rate stays below 0.1%.",
      ]);

      // Zero-lexical-overlap cap (=2) is enforced AFTER contradiction rescue and reconciliation,
      // keeping rescued contradiction winners ahead of unrelated zero-overlap semantic hits.
      const rescuePlusNoise: MemoryCandidate[] = [
        {
          text: "Staging HTTP listener uses port 3000.",
          engine: "hindsight",
          memory: "own",
          ageHours: 96,
          confidence: 0.8,
          baseRank: 0,
        },
        {
          text: "Staging HTTP listener uses port 4200.",
          engine: "graphiti",
          memory: "own",
          ageHours: 1,
          confidence: 0.96,
          baseRank: 5,
        },
        {
          text: "Unrelated alpha fact one.",
          engine: "hindsight",
          memory: "own",
          ageHours: 2,
          confidence: 0.92,
          baseRank: 0,
        },
        {
          text: "Unrelated beta fact two.",
          engine: "graphiti",
          memory: "own",
          ageHours: 2,
          confidence: 0.85,
          baseRank: 0,
        },
      ];
      const rescuedCapped = rankAndReconcileMemories({
        query: "port 3000",
        matches: rescuePlusNoise,
        policy: { ...DEFAULT_RSI_MEMORY_POLICY, minRelevanceScore: 0.5 },
      });
      // Query "port 3000" matches "port" in both listener lines; test a true zero-overlap rescue
      // against a lexical claim (e.g. "legacy" only appears in the old claim, not in the new one).
      const trueZeroOverlapRescue = rankAndReconcileMemories({
        query: "pg-legacy-01",
        matches: [
          {
            text: "Primary database host is pg-legacy-01.internal",
            engine: "hindsight",
            memory: "own",
            ageHours: 120,
            confidence: 0.72,
            baseRank: 0,
          },
          {
            text: "Primary database host is pg-green-02.internal",
            engine: "graphiti",
            memory: "own",
            ageHours: 1,
            confidence: 0.96,
            baseRank: 5,
          },
          {
            text: "Unrelated alpha fact one.",
            engine: "hindsight",
            memory: "own",
            ageHours: 2,
            confidence: 0.92,
            baseRank: 0,
          },
          {
            text: "Unrelated beta fact two.",
            engine: "graphiti",
            memory: "own",
            ageHours: 2,
            confidence: 0.85,
            baseRank: 0,
          },
        ],
        policy: DEFAULT_RSI_MEMORY_POLICY,
      });
      const zeroOverlapTexts = trueZeroOverlapRescue.selected.map((m) => m.text);
      expect(zeroOverlapTexts).toHaveLength(2);
      expect(zeroOverlapTexts).toContain("Primary database host is pg-green-02.internal");
      expect(zeroOverlapTexts).not.toContain("Primary database host is pg-legacy-01.internal");
      expect(zeroOverlapTexts).toContain("Unrelated alpha fact one.");
      expect(zeroOverlapTexts).not.toContain("Unrelated beta fact two.");
      expect(trueZeroOverlapRescue.stats.lowRelevanceFiltered).toBe(1);
      expect(rescuedCapped.selected.map((m) => m.text)).toContain(
        "Staging HTTP listener uses port 4200.",
      );
    });

    it("improves recall@k on zero-overlap paraphrase, contradiction, and temporal supersession cases", () => {
      const hardCases: MemoryEvalCase[] = [
        {
          id: "paraphrase-cutover",
          query: "cutover checklist",
          candidates: [
            {
              text: "Production rollout procedure requires smoke verification and rollback drill.",
              engine: "hindsight",
              memory: "own",
              ageHours: 8,
              confidence: 0.94,
              baseRank: 0,
            },
            {
              text: "Favorite taco restaurant near the airport.",
              engine: "hindsight",
              memory: "own",
              ageHours: 2,
              confidence: 0.9,
              baseRank: 3,
            },
          ],
          expectedSubstrings: ["Production rollout procedure"],
          forbiddenSubstrings: ["taco restaurant"],
        },
        {
          id: "paraphrase-auth-browser",
          query: "login portal profile",
          candidates: [
            {
              text: "[Scope: service=Clerk | Source: Alex] Open dashboard.clerk.com in Ardia instead of ops@ Chrome.",
              engine: "graphiti",
              memory: "own",
              ageHours: 4,
              confidence: 0.96,
              baseRank: 0,
            },
            {
              text: "Office plant watering schedule is every Thursday.",
              engine: "graphiti",
              memory: "own",
              ageHours: 4,
              confidence: 0.8,
              baseRank: 3,
            },
          ],
          expectedSubstrings: ["Ardia"],
          forbiddenSubstrings: ["watering schedule"],
        },
        {
          id: "temporal-supersession-zero-overlap",
          query: "checkout gateway",
          candidates: [
            {
              text: "Switched payment processor from Braintree to Stripe instead for live charges.",
              engine: "hindsight",
              memory: "own",
              ageHours: 5,
              confidence: 0.95,
              baseRank: 1,
              supersedes: true,
            },
            {
              text: "Braintree sandbox credentials expired last quarter.",
              engine: "hindsight",
              memory: "own",
              stale: true,
              ageHours: 200,
              confidence: 0.7,
              baseRank: 0,
            },
          ],
          expectedSubstrings: ["Stripe"],
          forbiddenSubstrings: ["sandbox credentials"],
        },
        {
          id: "contradiction-low-rank-fresher",
          query: "staging port 3000",
          candidates: [
            {
              text: "Staging HTTP listener runs on port 3000",
              engine: "hindsight",
              memory: "own",
              ageHours: 96,
              confidence: 0.75,
              baseRank: 0,
            },
            {
              text: "Staging HTTP listener runs on port 4200",
              engine: "graphiti",
              memory: "own",
              ageHours: 1,
              confidence: 0.95,
              baseRank: 4,
            },
          ],
          expectedSubstrings: ["port 4200"],
          forbiddenSubstrings: ["port 3000"],
        },
      ];

      const hybridEval = evaluateMemoryPolicy(hardCases, DEFAULT_RSI_MEMORY_POLICY);
      expect(hybridEval.recall).toBe(1);
      expect(hybridEval.precision).toBe(1);
      expect(hybridEval.staleLeakRate).toBe(0);
      expect(hybridEval.passedCases).toBe(hardCases.length);
    });
  });

  describe("evaluateMemoryPolicy", () => {
    it("scores clean precision/recall policies above noisy or leaky policies", () => {
      const cases: MemoryEvalCase[] = [
        {
          id: "case-port-reconcile",
          query: "API server port configuration",
          candidates: [
            {
              text: "API server listens on port 3000",
              engine: "hindsight",
              memory: "own",
              ageHours: 96,
              confidence: 0.7,
            },
            {
              text: "API server listens on port 4000",
              engine: "hindsight",
              memory: "own",
              ageHours: 2,
              confidence: 0.95,
            },
            {
              text: "API migration is currently running",
              engine: "hindsight",
              memory: "own",
              ageHours: 48,
              confidence: 0.8,
            },
            {
              text: "Unrelated coffee shop address in Brooklyn",
              engine: "hindsight",
              memory: "own",
              ageHours: 1,
              confidence: 0.9,
            },
          ],
          expectedSubstrings: ["port 4000"],
          forbiddenSubstrings: ["port 3000", "currently running", "coffee shop"],
          maxTokens: 60,
        },
        {
          id: "case-dedup-deploy",
          query: "staging deploy command",
          candidates: [
            {
              text: "Run pnpm deploy:staging for staging releases",
              engine: "hindsight",
              memory: "own",
              ageHours: 3,
              confidence: 0.9,
            },
            {
              text: "Run pnpm deploy:staging for staging releases.",
              engine: "graphiti",
              memory: "own",
              ageHours: 20,
              confidence: 0.7,
            },
            {
              text: "Weekend hiking trail recommendations",
              engine: "hindsight",
              memory: "own",
              ageHours: 1,
              confidence: 0.85,
            },
          ],
          expectedSubstrings: ["pnpm deploy:staging"],
          forbiddenSubstrings: ["hiking"],
          maxTokens: 60,
        },
      ];

      const goodEval = evaluateMemoryPolicy(cases, DEFAULT_RSI_MEMORY_POLICY);
      const sloppyEval = evaluateMemoryPolicy(cases, {
        ...DEFAULT_RSI_MEMORY_POLICY,
        minRelevanceScore: 0,
        stalenessWindowHours: 720,
        dedupThreshold: 0.98,
      });

      expect(goodEval.passedCases).toBe(2);
      expect(goodEval.totalCases).toBe(2);
      expect(goodEval.recall).toBe(1);
      expect(goodEval.precision).toBe(1);
      expect(goodEval.staleLeakRate).toBe(0);
      expect(goodEval.duplicateRate).toBe(0);
      expect(goodEval.score).toBe(1);
      expect(goodEval.score).toBeGreaterThan(sloppyEval.score);
      expect(sloppyEval.staleLeakRate).toBeGreaterThan(0);
    });
  });

  describe("proposeAdaptiveMemoryPolicy", () => {
    it("tightens budget, relevance, staleness, and dedup under heavy bloat and filter churn", () => {
      const proposal = proposeAdaptiveMemoryPolicy(
        DEFAULT_RSI_MEMORY_POLICY,
        makeTelemetry({
          totalTurns: 25,
          recallCount: 20,
          recallAvgInjectedChars: 1_500,
          recallStaleFiltered: 24,
          recallDuplicatesFiltered: 22,
          compactionCount: 7,
        }),
      );

      expect(proposal).not.toBeNull();
      const validated = decodeMemoryPolicy(proposal!.policy);
      expect(validated.promptBudgetChars).toBeLessThan(DEFAULT_RSI_MEMORY_POLICY.promptBudgetChars);
      expect(validated.minRelevanceScore).toBeGreaterThan(
        DEFAULT_RSI_MEMORY_POLICY.minRelevanceScore,
      );
      expect(validated.stalenessWindowHours).toBeLessThan(
        DEFAULT_RSI_MEMORY_POLICY.stalenessWindowHours,
      );
      expect(validated.dedupThreshold).toBeLessThan(DEFAULT_RSI_MEMORY_POLICY.dedupThreshold);
      expect(proposal!.rationale.length).toBeGreaterThan(10);
    });

    it("relaxes relevance and expands maxLines when recall coverage is low", () => {
      const strictPolicy: RsiMemoryPolicy = {
        ...DEFAULT_RSI_MEMORY_POLICY,
        promptBudgetChars: 900,
        maxLines: 5,
        minRelevanceScore: 0.45,
      };
      const proposal = proposeAdaptiveMemoryPolicy(
        strictPolicy,
        makeTelemetry({
          totalTurns: 20,
          recallCount: 2,
          recallAvgInjectedChars: 110,
          recallStaleFiltered: 0,
          recallDuplicatesFiltered: 0,
          compactionCount: 0,
        }),
      );

      expect(proposal).not.toBeNull();
      const validated = decodeMemoryPolicy(proposal!.policy);
      expect(validated.minRelevanceScore).toBeLessThan(strictPolicy.minRelevanceScore);
      expect(validated.maxLines).toBeGreaterThan(strictPolicy.maxLines);
      expect(validated.promptBudgetChars).toBeGreaterThan(strictPolicy.promptBudgetChars);
    });

    it("returns null when telemetry is sparse or policy is already well-tuned", () => {
      expect(
        proposeAdaptiveMemoryPolicy(DEFAULT_RSI_MEMORY_POLICY, makeTelemetry({ totalTurns: 2 })),
      ).toBeNull();
      expect(proposeAdaptiveMemoryPolicy(DEFAULT_RSI_MEMORY_POLICY, makeTelemetry())).toBeNull();
    });
  });

  describe("turnMemory surgical policy & stats hook", () => {
    it("applies RsiMemoryPolicy in appendRecall, splits Honcho/memory budgets, and reports stats", () => {
      const matches: MemoryMatch[] = [
        {
          engine: "hindsight",
          memory: "own",
          text: "Staging server listens on port 4000",
        },
        {
          engine: "graphiti",
          memory: "own",
          text: "Staging server listens on port 4000.",
        },
        {
          engine: "hindsight",
          memory: "own",
          text: "Old staging port note",
          stale: "ended",
        },
        {
          engine: "hindsight",
          memory: "own",
          text: "Completely unrelated gardening reminder",
        },
        {
          engine: "honcho",
          memory: "own",
          text: "Alex prefers concise bullet summaries.",
        },
      ];

      let captured: TurnRecallStats | undefined;
      const out = appendRecall("Base prompt", matches, [], {
        policy: {
          ...DEFAULT_RSI_MEMORY_POLICY,
          promptBudgetChars: 600,
          aboutOwnerBudgetChars: 300,
          minRelevanceScore: 0.25,
        },
        query: "staging server port",
        onRecallStats: (stats) => {
          captured = stats;
        },
      });

      expect(out).toContain("Staging server listens on port 4000");
      expect(out).toContain(TURN_RECALL_FRAME.aboutOwner());
      expect(out).toContain("Alex prefers concise bullet summaries.");
      expect(out).not.toContain("Old staging port note");
      expect(out).not.toContain("gardening reminder");
      expect(captured).toBeDefined();
      expect(captured!.staleFiltered).toBe(1);
      expect(captured!.duplicatesFiltered).toBe(1);
      expect(captured!.selectedCount).toBe(2);
      expect(captured!.injectedChars).toBeGreaterThan(0);
    });

    it.effect(
      "wires policy and onRecallStats through makeTurnMemory without changing defaults",
      () =>
        Effect.gen(function* () {
          const botId = ThreadId.make("bot-mem-opt-hook");
          const engine: MemoryEngine = {
            name: "hindsight",
            recall: () =>
              Effect.succeed({
                groups: [
                  [
                    {
                      engine: "hindsight",
                      memory: "own",
                      text: "Release pipeline uses pnpm release",
                    },
                    {
                      engine: "hindsight",
                      memory: "own",
                      text: "Release pipeline uses pnpm release.",
                    },
                    {
                      engine: "hindsight",
                      memory: "own",
                      text: "Outdated release note",
                      stale: "ended",
                    },
                  ],
                ],
                unavailable: [],
                down: false,
              }),
          };

          let stats: TurnRecallStats | undefined;
          const turnMemory = makeTurnMemory(
            {},
            {
              engines: [engine],
              background: (write) => write,
              policy: DEFAULT_RSI_MEMORY_POLICY,
              onRecallStats: (next) => {
                stats = next;
              },
            },
          );

          const message = {
            id: MessageId.make("msg-1"),
            role: "user" as const,
            text: "How does the release pipeline run?",
            runId: null,
            streaming: false,
            createdBy: "user" as const,
            creationSource: "web" as const,
          };

          const rendered = yield* turnMemory(botId, message, [message], "User prompt");
          expect(rendered).toContain("Release pipeline uses pnpm release");
          expect(rendered).not.toContain("Outdated release note");
          expect(stats).toBeDefined();
          expect(stats!.staleFiltered).toBe(1);
          expect(stats!.duplicatesFiltered).toBe(1);
          expect(stats!.selectedCount).toBe(1);
        }),
    );

    it("preserves order-sensitive relational instructions and applies reportedAt age against shortened stalenessWindowHours", () => {
      const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
      const matches: MemoryMatch[] = [
        {
          engine: "hindsight",
          memory: "own",
          text: "Deploy staging before production.",
          reportedAt: nowMs - 30 * 60_000,
        },
        {
          engine: "graphiti",
          memory: "own",
          text: "Deploy production before staging.",
          reportedAt: nowMs - 20 * 60_000,
        },
        {
          engine: "hindsight",
          memory: "own",
          text: "Staging deploy migration is running",
          reportedAt: nowMs - 6 * 3_600_000,
        },
        {
          engine: "hindsight",
          memory: "own",
          text: "Staging deploy build is currently running",
          reportedAt: nowMs - 30 * 60_000,
        },
      ];

      let captured: TurnRecallStats | undefined;
      const out = appendRecall("Base prompt", matches, [], {
        policy: {
          ...DEFAULT_RSI_MEMORY_POLICY,
          stalenessWindowHours: 1,
          minRelevanceScore: 0.1,
        },
        nowMs,
        query: "deploy staging production status",
        onRecallStats: (stats) => {
          captured = stats;
        },
      });

      expect(out).toContain("Deploy staging before production.");
      expect(out).toContain("Deploy production before staging.");
      expect(out).not.toContain("Staging deploy migration is running");
      expect(out).toContain("Staging deploy build is currently running");
      expect(captured).toBeDefined();
      expect(captured!.staleFiltered).toBe(1);
      expect(captured!.duplicatesFiltered).toBe(0);
    });

    it("filters out-of-scope memories before applying maxLines so eligible hits are not crowded out", () => {
      const matches: MemoryMatch[] = [
        {
          engine: "hindsight",
          memory: "own",
          text: "[scope: service=Linear] Never retry failed webhooks for Linear.",
        },
        {
          engine: "hindsight",
          memory: "own",
          text: "[scope: service=Stripe] Retry webhooks twice for Stripe.",
        },
        {
          engine: "hindsight",
          memory: "own",
          text: "[scope: service=GitHub] Retry webhooks up to 3 times for GitHub.",
        },
      ];

      const out = appendRecall("Base prompt", matches, [], {
        policy: {
          ...DEFAULT_RSI_MEMORY_POLICY,
          maxLines: 1,
          minRelevanceScore: 0.1,
        },
        query: "How should I retry failed webhooks for GitHub?",
      });

      expect(out).toContain("Retry webhooks up to 3 times for GitHub.");
      expect(out).not.toContain("Linear");
      expect(out).not.toContain("Stripe");
    });

    it("budgets against the 380-char clipped recall line so long Hindsight facts are kept", () => {
      const longFact = `Staging deployment checklist: ${"verify database migrations and rollback steps ".repeat(45)}`;
      expect(longFact.length).toBeGreaterThan(1_800);

      const out = appendRecall(
        "Base prompt",
        [{ engine: "hindsight", memory: "own", text: longFact }],
        [],
        {
          policy: {
            ...DEFAULT_RSI_MEMORY_POLICY,
            promptBudgetChars: 1_600,
            minRelevanceScore: 0.1,
          },
          query: "staging deployment checklist migrations",
        },
      );

      expect(out).toContain("Staging deployment checklist:");
    });
  });
});
