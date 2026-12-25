import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_RSI_DREAM_POLICY,
  type RsiDreamPolicy,
  type RsiDreamReport,
} from "@t3tools/contracts/nuko/rsi";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  DREAM_NEEDS_ISOLATING_PROVIDER_REASON,
  dreamLaunchParts,
  ensureDreamTable,
  findDreamRun,
  recordDreamSettlementOutcome,
  verifyDreamReplyAtSettlement,
  type PersistedDreamRun,
} from "../memory/dream.ts";
import {
  dreamProposalFingerprint,
  formatVerifiedDreamSummary,
  parseDreamProposals,
} from "../memory/dreamFactCheck.ts";
import {
  evaluateDreamEffectiveness,
  persistDreamSettlement,
  readDreamRsiContext,
} from "./dreamIntegration.ts";
import {
  ensureRsiTables,
  listDreamReports,
  listImprovements,
  listWeaknesses,
  savePolicyCheckpoint,
  upsertWeakness,
} from "./store.ts";

const botThreadId = ThreadId.make("thread:bot-rsi-dream");
const taskId = ScheduledTaskId.make("task:dream-rsi");
const claudeModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-sonnet-4-6",
};

const openCodeModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("opencode"),
  model: "opencode/muse-ember-1.1-free",
};

const mockProjections = {
  findThread: () =>
    Effect.succeed({
      id: botThreadId,
      title: "Scout",
      botConfig: { openWork: [] },
    } as never),
} as never;

const insertOwnerMessage = (
  sql: SqlClient.SqlClient,
  input: { readonly id: string; readonly text: string; readonly createdAt: string },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
    VALUES
      (${input.id}, ${botThreadId}, NULL, 'node:root', 'user', 0,
       ${input.createdAt}, ${input.createdAt}, ${JSON.stringify({
         id: input.id,
         threadId: botThreadId,
         runId: null,
         nodeId: "node:root",
         role: "user",
         text: input.text,
         attachments: [],
         streaming: false,
         createdBy: "user",
         creationSource: "web",
         createdAt: input.createdAt,
         updatedAt: input.createdAt,
       })})
  `.pipe(Effect.asVoid);

const insertWorkerThreadWithRun = Effect.fn("DreamIntegrationTest.insertWorker")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string;
    readonly title: string;
    readonly runId: string;
    readonly status: string;
    readonly completedAt: string;
    readonly errorMessage?: string;
    readonly groupedUnder?: ThreadId;
  },
) {
  const parent = input.groupedUnder ?? botThreadId;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      ${input.threadId}, 'proj:1', ${input.title}, 'claudeAgent', 'full-access', 'default',
      NULL, ${input.completedAt}, ${input.completedAt}, NULL, NULL,
      ${JSON.stringify({
        id: input.threadId,
        groupedUnderThreadId: parent,
      })}
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
    ) VALUES (
      ${input.runId}, ${input.threadId}, 1, 'claudeAgent', ${input.status},
      ${input.completedAt}, ${input.completedAt},
      ${JSON.stringify(
        input.errorMessage === undefined ? {} : { errorMessage: input.errorMessage },
      )}
    )
  `;
});

const makeReport = (
  overrides: Partial<RsiDreamReport> & { readonly occurrenceId: string },
): RsiDreamReport => ({
  occurrenceId: overrides.occurrenceId,
  botThreadId,
  status: overrides.status ?? "completed",
  skipReason: overrides.skipReason ?? null,
  exchangesReviewed: overrides.exchangesReviewed ?? 6,
  workerThreadsReviewed: overrides.workerThreadsReviewed ?? 1,
  learnedCount: overrides.learnedCount ?? 1,
  outdatedCount: overrides.outdatedCount ?? 0,
  ideasCount: overrides.ideasCount ?? 0,
  hypothesesCount: overrides.hypothesesCount ?? 0,
  weaknessesCount: overrides.weaknessesCount ?? 0,
  rejectedCount: overrides.rejectedCount ?? 0,
  rejectedReasons: overrides.rejectedReasons ?? [],
  appliedCount: overrides.appliedCount ?? 1,
  usefulnessScore: overrides.usefulnessScore ?? 1,
  tokenCost: overrides.tokenCost ?? 1_000,
  usdCost: overrides.usdCost ?? 0.02,
  summary: overrides.summary ?? "Summary",
  createdAt: overrides.createdAt ?? "2026-12-04T02:30:00.000Z",
});

describe("dreamFactCheck RSI extensions", () => {
  const ownerMessages = [
    "Keep PR summaries under 100 words.",
    "Always run check:changed before pushing.",
    "Deploy staging at 14:00.",
  ];

  it("verifies hypotheses and weaknesses deterministically, clamps severity, and blocks secrets/hoarding", () => {
    const raw = JSON.stringify({
      hypotheses: [
        {
          text: "Trim stale recall lines older than 24h before injecting memory context.",
          basis: "Two worker runs repeated outdated deploy steps from stale recall.",
          testPlan: "Compare recall precision on 10 recent turns with 24h vs 72h window.",
          from: [1],
        },
        {
          text: "Cross-thread hypothesis without owner message citations.",
          basis: "Worker threads repeatedly timed out on large git diffs.",
          testPlan: "Limit diff preview to 200 lines and measure turn duration.",
        },
        {
          text: "Leaked key sk-ant-api03-1234567890abcdefghijklmnop in hypothesis.",
          basis: "Observed once.",
          testPlan: "Check secret filter.",
        },
        {
          text: "The github MCP server is unavailable during night runs.",
          basis: "Saw an error once.",
          testPlan: "Skip MCP calls.",
        },
        {
          text: "Missing testPlan should be rejected.",
          basis: "Only basis provided.",
          testPlan: "   ",
        },
        {
          text: "Out of range citation should fail.",
          basis: "Has basis.",
          testPlan: "Has test plan.",
          from: [99],
        },
      ],
      weaknesses: [
        {
          title: "Recall injects duplicate preference bullets",
          domain: "memory",
          evidence: "Three turns repeated identical preference bullets.",
          severity: 9,
        },
        {
          title: "Worker retry stalls after timeout",
          domain: "behavior",
          evidence: "Worker exited with timeout without summarizing partial diff.",
          severity: 0,
        },
        {
          title: "Invalid domain weakness",
          domain: "not_a_domain",
          evidence: "Should be rejected.",
          severity: 3,
        },
        {
          title: "Secret in weakness evidence",
          domain: "software",
          evidence: "password=supersecretvalue123 caused auth retry.",
          severity: 4,
        },
        {
          title: "Negative tool claim weakness",
          domain: "behavior",
          evidence: "The browser tool is broken and cannot access docs.",
          severity: 3,
        },
      ],
    });

    const parsed = parseDreamProposals(raw, ownerMessages)!;
    assert.isNotNull(parsed);
    assert.strictEqual(parsed.hypotheses.length, 2);
    assert.deepStrictEqual(parsed.hypotheses[0]!.from, [1]);
    assert.deepStrictEqual(parsed.hypotheses[1]!.from, []);
    assert.strictEqual(parsed.weaknesses.length, 2);
    assert.strictEqual(parsed.weaknesses[0]!.severity, 5);
    assert.strictEqual(parsed.weaknesses[1]!.severity, 1);
    assert.strictEqual(parsed.rejected.length, 7);

    const summary = formatVerifiedDreamSummary(parsed)!;
    assert.include(summary, "Hypotheses to test:");
    assert.include(summary, "Trim stale recall lines older than 24h");
    assert.include(summary, "Weaknesses spotted:");
    assert.include(summary, "[memory, sev 5/5] Recall injects duplicate preference bullets");
    assert.include(summary, "[behavior, sev 1/5] Worker retry stalls after timeout");
  });

  it("keeps summary byte-for-byte free of hypothesis/weakness sections when both arrays are empty", () => {
    const raw = JSON.stringify({
      learned: [
        {
          text: "Alex wants PR summaries under 100 words.",
          from: [1],
          evidence: ["Keep PR summaries under 100 words."],
          confidence: 0.9,
        },
      ],
    });
    const parsed = parseDreamProposals(raw, ownerMessages)!;
    assert.deepStrictEqual(parsed.hypotheses, []);
    assert.deepStrictEqual(parsed.weaknesses, []);
    const summary = formatVerifiedDreamSummary(parsed)!;
    assert.notInclude(summary, "Hypotheses to test:");
    assert.notInclude(summary, "Weaknesses spotted:");
  });

  it("enforces custom options (limits, minConfidence) and anti-loop fingerprint suppression", () => {
    const fp = dreamProposalFingerprint("learned", "Alex wants PR summaries under 100 words!");
    assert.strictEqual(
      fp,
      dreamProposalFingerprint("LEARNED", "  alex wants PR summaries under 100 words. "),
    );

    const raw = JSON.stringify({
      learned: [
        {
          text: "Alex wants PR summaries under 100 words.",
          from: [1],
          evidence: ["Keep PR summaries under 100 words."],
          confidence: 0.95,
        },
        {
          text: "Always run check:changed before pushing.",
          from: [2],
          evidence: ["Always run check:changed before pushing."],
          confidence: 0.8,
        },
        {
          text: "Deploy staging at 14:00.",
          from: [3],
          evidence: ["Deploy staging at 14:00."],
          confidence: 0.92,
        },
      ],
    });

    const parsed = parseDreamProposals(raw, ownerMessages, undefined, {
      maxLearned: 1,
      minConfidence: 0.85,
      suppressedFingerprints: new Set([fp]),
    })!;
    assert.strictEqual(parsed.learned.length, 1);
    assert.strictEqual(parsed.learned[0]!.text, "Deploy staging at 14:00.");
    assert.strictEqual(parsed.rejected.length, 2);
    assert.strictEqual(
      parsed.rejected[0]!.reason,
      "Recently proposed in a prior dream (anti-loop cooldown).",
    );
    assert.include(parsed.rejected[1]!.reason, "0.85");
  });
});

describe("dreamIntegration RSI bridge", () => {
  it.effect("degrades cleanly when optional RSI and projection tables are absent", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-05T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const context = yield* readDreamRsiContext(
        sql,
        botThreadId,
        DEFAULT_RSI_DREAM_POLICY,
        "2026-12-04T02:30:00.000Z",
      );
      assert.deepStrictEqual(context.workerSummaries, []);
      assert.deepStrictEqual(context.knowledgeGaps, []);
      assert.deepStrictEqual(context.openWeaknesses, []);
      assert.strictEqual(context.recentFingerprints.size, 0);
      assert.isNull(context.recentUsefulnessAvg);
      assert.isNull(context.promptSection);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "reads cross-thread worker outcomes, knowledge gaps, open weaknesses, cooldown fingerprints, and masks secrets within 2,400 chars",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-05T02:30:00.000Z"));
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);

        yield* insertWorkerThreadWithRun(sql, {
          threadId: "thread:worker-ok",
          title: "Refactor recall pipeline",
          runId: "run:worker-ok",
          status: "completed",
          completedAt: "2026-12-04T18:00:00.000Z",
        });
        yield* insertWorkerThreadWithRun(sql, {
          threadId: "thread:worker-fail",
          title: "Sync token sk-ant-api03-1234567890abcdefghijklmnop",
          runId: "run:worker-fail",
          status: "failed",
          completedAt: "2026-12-04T20:00:00.000Z",
          errorMessage: "Failed auth with token=my-secret-token-value-99",
        });
        // Older worker before sinceIso should be excluded.
        yield* insertWorkerThreadWithRun(sql, {
          threadId: "thread:worker-old",
          title: "Old migration",
          runId: "run:worker-old",
          status: "completed",
          completedAt: "2026-12-01T00:00:00.000Z",
        });

        // Contradicted + stale + high-confidence active knowledge entries.
        yield* sql`
          INSERT INTO nuko_rsi_knowledge (
            id, bot_thread_id, scope, project_id, topic, claim, evidence_json,
            source_type, source_ref, confidence, freshness_days, verified_at,
            expires_at, version, status, contradicts_id, shared_from_bot_id,
            created_at, updated_at
          ) VALUES
            ('k1', ${botThreadId}, 'private', NULL, 'deploy-window', 'Deploys happen on Fridays', '[]',
             'experience', NULL, 0.9, 30, '2026-12-04T10:00:00.000Z', NULL, 1, 'contradicted', NULL, NULL,
             '2026-12-04T10:00:00.000Z', '2026-12-04T10:00:00.000Z'),
            ('k2', ${botThreadId}, 'private', NULL, 'api-endpoint', 'Uses key sk-ant-api03-1234567890abcdefghijklmnop', '[]',
             'experience', NULL, 0.5, 30, '2026-12-04T10:00:00.000Z', NULL, 1, 'active', NULL, NULL,
             '2026-12-04T10:00:00.000Z', '2026-12-04T10:00:00.000Z'),
            ('k3', ${botThreadId}, 'private', NULL, 'fresh-fact', 'Verified current preference', '[]',
             'owner', NULL, 0.95, 30, '2026-12-05T00:00:00.000Z', NULL, 1, 'active', NULL, NULL,
             '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')
        `;

        yield* upsertWeakness(sql, {
          id: "w1",
          botThreadId,
          domain: "memory",
          source: "telemetry",
          title: "Stale recall snippets injected repeatedly",
          evidence: "Observed across 4 turns",
          fingerprint: "weakness:stale-recall",
          severity: 4,
          nowIso: "2026-12-04T12:00:00.000Z",
        });

        // Recent dream report inside cooldown (72h) and expired one outside cooldown.
        const recentProposals = parseDreamProposals(
          JSON.stringify({
            learned: [
              {
                text: "Keep PR summaries under 100 words.",
                from: [1],
                evidence: ["Keep PR summaries under 100 words."],
                confidence: 0.9,
              },
            ],
          }),
          ["Keep PR summaries under 100 words."],
        )!;
        yield* persistDreamSettlement(sql, {
          occurrenceId: "occ:recent",
          botThreadId,
          status: "completed",
          exchangesReviewed: 4,
          workerThreadsReviewed: 1,
          proposals: recentProposals,
          summary: "Recent dream",
          nowIso: "2026-12-04T02:30:00.000Z",
        });
        const oldProposals = parseDreamProposals(
          JSON.stringify({
            learned: [
              {
                text: "Use dark mode.",
                from: [1],
                evidence: ["Use dark mode."],
                confidence: 0.9,
              },
            ],
          }),
          ["Use dark mode."],
        )!;
        yield* persistDreamSettlement(sql, {
          occurrenceId: "occ:old",
          botThreadId,
          status: "completed",
          exchangesReviewed: 4,
          workerThreadsReviewed: 0,
          proposals: oldProposals,
          summary: "Old dream",
          nowIso: "2026-11-20T02:30:00.000Z",
        });

        const context = yield* readDreamRsiContext(
          sql,
          botThreadId,
          DEFAULT_RSI_DREAM_POLICY,
          "2026-12-04T02:30:00.000Z",
        );
        assert.strictEqual(context.workerSummaries.length, 2);
        assert.isTrue(
          context.workerSummaries.some((line) => line.includes("Refactor recall pipeline")),
        );
        assert.isFalse(context.workerSummaries.some((line) => line.includes("Old migration")));
        assert.strictEqual(context.knowledgeGaps.length, 2);
        assert.isFalse(context.knowledgeGaps.some((line) => line.includes("fresh-fact")));
        assert.strictEqual(context.openWeaknesses.length, 1);
        assert.isTrue(
          context.recentFingerprints.has(
            dreamProposalFingerprint("learned", "Keep PR summaries under 100 words."),
          ),
        );
        assert.isFalse(
          context.recentFingerprints.has(dreamProposalFingerprint("learned", "Use dark mode.")),
        );
        assert.strictEqual(context.recentUsefulnessAvg, 1);
        assert.isNotNull(context.promptSection);
        assert.include(context.promptSection!, "[Cross-thread & RSI reflection context]");
        assert.isAtMost(context.promptSection!.length, 2_400);
        assert.notInclude(context.promptSection!, "sk-ant-api03-1234567890abcdefghijklmnop");
        assert.notInclude(context.promptSection!, "my-secret-token-value-99");

        // Policy toggles disable worker summaries and knowledge gaps cleanly.
        const restrictedPolicy: RsiDreamPolicy = {
          ...DEFAULT_RSI_DREAM_POLICY,
          includeWorkerSummaries: false,
          includeKnowledgeGaps: false,
        };
        const restricted = yield* readDreamRsiContext(
          sql,
          botThreadId,
          restrictedPolicy,
          "2026-12-04T02:30:00.000Z",
        );
        assert.deepStrictEqual(restricted.workerSummaries, []);
        assert.deepStrictEqual(restricted.knowledgeGaps, []);
        assert.strictEqual(restricted.openWeaknesses.length, 1);

        // Project-scoped knowledge gaps are filtered by current project membership
        const projAssigned = ProjectId.make("proj-dream-assigned");
        const projRemoved = ProjectId.make("proj-dream-removed");
        yield* sql`
          INSERT INTO nuko_rsi_knowledge (
            id, bot_thread_id, scope, project_id, topic, claim, evidence_json,
            source_type, confidence, freshness_days, verified_at, version,
            status, created_at, updated_at
          ) VALUES
            ('k-proj-kept', ${botThreadId}, 'project', ${projAssigned}, 'kept-proj', 'Assigned project stale fact', '[]', 'experience', 0.3, 30, '2026-12-04T00:00:00.000Z', 1, 'stale', '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z'),
            ('k-proj-removed', ${botThreadId}, 'project', ${projRemoved}, 'removed-proj', 'Removed project stale fact', '[]', 'experience', 0.3, 30, '2026-12-04T00:00:00.000Z', 1, 'stale', '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z')
        `;
        const scopedContext = yield* readDreamRsiContext(
          sql,
          botThreadId,
          DEFAULT_RSI_DREAM_POLICY,
          "2026-12-04T02:30:00.000Z",
          undefined,
          [projAssigned],
        );
        assert.isTrue(scopedContext.knowledgeGaps.some((line) => line.includes("kept-proj")));
        assert.isFalse(scopedContext.knowledgeGaps.some((line) => line.includes("removed-proj")));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "persists settlement reports, rejected reasons, weaknesses, and deduplicated guarded hypotheses idempotently",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const proposals = parseDreamProposals(
          JSON.stringify({
            learned: [
              {
                text: "Alex prefers short updates.",
                from: [1],
                evidence: ["I prefer short updates."],
                confidence: 0.9,
              },
              {
                text: "Unsupported claim with wrong number 999.",
                from: [1],
                evidence: ["I prefer short updates."],
                confidence: 0.9,
              },
            ],
            hypotheses: [
              {
                text: "Lower recall stale window to 18h for active sprints.",
                basis: "Stale memory lines showed up in two turns.",
                testPlan: "Replay 10 turns and compare recall precision.",
                from: [1],
              },
              {
                text: "Ask a clarifying question before delegating ambiguous refactors.",
                basis: "Two workers diverged from expected scope.",
                testPlan: "Track rework rate across next 5 delegations.",
              },
            ],
            weaknesses: [
              {
                title: "Frequent rework on underspecified worker briefs",
                domain: "behavior",
                evidence: "Two worker runs required follow-up corrections.",
                severity: 4,
              },
            ],
          }),
          ["I prefer short updates."],
        )!;

        const first = yield* persistDreamSettlement(sql, {
          occurrenceId: "occ:dream-1",
          botThreadId,
          status: "completed",
          exchangesReviewed: 8,
          workerThreadsReviewed: 2,
          proposals,
          summary: "Verified summary",
          tokenCost: 4_200,
          usdCost: 0.032,
          nowIso: "2026-12-05T02:30:00.000Z",
        });

        assert.strictEqual(first.report.learnedCount, 1);
        assert.strictEqual(first.report.hypothesesCount, 2);
        assert.strictEqual(first.report.weaknessesCount, 1);
        assert.strictEqual(first.report.rejectedCount, 1);
        assert.strictEqual(first.report.rejectedReasons.length, 1);
        assert.strictEqual(first.report.usefulnessScore, 0.8);
        assert.strictEqual(first.weaknessesUpserted, 1);
        assert.strictEqual(first.hypothesesCreated, 2);

        // Retry of the same occurrence must not duplicate improvements or double-count weakness frequency.
        const retry = yield* persistDreamSettlement(sql, {
          occurrenceId: "occ:dream-1",
          botThreadId,
          status: "completed",
          exchangesReviewed: 8,
          workerThreadsReviewed: 2,
          proposals,
          summary: "Verified summary",
          tokenCost: 4_200,
          usdCost: 0.032,
          nowIso: "2026-12-05T02:31:00.000Z",
        });
        assert.strictEqual(retry.weaknessesUpserted, 0);
        assert.strictEqual(retry.hypothesesCreated, 0);

        const reports = yield* listDreamReports(sql, botThreadId);
        assert.strictEqual(reports.length, 1);
        assert.strictEqual(reports[0]!.rejectedCount, 1);

        const weaknesses = yield* listWeaknesses(sql, botThreadId);
        assert.strictEqual(weaknesses.length, 1);
        assert.strictEqual(weaknesses[0]!.source, "dream");
        assert.strictEqual(weaknesses[0]!.frequency, 1);
        assert.strictEqual(weaknesses[0]!.severity, 4);

        const improvements = yield* listImprovements(sql, botThreadId);
        assert.strictEqual(improvements.length, 2);
        for (const item of improvements) {
          assert.strictEqual(item.stage, "hypothesized");
          assert.strictEqual(item.riskTier, "guarded");
          assert.isTrue(item.requiresOwnerApproval);
        }
        const byTitle = new Map(improvements.map((item) => [item.title, item]));
        assert.strictEqual(
          byTitle.get("Lower recall stale window to 18h for active sprints.")?.domain,
          "memory",
        );
        assert.strictEqual(
          byTitle.get("Ask a clarifying question before delegating ambiguous refactors.")?.domain,
          "behavior",
        );

        // Skipped report persists usefulnessScore = null.
        const skipped = yield* persistDreamSettlement(sql, {
          occurrenceId: "occ:dream-skip",
          botThreadId,
          status: "skipped",
          skipReason: "Fewer than 3 messages from Alex since the last dream.",
          exchangesReviewed: 2,
          workerThreadsReviewed: 0,
          proposals: null,
          summary: "",
          nowIso: "2026-12-06T02:30:00.000Z",
        });
        assert.isNull(skipped.report.usefulnessScore);
        assert.strictEqual(skipped.report.status, "skipped");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it("evaluates dream effectiveness and emits concrete self-tuning policy recommendations", () => {
    const empty = evaluateDreamEffectiveness([]);
    assert.strictEqual(empty.runs, 0);
    assert.isNull(empty.recommendation);

    // High rejection rate (>50%) across >=3 completed runs recommends raising minConfidence & tightening maxLearned.
    const noisyReports: ReadonlyArray<RsiDreamReport> = [
      makeReport({
        occurrenceId: "r1",
        learnedCount: 1,
        rejectedCount: 3,
        appliedCount: 1,
        usefulnessScore: 0.25,
        usdCost: 0.05,
      }),
      makeReport({
        occurrenceId: "r2",
        learnedCount: 1,
        rejectedCount: 2,
        appliedCount: 1,
        usefulnessScore: 0.333,
        usdCost: 0.04,
      }),
      makeReport({
        occurrenceId: "r3",
        learnedCount: 0,
        rejectedCount: 2,
        appliedCount: 0,
        usefulnessScore: 0,
        usdCost: 0.03,
      }),
    ];
    const noisyEval = evaluateDreamEffectiveness(noisyReports);
    assert.strictEqual(noisyEval.runs, 3);
    assert.strictEqual(noisyEval.completionRate, 1);
    assert.strictEqual(noisyEval.totalUsdCost, 0.12);
    assert.isNotNull(noisyEval.recommendation);
    assert.isAbove(
      noisyEval.recommendation!.policyPatch.minConfidence ?? 0,
      DEFAULT_RSI_DREAM_POLICY.minConfidence,
    );
    assert.isBelow(
      noisyEval.recommendation!.policyPatch.maxLearned ?? 99,
      DEFAULT_RSI_DREAM_POLICY.maxLearned,
    );
    assert.isUndefined(noisyEval.recommendation!.policyPatch.minOwnerMessages);

    // Zero applied items across >=3 completed runs recommends increasing minOwnerMessages & repeatCooldownHours.
    const unappliedReports: ReadonlyArray<RsiDreamReport> = [
      makeReport({ occurrenceId: "u1", learnedCount: 2, rejectedCount: 0, appliedCount: 0 }),
      makeReport({ occurrenceId: "u2", learnedCount: 1, rejectedCount: 0, appliedCount: 0 }),
      makeReport({ occurrenceId: "u3", learnedCount: 1, rejectedCount: 0, appliedCount: 0 }),
    ];
    const unappliedEval = evaluateDreamEffectiveness(unappliedReports);
    assert.strictEqual(unappliedEval.avgAppliedRate, 0);
    assert.isNotNull(unappliedEval.recommendation);
    assert.isAbove(
      unappliedEval.recommendation!.policyPatch.minOwnerMessages ?? 0,
      DEFAULT_RSI_DREAM_POLICY.minOwnerMessages,
    );
    assert.isAbove(
      unappliedEval.recommendation!.policyPatch.repeatCooldownHours ?? 0,
      DEFAULT_RSI_DREAM_POLICY.repeatCooldownHours,
    );

    // Healthy runs emit no recommendation.
    const healthyReports: ReadonlyArray<RsiDreamReport> = [
      makeReport({ occurrenceId: "h1", learnedCount: 2, rejectedCount: 0, appliedCount: 2 }),
      makeReport({ occurrenceId: "h2", learnedCount: 2, rejectedCount: 1, appliedCount: 1 }),
      makeReport({ occurrenceId: "h3", learnedCount: 1, rejectedCount: 0, appliedCount: 1 }),
    ];
    assert.isNull(evaluateDreamEffectiveness(healthyReports).recommendation);
  });

  it.effect(
    "integrates active dream policy, RSI context injection, legacy dream table upgrade, and anti-loop settlement in dream.ts",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-05T02:30:00.000Z"));
        const sql = yield* SqlClient.SqlClient;

        // Simulate a legacy nuko_dream_runs table lacking exchanges_reviewed / worker_threads_reviewed.
        yield* sql`
          CREATE TABLE nuko_dream_runs (
            occurrence_id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            bot_thread_id TEXT NOT NULL,
            built_in_text TEXT,
            owner_messages_json TEXT NOT NULL,
            note_slugs_json TEXT NOT NULL,
            model_selection_json TEXT,
            skip_reason TEXT,
            created_at TEXT NOT NULL
          )
        `;
        yield* ensureDreamTable(sql);
        yield* ensureRsiTables(sql);

        // Activate a stricter dream policy: requires 4 owner messages and minConfidence 0.85.
        const customPolicy: RsiDreamPolicy = {
          ...DEFAULT_RSI_DREAM_POLICY,
          minOwnerMessages: 4,
          minConfidence: 0.85,
        };
        yield* savePolicyCheckpoint(sql, {
          id: "pol:dream-1",
          botThreadId,
          policyKind: "dream",
          policyJson: JSON.stringify(customPolicy),
          improvementId: null,
          reason: "Tighten dream threshold",
          nowIso: "2026-12-04T00:00:00.000Z",
        });

        for (const [idx, text] of [
          "Prefer concise bullet lists.",
          "Keep deploys before 16:00.",
          "Run typecheck before pushing.",
        ].entries()) {
          yield* insertOwnerMessage(sql, {
            id: `msg:${idx}`,
            text,
            createdAt: `2026-12-04T1${idx}:00:00.000Z`,
          });
        }
        yield* insertWorkerThreadWithRun(sql, {
          threadId: "thread:worker-1",
          title: "Verify CI green",
          runId: "run:worker-1",
          status: "completed",
          completedAt: "2026-12-04T19:00:00.000Z",
        });

        // With only 3 messages and policy minOwnerMessages = 4, launch skips and logs skipped RSI report.
        const skippedLaunch = yield* dreamLaunchParts({
          sql,
          projections: mockProjections,
          botThreadId,
          modelSelection: claudeModel,
          taskId,
          occurrenceId: "occ:skip-policy",
          startedAt: "2026-12-05T02:30:00.000Z",
          isolationOf: () => "claude",
          managedHooks: () => Effect.succeed(false),
        });
        assert.isTrue("skipReason" in skippedLaunch);
        if ("skipReason" in skippedLaunch) {
          assert.include(skippedLaunch.skipReason, "Fewer than 4 messages");
        }
        const afterSkipReports = yield* listDreamReports(sql, botThreadId);
        assert.strictEqual(afterSkipReports.length, 1);
        assert.strictEqual(afterSkipReports[0]!.status, "skipped");
        // The message gate runs before the RSI context loads, so a skipped dream reviews no worker.
        assert.strictEqual(afterSkipReports[0]!.workerThreadsReviewed, 0);

        // Add a 4th owner message -> dream launches with RSI context & persists reviewed counts.
        yield* insertOwnerMessage(sql, {
          id: "msg:3",
          text: "Always review diff size.",
          createdAt: "2026-12-04T15:00:00.000Z",
        });
        const launched = yield* dreamLaunchParts({
          sql,
          projections: mockProjections,
          botThreadId,
          modelSelection: claudeModel,
          taskId,
          occurrenceId: "occ:run-1",
          startedAt: "2026-12-05T02:30:00.000Z",
          isolationOf: () => "claude",
          managedHooks: () => Effect.succeed(false),
        });
        assert.isFalse("skipReason" in launched);
        if (!("skipReason" in launched)) {
          assert.include(launched.builtIn, "[Cross-thread & RSI reflection context]");
          assert.include(launched.builtIn, "Verify CI green");
          assert.include(launched.builtIn, '"hypotheses"');
          assert.include(launched.builtIn, '"weaknesses"');
        }
        const persistedRun = yield* findDreamRun(sql, "occ:run-1");
        assert.isNotNull(persistedRun);
        assert.strictEqual(persistedRun!.exchangesReviewed, 4);
        assert.strictEqual(persistedRun!.workerThreadsReviewed, 1);

        // Settlement respects active policy minConfidence (0.85), persists weakness + hypothesis + fingerprints.
        const reply1 = JSON.stringify({
          learned: [
            {
              text: "Alex prefers concise bullet lists.",
              from: [1],
              evidence: ["Prefer concise bullet lists."],
              confidence: 0.9,
            },
            {
              text: "Low confidence item filtered by active policy.",
              from: [2],
              evidence: ["Keep deploys before 16:00."],
              confidence: 0.78,
            },
          ],
          hypotheses: [
            {
              text: "Summarize worker diffs before waking the owner.",
              basis: "Worker summaries reduce back-and-forth.",
              testPlan: "Track follow-up turns across 5 worker completions.",
              from: [4],
            },
          ],
          weaknesses: [
            {
              title: "Verbose status messages before completion",
              domain: "behavior",
              evidence: "Repeated long updates before final summary.",
              severity: 3,
            },
          ],
        });
        const settled1 = yield* verifyDreamReplyAtSettlement(reply1, persistedRun, undefined, sql);
        assert.strictEqual(settled1.kind, "attention");
        assert.include(settled1.text, "Alex prefers concise bullet lists.");
        assert.notInclude(settled1.text, "Low confidence item");
        assert.include(settled1.text, "Hypotheses to test:");
        assert.include(settled1.text, "Weaknesses spotted:");

        // Next dream within repeatCooldownHours suppresses the identical learned proposal via anti-loop cooldown.
        const persistedRun2: PersistedDreamRun = {
          ...persistedRun!,
          occurrenceId: "occ:run-2",
          createdAt: "2026-12-06T02:30:00.000Z",
        };
        const settled2 = yield* verifyDreamReplyAtSettlement(
          JSON.stringify({
            learned: [
              {
                text: "Alex prefers concise bullet lists.",
                from: [1],
                evidence: ["Prefer concise bullet lists."],
                confidence: 0.92,
              },
            ],
          }),
          persistedRun2,
          undefined,
          sql,
        );
        assert.strictEqual(settled2.kind, "nothing");
        const reports = yield* listDreamReports(sql, botThreadId);
        const firstReport = reports.find((r) => r.occurrenceId === "occ:run-1");
        assert.isDefined(firstReport);
        assert.strictEqual(firstReport!.appliedCount, 0);
        const secondReport = reports.find((r) => r.occurrenceId === "occ:run-2");
        assert.isDefined(secondReport);
        assert.strictEqual(secondReport!.learnedCount, 0);
        assert.strictEqual(secondReport!.rejectedCount, 1);
        assert.include(secondReport!.rejectedReasons[0]!, "anti-loop cooldown");

        // Lowering maxTokenBudgetPerDream bounds dreamLaunchParts prompt length strictly within budget.
        yield* savePolicyCheckpoint(sql, {
          id: "pol:dream-tight-budget",
          botThreadId,
          policyKind: "dream",
          policyJson: JSON.stringify({
            ...DEFAULT_RSI_DREAM_POLICY,
            minOwnerMessages: 1,
            maxTokenBudgetPerDream: 2_000,
          } satisfies RsiDreamPolicy),
          improvementId: null,
          reason: "Tight 2k dream budget",
          nowIso: "2026-12-06T00:00:00.000Z",
        });
        for (let i = 0; i < 8; i += 1) {
          yield* insertOwnerMessage(sql, {
            id: `msg:big-${i}`,
            text: `Verbose engineering update #${i}: ${"detail ".repeat(140)}`,
            createdAt: `2026-12-06T01:0${i}:00.000Z`,
          });
        }
        const tightLaunch = yield* dreamLaunchParts({
          sql,
          projections: mockProjections,
          botThreadId,
          modelSelection: claudeModel,
          taskId,
          occurrenceId: "occ:tight-budget",
          startedAt: "2026-12-06T02:30:00.000Z",
          isolationOf: () => "claude",
          managedHooks: () => Effect.succeed(false),
        });
        assert.isFalse("skipReason" in tightLaunch);
        if (!("skipReason" in tightLaunch)) {
          assert.isAtMost(tightLaunch.builtIn.length, 5_250);
          assert.include(tightLaunch.builtIn, "2000-token budget");
        }

        // Empty (nothing-to-report) and failed dream settlements also persist RSI dream reports.
        const tightPersisted = yield* findDreamRun(sql, "occ:tight-budget");
        yield* recordDreamSettlementOutcome(tightPersisted, "completed", "", sql);
        yield* recordDreamSettlementOutcome(
          { ...tightPersisted!, occurrenceId: "occ:failed-dream" },
          "failed",
          "The nightly dream run failed.",
          sql,
        );
        const allReports = yield* listDreamReports(sql, botThreadId);
        assert.strictEqual(
          allReports.find((r) => r.occurrenceId === "occ:tight-budget")?.status,
          "completed",
        );
        assert.strictEqual(
          allReports.find((r) => r.occurrenceId === "occ:failed-dream")?.status,
          "failed",
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("keeps verifyDreamReplyAtSettlement backwards compatible without SqlClient", () =>
    Effect.gen(function* () {
      const persisted: PersistedDreamRun = {
        occurrenceId: "occ:no-sql",
        taskId,
        botThreadId,
        builtInText: null,
        ownerMessages: ["Always use short summaries."],
        noteSlugs: [],
        modelSelection: claudeModel,
        skipReason: null,
        createdAt: "2026-12-05T02:30:00.000Z",
      };
      const outcome = yield* verifyDreamReplyAtSettlement(
        JSON.stringify({
          learned: [
            {
              text: "Alex prefers short summaries.",
              from: [1],
              evidence: ["Always use short summaries."],
              confidence: 0.9,
            },
          ],
        }),
        persisted,
      );
      assert.strictEqual(outcome.kind, "attention");
      assert.include(outcome.text, "Alex prefers short summaries.");
    }),
  );

  it.effect(
    "launches a nightly dream on OpenCode without reading Claude hooks, refuses other providers, and rechecks on replay",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-05T02:30:00.000Z"));
        const sql = yield* SqlClient.SqlClient;
        yield* ensureDreamTable(sql);
        yield* ensureRsiTables(sql);
        for (const [idx, text] of [
          "Prefer concise bullet lists.",
          "Keep deploys before 16:00.",
          "Run typecheck before pushing.",
        ].entries()) {
          yield* insertOwnerMessage(sql, {
            id: `msg:oc-${idx}`,
            text,
            createdAt: `2026-12-04T1${idx}:00:00.000Z`,
          });
        }
        const base = {
          sql,
          projections: mockProjections,
          botThreadId,
          taskId,
          startedAt: "2026-12-05T02:30:00.000Z",
          // Managed hooks are Claude's; an OpenCode launch must not read them.
          managedHooks: () => Effect.die("managed hooks read for an OpenCode dream"),
        } as const;
        const isolationOf = (selection: ModelSelection) =>
          selection.instanceId === openCodeModel.instanceId ? ("opencode" as const) : null;

        const refused = yield* dreamLaunchParts({
          ...base,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          occurrenceId: "occ:codex",
          isolationOf,
        });
        assert.deepStrictEqual(refused, {
          skipReason: DREAM_NEEDS_ISOLATING_PROVIDER_REASON,
          avoidedEligibleRun: false,
        });

        const launched = yield* dreamLaunchParts({
          ...base,
          modelSelection: openCodeModel,
          occurrenceId: "occ:opencode",
          isolationOf,
        });
        assert.isFalse("skipReason" in launched);
        if (!("skipReason" in launched)) {
          assert.deepStrictEqual(launched.modelSelection, openCodeModel);
        }

        // A replay checks the persisted model's provider again: it still runs while OpenCode can
        // isolate it and is refused once it cannot.
        const replayed = yield* dreamLaunchParts({
          ...base,
          modelSelection: claudeModel,
          occurrenceId: "occ:opencode",
          isolationOf,
        });
        assert.isFalse("skipReason" in replayed);
        if (!("skipReason" in replayed) && !("skipReason" in launched)) {
          assert.strictEqual(replayed.builtIn, launched.builtIn);
          assert.deepStrictEqual(replayed.modelSelection, openCodeModel);
        }
        const replayRefused = yield* dreamLaunchParts({
          ...base,
          modelSelection: openCodeModel,
          occurrenceId: "occ:opencode",
          isolationOf: () => null,
        });
        assert.deepStrictEqual(replayRefused, {
          skipReason: DREAM_NEEDS_ISOLATING_PROVIDER_REASON,
          avoidedEligibleRun: false,
        });
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
