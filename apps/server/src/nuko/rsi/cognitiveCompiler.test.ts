import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { NukoRsiError } from "@t3tools/contracts/nuko/rsi";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { catchUpRoutinePrompt } from "../catchUpRoutinePrompt.ts";
import { makeRoutineWorld } from "../routines/RoutineTestkit.ts";
import { ensureRoutineTables, findOccurrence, settleOccurrence } from "../routines/routineStore.ts";
import {
  makeReadOnlySqlPreCheckExecutor,
  RoutinePreCheckExecutor,
  routineLaunches,
  routineScheduledTasks,
} from "../routines/routineTasks.ts";
import {
  containsPii,
  evaluateShadowPromotion,
  harvestRoutineExecutionTraces,
  induceCandidateRecipesFromTraces,
  MIN_SHADOW_PROMOTION_RUNS,
  recordShadowComparison,
  runShadowVerificationStep,
  stageInducedRecipeCandidate,
  type RoutineExecutionTrace,
} from "./cognitiveCompiler.ts";
import { recordKnowledge } from "./knowledge.ts";
import {
  adoptRecipe,
  computeRecipeStateDigest,
  evaluatePreCheckPredicate,
  evaluateRecipePreCheckSnapshot,
  evaluateRoutinePreCheckRecipe,
  materializeRecipeSteps,
  proposeRecipe,
  runRecipe,
  testRecipe,
  validateRecipeSpec,
  type RecipePreCheckPredicate,
  type RecipeStepExecutor,
} from "./recipes.ts";
import {
  ensureRsiTables,
  getRoutinePreCheckBinding,
  invalidatePreCheckBindingsForDefinitionChange,
  readRoutineDefinitionHash,
  readRoutineTrailingAverageCost,
  readTelemetrySummary,
  recordTelemetryRow,
  settleRoutinePreCheckSnapshot,
  upsertRoutinePreCheckBinding,
} from "./store.ts";
import {
  adoptAndBindRoutinePreCheckForBot,
  bindRoutinePreCheckForBot,
  registerRoutinePreCheckShadowWatchForBot,
  unbindRoutinePreCheckForBot,
  verifyRoutinePreCheckShadowForBot,
} from "./tools.ts";

const BOT_A = ThreadId.make("bot-compiler-a");
const TASK_CI = ScheduledTaskId.make("scheduled-task:ci-status");
const TASK_DEPLOY = ScheduledTaskId.make("scheduled-task:deploy-watch");

describe("EXP-006 Native Cognitive Compiler v1", () => {
  it("validates RecipeSpec v2 paramsSchema, materializes templates safely, and evaluates all 5 symbolic preCheck predicates", () => {
    // Rejects arbitrary shell, undeclared param templates, and unsafe file_read paths after materialization.
    expect(
      validateRecipeSpec({
        version: 2,
        steps: [{ id: "s1", kind: "knowledge_search", params: { query: "{{param.missing}}" } }],
      }).ok,
    ).toBe(false);

    expect(
      validateRecipeSpec({
        version: 2,
        steps: [{ id: "s1", kind: "shell", params: { cmd: "echo hi" } }],
      }).ok,
    ).toBe(false);

    const v2 = validateRecipeSpec({
      version: 2,
      paramsSchema: {
        topic: { type: "string", required: true, maxLength: 64 },
        logPath: { type: "string", default: "/var/log/app.log" },
        limit: { type: "number", default: 5 },
      },
      steps: [
        {
          id: "kb",
          kind: "knowledge_search",
          params: { query: "{{param.topic}}", limit: "{{param.limit}}" },
        },
        {
          id: "log",
          kind: "file_read",
          params: { path: "{{param.logPath}}" },
        },
      ],
      expectedStepIds: ["kb", "log"],
      preCheck: {
        skipWhen: {
          kind: "all_match",
          predicates: [
            { kind: "digest_unchanged", stepIds: ["kb", "log"] },
            {
              kind: "any_match",
              predicates: [
                { kind: "empty", stepId: "kb", path: "alerts" },
                { kind: "threshold", stepId: "kb", path: "errorCount", op: "lte", value: 0 },
              ],
            },
          ],
        },
        skipReason: "CI status digest unchanged with zero errors.",
      },
    });
    expect(v2.ok).toBe(true);
    if (!v2.ok) return;

    // Missing required param fails cleanly.
    const missingParam = materializeRecipeSteps(v2.spec, {});
    expect(missingParam.ok).toBe(false);

    // Relative path, .. traversal, and refused credential paths injected at runtime are blocked before execution.
    for (const unsafePath of [
      "../etc/passwd",
      "/var/log/../../etc/shadow",
      "../../etc/passwd",
      "~/.ssh/id_rsa",
      "/srv/app/.env",
      "~/.aws/credentials",
    ]) {
      const badPath = materializeRecipeSteps(v2.spec, {
        topic: "ci",
        logPath: unsafePath,
      });
      expect(badPath.ok).toBe(false);
    }

    // Even when paramsSchema is omitted, materializeRecipeSteps MUST validate file_read paths.
    expect(
      materializeRecipeSteps({
        version: 2,
        steps: [{ id: "bad", kind: "file_read", params: { path: "~/.ssh/id_rsa" } }],
      }).ok,
    ).toBe(false);
    expect(
      materializeRecipeSteps({
        version: 2,
        steps: [{ id: "trav", kind: "file_read", params: { path: "/var/log/../../etc/shadow" } }],
      }).ok,
    ).toBe(false);

    // Version 1 specs NEVER interpolate {{param.*}} templates.
    const v1Mat = materializeRecipeSteps(
      {
        version: 1,
        steps: [{ id: "kb", kind: "knowledge_search", params: { query: "{{param.topic}}" } }],
      },
      { topic: "injected" },
    );
    expect(v1Mat.ok).toBe(true);
    if (v1Mat.ok) {
      expect(v1Mat.steps[0]?.params).toEqual({ query: "{{param.topic}}" });
    }

    // Valid params materialize cleanly with exact typed values.
    const okMat = materializeRecipeSteps(v2.spec, { topic: "deploy-health" });
    expect(okMat.ok).toBe(true);
    if (!okMat.ok) return;
    expect(okMat.steps[0]?.params).toEqual({ query: "deploy-health", limit: 5 });
    expect(okMat.steps[1]?.params).toEqual({ path: "/var/log/app.log" });

    // Deterministic SHA-256 digest ignores object key order, detects 1-byte mutations, and coalesces undefined to "null".
    const h1 = computeRecipeStateDigest({ b: 2, a: [1, { y: "ok", x: 1 }] });
    const h2 = computeRecipeStateDigest({ a: [1, { x: 1, y: "ok" }], b: 2 });
    const h3 = computeRecipeStateDigest({ a: [1, { x: 1, y: "oK" }], b: 2 });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(computeRecipeStateDigest(undefined)).toBe(computeRecipeStateDigest(null));

    // Symbolic predicates: digest_unchanged, empty, threshold (value & length), all_match, any_match.
    const stepHashes = { kb: h1, log: h2 };
    const fullResults = {
      kb: { alerts: [], errorCount: 0, items: ["a", "b"] },
      log: { text: "" },
    };

    const pAll = v2.spec.preCheck!.skipWhen;
    // Without prior baseline hashes, digest_unchanged evaluates false (fail-closed on first run).
    const firstEval = evaluatePreCheckPredicate(pAll, {
      fullResults,
      previousStepHashes: null,
      currentStepHashes: stepHashes,
    });
    expect(firstEval).toMatchObject({ ok: true, matched: false });

    // With matching baseline hashes and zero errors, all_match evaluates true.
    const steadyEval = evaluatePreCheckPredicate(pAll, {
      fullResults,
      previousStepHashes: stepHashes,
      currentStepHashes: stepHashes,
    });
    expect(steadyEval).toMatchObject({ ok: true, matched: true });

    // Threshold with length metric works on arrays and strings.
    const lenPred: RecipePreCheckPredicate = {
      kind: "threshold",
      stepId: "kb",
      path: "items",
      op: "lt",
      value: 3,
      metric: "length",
    };
    expect(
      evaluatePreCheckPredicate(lenPred, {
        fullResults,
        previousStepHashes: stepHashes,
        currentStepHashes: stepHashes,
      }),
    ).toMatchObject({ ok: true, matched: true });

    // Unfamiliar shape (string where numeric threshold expected, or missing path) returns ok: false (fail-closed!).
    const unfamiliar = evaluatePreCheckPredicate(
      { kind: "threshold", stepId: "kb", path: "errorCount", op: "lte", value: 0 },
      {
        fullResults: { kb: { errorCount: "unfamiliar-string" } },
        previousStepHashes: stepHashes,
        currentStepHashes: stepHashes,
      },
    );
    expect(unfamiliar.ok).toBe(false);

    // empty MUST fail closed (ok: false) on null or undefined — never skipping on null!
    expect(
      evaluatePreCheckPredicate(
        { kind: "empty", stepId: "kb", path: "nullableField" },
        {
          fullResults: { kb: { nullableField: null } },
          previousStepHashes: stepHashes,
          currentStepHashes: stepHashes,
        },
      ).ok,
    ).toBe(false);
    expect(
      evaluatePreCheckPredicate(
        { kind: "empty", stepId: "kb" },
        {
          fullResults: { kb: null },
          previousStepHashes: stepHashes,
          currentStepHashes: stepHashes,
        },
      ).ok,
    ).toBe(false);
    expect(
      evaluatePreCheckPredicate(
        { kind: "empty", stepId: "kb" },
        {
          fullResults: { kb: undefined },
          previousStepHashes: stepHashes,
          currentStepHashes: stepHashes,
        },
      ).ok,
    ).toBe(false);

    // threshold with metric="value" (or default) MUST require a finite number, failing closed on arrays/non-numbers!
    expect(
      evaluatePreCheckPredicate(
        { kind: "threshold", stepId: "kb", path: "items", op: "lte", value: 5, metric: "value" },
        {
          fullResults,
          previousStepHashes: stepHashes,
          currentStepHashes: stepHashes,
        },
      ).ok,
    ).toBe(false);
    expect(
      evaluatePreCheckPredicate(
        { kind: "threshold", stepId: "kb", path: "items", op: "lte", value: 5 },
        {
          fullResults,
          previousStepHashes: stepHashes,
          currentStepHashes: stepHashes,
        },
      ).ok,
    ).toBe(false);

    // Dot-path resolution resolves flat projected keys (e.g. "health.failures") and nested objects consistently.
    expect(
      evaluatePreCheckPredicate(
        { kind: "threshold", stepId: "kb", path: "health.failures", op: "eq", value: 0 },
        {
          fullResults: { kb: { "health.failures": 0 } },
          previousStepHashes: stepHashes,
          currentStepHashes: stepHashes,
        },
      ),
    ).toMatchObject({ ok: true, matched: true });
    expect(
      evaluatePreCheckPredicate(
        { kind: "threshold", stepId: "kb", path: "health.failures", op: "eq", value: 0 },
        {
          fullResults: { kb: { health: { failures: 0 } } },
          previousStepHashes: stepHashes,
          currentStepHashes: stepHashes,
        },
      ),
    ).toMatchObject({ ok: true, matched: true });

    const missingField = evaluatePreCheckPredicate(
      { kind: "empty", stepId: "kb", path: "nonexistent" },
      {
        fullResults,
        previousStepHashes: stepHashes,
        currentStepHashes: stepHashes,
      },
    );
    expect(missingField.ok).toBe(false);
  });

  it("induces parameterized RecipeSpec v2 from repeated read-only traces and rejects mutating or low-frequency traces", () => {
    const cleanTraces: Array<RoutineExecutionTrace> = [0, 1, 2, 3, 4, 5].map((i) => ({
      botThreadId: BOT_A,
      taskId: TASK_CI,
      routineTitle: "CI Status Watch",
      occurrenceId: `occ-ci-${i}`,
      outcome: i === 2 ? "actionable" : "nothing_to_report",
      createdAt: `2026-12-10T0${i}:00:00.000Z`,
      toolCalls: [
        {
          toolName: "t3_bot_knowledge",
          params: { action: "search", query: i % 2 === 0 ? "ci-main" : "ci-release", limit: 5 },
          ok: true,
        },
        {
          toolName: "project_snapshot",
          params: {},
          ok: true,
        },
      ],
    }));

    // Trace with mutating tool (send_to_user / shell) must NEVER produce a candidate recipe.
    const mutatingTraces: Array<RoutineExecutionTrace> = [0, 1, 2, 3, 4, 5].map((i) => ({
      botThreadId: BOT_A,
      taskId: TASK_DEPLOY,
      routineTitle: "Deploy Notifier",
      occurrenceId: `occ-dep-${i}`,
      outcome: "nothing_to_report",
      createdAt: `2026-12-10T1${i}:00:00.000Z`,
      toolCalls: [
        { toolName: "project_snapshot", params: {}, ok: true },
        { toolName: "send_to_user", params: { text: "ping" }, ok: true },
      ],
    }));

    const induced = induceCandidateRecipesFromTraces([...cleanTraces, ...mutatingTraces]);
    expect(induced).toHaveLength(1);
    const candidate = induced[0]!;
    expect(candidate.taskId).toBe(TASK_CI);
    expect(candidate.sampleCount).toBe(6);
    expect(candidate.nothingToReportCount).toBe(5);
    expect(candidate.parameterNames).toEqual(["query"]);
    expect(candidate.spec.version).toBe(2);
    expect(candidate.spec.paramsSchema?.["query"]).toEqual({ type: "string", required: true });
    expect(candidate.spec.steps[0]?.params).toEqual({
      limit: 5,
      query: "{{param.query}}",
    });
    expect(candidate.spec.preCheck?.skipWhen.kind).toBe("digest_unchanged");

    // nothingToReportRate MUST be computed against totalSettled (group.length), not just matched read-only traces!
    const mixedTask = ScheduledTaskId.make("scheduled-task:mixed-shell");
    const mixedTraces: Array<RoutineExecutionTrace> = [
      ...Array.from({ length: 5 }, (_, i) => ({
        botThreadId: BOT_A,
        taskId: mixedTask,
        routineTitle: "Mostly Actionable Shell Job",
        occurrenceId: `occ-ro-${i}`,
        outcome: "nothing_to_report" as const,
        createdAt: `2026-12-10T0${i}:00:00.000Z`,
        toolCalls: [{ toolName: "project_snapshot", params: {}, ok: true }],
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        botThreadId: BOT_A,
        taskId: mixedTask,
        routineTitle: "Mostly Actionable Shell Job",
        occurrenceId: `occ-sh-${i}`,
        outcome: "actionable" as const,
        createdAt: `2026-12-10T1${i}:00:00.000Z`,
        toolCalls: [{ toolName: "command_execution", params: { cmd: "git push" }, ok: true }],
      })),
    ];
    // 5 / 15 = 0.3333 < 0.6 -> must NOT be induced!
    expect(induceCandidateRecipesFromTraces(mixedTraces)).toHaveLength(0);

    // Traces containing secrets in parameters must NEVER enter induced specs.
    const secretTask = ScheduledTaskId.make("scheduled-task:secret-leak");
    const secretTraces: Array<RoutineExecutionTrace> = Array.from({ length: 6 }, (_, i) => ({
      botThreadId: BOT_A,
      taskId: secretTask,
      routineTitle: "Secret Query",
      occurrenceId: `occ-sec-${i}`,
      outcome: "nothing_to_report",
      createdAt: `2026-12-10T0${i}:00:00.000Z`,
      toolCalls: [
        {
          toolName: "knowledge_search",
          params: { query: "sk_live_superSecretToken12345678" },
          ok: true,
        },
      ],
    }));
    expect(induceCandidateRecipesFromTraces(secretTraces)).toHaveLength(0);
  });

  it.effect(
    "enforces mandatory K>=5 consecutive exact shadow matches, never auto-adopts, and immediately rejects on any single false suppression",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);

        const induced = induceCandidateRecipesFromTraces(
          Array.from({ length: 6 }, (_, i) => ({
            botThreadId: BOT_A,
            taskId: TASK_CI,
            routineTitle: "CI Status Watch",
            occurrenceId: `occ-${i}`,
            outcome: i === 0 ? "actionable" : "nothing_to_report",
            createdAt: `2026-12-10T0${i}:00:00.000Z`,
            toolCalls: [{ toolName: "project_snapshot", params: {}, ok: true }],
          })),
        );
        expect(induced).toHaveLength(1);

        // Staging creates a draft, NEVER auto-adopts.
        const staged = yield* stageInducedRecipeCandidate(sql, induced[0]!);
        expect(staged.status).toBe("draft");

        const tested = yield* testRecipe(sql, {
          botThreadId: BOT_A,
          recipeId: staged.id,
          executor: { executeStep: () => Effect.succeed({ openWeaknesses: [] }) },
        });
        expect(tested.passed).toBe(true);
        expect(tested.status).toBe("tested");

        // Attempting to weaken K below 5 (or passing NaN) still requires MIN_SHADOW_PROMOTION_RUNS (5).
        for (let i = 0; i < 4; i += 1) {
          const res = yield* recordShadowComparison(sql, {
            botThreadId: BOT_A,
            recipeId: staged.id,
            taskId: TASK_CI,
            occurrenceId: `shd-${i}`,
            predictedDecision: i === 1 ? "run_llm" : "skip",
            actualOutcome: i === 1 ? "actionable" : "nothing_to_report",
            minConsecutiveMatches: i === 0 ? Number.NaN : 2,
          });
          expect(res.evaluation.requiredConsecutiveMatches).toBe(MIN_SHADOW_PROMOTION_RUNS);
          expect(res.evaluation.state).toBe("pending");
          expect(res.evaluation.canPromote).toBe(false);
        }

        // Duplicate occurrenceId MUST NOT inflate K (enforced by UNIQUE constraint + idempotency).
        const dupRes = yield* recordShadowComparison(sql, {
          botThreadId: BOT_A,
          recipeId: staged.id,
          taskId: TASK_CI,
          occurrenceId: "shd-0",
          predictedDecision: "skip",
          actualOutcome: "nothing_to_report",
        });
        expect(dupRes.evaluation.totalShadowRuns).toBe(4);
        expect(dupRes.evaluation.state).toBe("pending");

        // Adopting BEFORE shadow verification is ready MUST be rejected inside adoptRecipe!
        const earlyAdoptExit = yield* Effect.exit(
          adoptRecipe(sql, { botThreadId: BOT_A, recipeId: staged.id, taskId: TASK_CI }),
        );
        expect(earlyAdoptExit._tag).toBe("Failure");

        // Conservative non-skip (run_llm when nothing_to_report) resets streak without rejecting.
        const conservative = yield* recordShadowComparison(sql, {
          botThreadId: BOT_A,
          recipeId: staged.id,
          taskId: TASK_CI,
          occurrenceId: "shd-conservative",
          predictedDecision: "run_llm",
          actualOutcome: "nothing_to_report",
        });
        expect(conservative.evaluation.state).toBe("pending");
        expect(conservative.evaluation.consecutiveExactMatches).toBe(0);
        expect(conservative.evaluation.falseSuppressions).toBe(0);

        // 5 consecutive run_llm matches with skipCount === 0 MUST stay pending (requires skipCount >= 1)!
        const noSkipCandidate = yield* proposeRecipe(sql, {
          botThreadId: BOT_A,
          name: "Zero-Skip Candidate",
          description: "Always runs LLM; never proves a skip.",
          spec: {
            version: 2,
            steps: [{ id: "snap", kind: "project_snapshot" }],
            preCheck: { skipWhen: { kind: "digest_unchanged" } },
          },
        });
        yield* testRecipe(sql, {
          botThreadId: BOT_A,
          recipeId: noSkipCandidate.id,
          executor: { executeStep: () => Effect.succeed({ ok: true }) },
        });
        for (let i = 0; i < 5; i += 1) {
          const res = yield* recordShadowComparison(sql, {
            botThreadId: BOT_A,
            recipeId: noSkipCandidate.id,
            taskId: TASK_CI,
            occurrenceId: `noskip-${i}`,
            predictedDecision: "run_llm",
            actualOutcome: "actionable",
          });
          expect(res.evaluation.state).toBe("pending");
          expect(res.evaluation.canPromote).toBe(false);
          expect(res.evaluation.skipCount).toBe(0);
        }
        expect(
          (yield* Effect.exit(
            adoptRecipe(sql, {
              botThreadId: BOT_A,
              recipeId: noSkipCandidate.id,
              taskId: TASK_CI,
            }),
          ))._tag,
        ).toBe("Failure");

        // 5 consecutive exact matches with skipCount >= 1 -> marked promotion_ready, still status='tested' (no auto-adopt!).
        for (let i = 0; i < 5; i += 1) {
          const res = yield* recordShadowComparison(sql, {
            botThreadId: BOT_A,
            recipeId: staged.id,
            taskId: TASK_CI,
            occurrenceId: `shd-pass-${i}`,
            predictedDecision: i === 2 ? "run_llm" : "skip",
            actualOutcome: i === 2 ? "actionable" : "nothing_to_report",
          });
          if (i < 4) {
            expect(res.evaluation.state).toBe("pending");
          } else {
            expect(res.evaluation.state).toBe("promotion_ready");
            expect(res.evaluation.canPromote).toBe(true);
            expect(res.evaluation.consecutiveExactMatches).toBe(5);
            expect(res.evaluation.skipCount).toBeGreaterThanOrEqual(1);
            expect(res.evaluation.falseSuppressions).toBe(0);
          }
        }

        const recipeRowAfterReady = yield* sql<{
          readonly status: string;
          readonly last_outcome: string;
        }>`
          SELECT status, last_outcome FROM nuko_rsi_recipes WHERE id = ${staged.id}
        `;
        expect(recipeRowAfterReady[0]?.status).toBe("tested");
        expect(recipeRowAfterReady[0]?.last_outcome).toBe("promotion_ready");

        // Adopting for the WRONG taskId MUST fail, while adopting for verified TASK_CI succeeds.
        expect(
          (yield* Effect.exit(
            adoptRecipe(sql, { botThreadId: BOT_A, recipeId: staged.id, taskId: TASK_DEPLOY }),
          ))._tag,
        ).toBe("Failure");
        const adoptedStaged = yield* adoptRecipe(sql, {
          botThreadId: BOT_A,
          recipeId: staged.id,
          taskId: TASK_CI,
        });
        expect(adoptedStaged.status).toBe("adopted");

        // Post-adoption false suppression atomically revokes active recipe + disables binding!
        yield* upsertRoutinePreCheckBinding(sql, {
          taskId: TASK_CI,
          botThreadId: BOT_A,
          preCheckRecipeId: adoptedStaged.id,
          enabled: true,
        });
        const postAdoptFs = yield* recordShadowComparison(sql, {
          botThreadId: BOT_A,
          recipeId: adoptedStaged.id,
          taskId: TASK_CI,
          occurrenceId: "shd-post-adopt-fs",
          predictedDecision: "skip",
          actualOutcome: "actionable",
        });
        expect(postAdoptFs.evaluation.state).toBe("rejected");
        const revokedRow = yield* sql<{ readonly status: string; readonly last_outcome: string }>`
          SELECT status, last_outcome FROM nuko_rsi_recipes WHERE id = ${adoptedStaged.id}
        `;
        expect(revokedRow[0]?.status).toBe("invalidated");
        expect(revokedRow[0]?.last_outcome).toBe("shadow_rejected");
        const bindingAfterRevoke = yield* getRoutinePreCheckBinding(sql, TASK_CI);
        expect(bindingAfterRevoke?.enabled).toBe(false);

        // Second candidate: a SINGLE false suppression immediately rejects and demotes tested -> draft!
        const faulty = yield* proposeRecipe(sql, {
          botThreadId: BOT_A,
          name: "Faulty Over-Suppressor",
          description: "Candidate that misses an actionable event.",
          spec: {
            version: 2,
            steps: [{ id: "snap", kind: "project_snapshot" }],
            preCheck: { skipWhen: { kind: "digest_unchanged" } },
          },
        });
        yield* testRecipe(sql, {
          botThreadId: BOT_A,
          recipeId: faulty.id,
          executor: { executeStep: () => Effect.succeed({ ok: true }) },
        });
        const falseSuppress = yield* recordShadowComparison(sql, {
          botThreadId: BOT_A,
          recipeId: faulty.id,
          taskId: TASK_CI,
          occurrenceId: "shd-fs-1",
          predictedDecision: "skip",
          actualOutcome: "actionable",
        });
        expect(falseSuppress.run.falseSuppression).toBe(true);
        expect(falseSuppress.evaluation.state).toBe("rejected");
        expect(falseSuppress.evaluation.canPromote).toBe(false);

        // Re-running testRecipe MUST NEVER clear a shadow rejection!
        const retest = yield* testRecipe(sql, {
          botThreadId: BOT_A,
          recipeId: faulty.id,
          executor: { executeStep: () => Effect.succeed({ ok: true }) },
        });
        expect(retest.passed).toBe(false);
        expect(retest.shadowRejected).toBe(true);
        expect(retest.status).toBe("draft");
        expect(
          (yield* Effect.exit(
            adoptRecipe(sql, { botThreadId: BOT_A, recipeId: faulty.id, taskId: TASK_CI }),
          ))._tag,
        ).toBe("Failure");

        // Even 5 subsequent exact matches CANNOT clear a rejected candidate version!
        for (let i = 0; i < 5; i += 1) {
          const after = yield* recordShadowComparison(sql, {
            botThreadId: BOT_A,
            recipeId: faulty.id,
            taskId: TASK_CI,
            occurrenceId: `shd-after-${i}`,
            predictedDecision: "skip",
            actualOutcome: "nothing_to_report",
          });
          expect(after.evaluation.state).toBe("rejected");
          expect(after.evaluation.canPromote).toBe(false);
        }
        const faultyRow = yield* sql<{ readonly status: string; readonly last_outcome: string }>`
          SELECT status, last_outcome FROM nuko_rsi_recipes WHERE id = ${faulty.id}
        `;
        expect(faultyRow[0]?.status).toBe("draft");
        expect(faultyRow[0]?.last_outcome).toBe("shadow_rejected");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "gates custom routine launches in routineTasks.ts, records measured avoided-work, and falls back to full LLM on error, manual fire, or digest change",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        const world = makeRoutineWorld();
        const botId = ThreadId.make("thread:bot-gate");
        const projectId = ProjectId.make("project:scratch");
        world.addThread(botId, {
          title: "Gate Bot",
          projectId,
          botConfig: { enabled: true, muteChildren: false },
        });

        const taskId = ScheduledTaskId.make("scheduled-task:gate-1");
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            last_run_status, run_count, created_by, creation_source, created_at, updated_at
          ) VALUES (
            ${taskId}, 'Deploy Health', 'Check deploy health and report any failed jobs.', 1, ${projectId},
            '{"type":"interval","everyMs":3600000}', 'new_thread',
            '{"type":"root"}', '{"instanceId":"codex","model":"gpt-5"}',
            'full-access', 'default', 'idle', 0, 'user', 'server', ${nowIso}, ${nowIso}
          )
        `;
        yield* sql`
          INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
          VALUES (${taskId}, ${botId}, NULL, 0, 0)
        `;

        // Seed 2 comparable settled scheduled runs (avg 22,000 tokens, $0.11/run) plus 1 manual run
        // and 1 failed run that readRoutineTrailingAverageCost MUST exclude!
        const histRuns: ReadonlyArray<{
          readonly occId: string;
          readonly threadId: string;
          readonly runId: string;
          readonly resultKind: string;
          readonly inputTokens: number;
          readonly outputTokens: number;
          readonly usdCost: number;
        }> = [
          {
            occId: `scheduled-task:${taskId}:hist-1`,
            threadId: "w-1",
            runId: "run-1",
            resultKind: "nothing",
            inputTokens: 18_000,
            outputTokens: 2_000,
            usdCost: 0.1,
          },
          {
            occId: `scheduled-task:${taskId}:hist-2`,
            threadId: "w-2",
            runId: "run-2",
            resultKind: "attention",
            inputTokens: 22_000,
            outputTokens: 2_000,
            usdCost: 0.12,
          },
          {
            occId: `scheduled-task:${taskId}:hist-manual:manual`,
            threadId: "w-manual",
            runId: "run-manual",
            resultKind: "attention",
            inputTokens: 90_000,
            outputTokens: 10_000,
            usdCost: 0.99,
          },
          {
            occId: `scheduled-task:${taskId}:hist-failed`,
            threadId: "w-failed",
            runId: "run-failed",
            resultKind: "failed",
            inputTokens: 80_000,
            outputTokens: 10_000,
            usdCost: 0.88,
          },
        ];
        for (const hr of histRuns) {
          yield* sql`
            INSERT INTO nuko_routine_runs (
              occurrence_id, task_id, thread_id, state, started_at, settled_at, result_kind
            ) VALUES (
              ${hr.occId}, ${taskId}, ${hr.threadId}, 'settled', ${nowIso}, ${nowIso}, ${hr.resultKind}
            )
          `;
          yield* recordTelemetryRow(sql, {
            id: `tel-${hr.runId}`,
            botThreadId: botId,
            threadId: ThreadId.make(hr.threadId),
            runId: hr.runId,
            category: "routine",
            triggerKind: "routine",
            routineTaskId: taskId,
            routineTitle: "Deploy Health",
            inputTokens: hr.inputTokens,
            outputTokens: hr.outputTokens,
            usdCost: hr.usdCost,
            createdAt: nowIso,
          });
        }
        const trailingCheck = yield* readRoutineTrailingAverageCost(sql, {
          botThreadId: botId,
          taskId,
        });
        expect(trailingCheck.sampleCount).toBe(2);
        expect(trailingCheck.avgTokens).toBe(22_000);
        expect(trailingCheck.avgUsdCost).toBeCloseTo(0.11, 4);

        let liveHealth = { status: "green", failedJobs: 0 };
        let injectError = false;
        let gateCalls = 0;
        const gateExecutor: RecipeStepExecutor = {
          executeStep: () => {
            gateCalls += 1;
            return injectError
              ? Effect.fail(new NukoRsiError({ message: "upstream read timeout" }))
              : Effect.succeed(liveHealth);
          },
        };

        const draft = yield* proposeRecipe(sql, {
          botThreadId: botId,
          name: "Deploy Health Pre-Check",
          description: "Skip LLM when deploy health digest is unchanged and failedJobs == 0.",
          spec: {
            version: 2,
            steps: [{ id: "health", kind: "project_snapshot" }],
            expectedStepIds: ["health"],
            preCheck: {
              skipWhen: {
                kind: "all_match",
                predicates: [
                  { kind: "digest_unchanged", stepIds: ["health"] },
                  { kind: "threshold", stepId: "health", path: "failedJobs", op: "eq", value: 0 },
                ],
              },
              skipReason: "Deploy health unchanged with 0 failed jobs.",
            },
          },
        });
        yield* testRecipe(sql, { botThreadId: botId, recipeId: draft.id, executor: gateExecutor });
        // Complete mandatory K=5 shadow verification for (taskId, v1) before adoption + binding!
        for (let i = 0; i < 5; i += 1) {
          yield* recordShadowComparison(sql, {
            botThreadId: botId,
            recipeId: draft.id,
            taskId,
            occurrenceId: `gate-shadow-${i}`,
            predictedDecision: i === 0 ? "run_llm" : "skip",
            actualOutcome: i === 0 ? "actionable" : "nothing_to_report",
          });
        }
        yield* adoptRecipe(sql, { botThreadId: botId, recipeId: draft.id, taskId });
        yield* bindRoutinePreCheckForBot(sql, {
          taskId,
          botThreadId: botId,
          recipeId: draft.id,
          enabled: true,
        });

        const launchLayer = routineLaunches.pipe(
          Layer.provide(
            Layer.mergeAll(
              world.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
              Layer.succeed(RoutinePreCheckExecutor, gateExecutor),
              Layer.succeed(SqlClient.SqlClient, sql),
            ),
          ),
        );

        const makeLaunchInput = (
          commandId: string,
          promptText = "Check deploy health and report any failed jobs.",
        ): ThreadLaunchService.ThreadLaunchInput => ({
          commandId: CommandId.make(commandId),
          projectId,
          title: "Deploy Health",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          createdBy: "agent",
          creationSource: "server",
          initialMessage: {
            messageId: MessageId.make(`msg-${commandId}`),
            text: promptText,
            scheduledTaskId: taskId,
            attachments: [],
          },
        });

        const runLaunch = (commandId: string, promptText?: string) =>
          ThreadLaunchService.ThreadLaunchService.use((svc) =>
            svc.launch(makeLaunchInput(commandId, promptText)),
          ).pipe(
            Effect.provide(launchLayer),
            Effect.provideService(RoutinePreCheckExecutor, gateExecutor),
            Effect.exit,
          );

        // Tick 1 (no baseline yet): runs full LLM routine and records a PENDING snapshot — baseline
        // MUST NOT advance before settlement (matching heartbeat's settlement contract)!
        const callsBeforeTick1 = gateCalls;
        const tick1OccId = `scheduled-task:${taskId}:tick-1`;
        const tick1 = yield* runLaunch(tick1OccId);
        expect(tick1._tag).toBe("Success");
        expect(world.launched).toHaveLength(1);
        expect(gateCalls).toBeGreaterThan(callsBeforeTick1);
        const bindingBeforeSettle = yield* getRoutinePreCheckBinding(sql, taskId);
        expect(bindingBeforeSettle?.lastSnapshotHash).toBeNull();
        const recipeRowAfterTick1 = yield* sql<{
          readonly last_snapshot_hash: string | null;
          readonly run_count: number;
          readonly last_outcome: string | null;
        }>`SELECT last_snapshot_hash, run_count, last_outcome FROM nuko_rsi_recipes WHERE id = ${draft.id}`;
        expect(recipeRowAfterTick1[0]).toMatchObject({
          run_count: 1,
          last_outcome: "precheck_run_llm",
          last_snapshot_hash: null,
        });

        // Settle tick 1 cleanly via settleOccurrence -> advances scoped baseline on the binding!
        const occ1 = yield* findOccurrence(sql, tick1OccId);
        expect(occ1).not.toBeNull();
        yield* settleOccurrence(sql, occ1!, {
          runOrdinal: 1,
          kind: "nothing",
          text: "Nothing to report.",
          at: DateTime.formatIso(yield* DateTime.now),
          wakeText: null,
          wakeSummary: null,
        });
        const bindingAfterSettle = yield* getRoutinePreCheckBinding(sql, taskId);
        expect(bindingAfterSettle?.lastSnapshotHash).not.toBeNull();

        // Tick 2 (unchanged digest & failedJobs === 0): skips LLM launch completely and logs MEASURED savings atomically!
        const tick2 = yield* runLaunch(`scheduled-task:${taskId}:tick-2`);
        expect(tick2._tag).toBe("Failure");
        expect(world.launched).toHaveLength(1);
        const skippedOcc = yield* findOccurrence(sql, `scheduled-task:${taskId}:tick-2`);
        expect(skippedOcc?.state).toBe("skipped");

        const avoidedRows = yield* sql<{
          readonly measurement_mode: string;
          readonly measured_tokens_saved: number;
          readonly estimated_tokens_saved: number;
          readonly estimated_usd_saved: number;
        }>`
          SELECT measurement_mode, measured_tokens_saved, estimated_tokens_saved, estimated_usd_saved
          FROM nuko_rsi_avoided_work
          WHERE bot_thread_id = ${botId}
        `;
        expect(avoidedRows).toHaveLength(1);
        expect(avoidedRows[0]?.measurement_mode).toBe("measured");
        expect(avoidedRows[0]?.measured_tokens_saved).toBe(22_000);
        expect(avoidedRows[0]?.estimated_tokens_saved).toBe(0);
        expect(avoidedRows[0]?.estimated_usd_saved).toBeCloseTo(0.11, 4);

        const summary = yield* readTelemetrySummary(sql, botId, 168);
        expect(summary.avoidedWork?.measuredTokensSaved).toBe(22_000);

        // Tick 3 (manual fire :manual): ALWAYS bypasses skip gate and launches full LLM!
        const tick3 = yield* runLaunch(`scheduled-task:${taskId}:manual`);
        expect(tick3._tag).toBe("Success");
        expect(world.launched).toHaveLength(2);
        yield* sql`UPDATE nuko_routine_runs SET state = 'settled', result_kind = 'nothing' WHERE occurrence_id = ${`scheduled-task:${taskId}:manual`}`;

        // Webhook fire (:webhook:) ALWAYS bypasses pre-check suppression (backdate prior runs > 2h so
        // the webhook rate-limiter allows the delivery and proves the pre-check gate itself is bypassed).
        const twoHoursAgoIso = DateTime.formatIso(
          DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now) - 2 * 3_600_000),
        );
        yield* sql`UPDATE nuko_routine_runs SET started_at = ${twoHoursAgoIso} WHERE task_id = ${taskId}`;
        const webhookTick = yield* runLaunch(`scheduled-task:${taskId}:webhook:deliv-1`);
        expect(webhookTick._tag).toBe("Success");
        expect(world.launched).toHaveLength(3);
        yield* sql`UPDATE nuko_routine_runs SET state = 'settled', result_kind = 'nothing' WHERE occurrence_id = ${`scheduled-task:${taskId}:webhook:deliv-1`}`;

        // Catch-up fire (catchUpRoutinePrompt) ALWAYS bypasses pre-check suppression!
        const catchUpTick = yield* runLaunch(
          `scheduled-task:${taskId}:catchup-1`,
          catchUpRoutinePrompt,
        );
        expect(catchUpTick._tag).toBe("Success");
        expect(world.launched).toHaveLength(4);
        yield* sql`UPDATE nuko_routine_runs SET state = 'settled', result_kind = 'nothing' WHERE occurrence_id = ${`scheduled-task:${taskId}:catchup-1`}`;

        // Tick 4 (step error injected): fail-closed fallback immediately launches full LLM!
        injectError = true;
        const tick4 = yield* runLaunch(`scheduled-task:${taskId}:tick-4`);
        expect(tick4._tag).toBe("Success");
        expect(world.launched).toHaveLength(5);
        yield* sql`UPDATE nuko_routine_runs SET state = 'settled', result_kind = 'nothing' WHERE occurrence_id = ${`scheduled-task:${taskId}:tick-4`}`;

        // Tick 5 (real actionable change: failedJobs = 2): launches full LLM; if it settles as FAILED,
        // the binding's baseline MUST be cleared!
        injectError = false;
        liveHealth = { status: "degraded", failedJobs: 2 };
        const tick5OccId = `scheduled-task:${taskId}:tick-5`;
        const tick5 = yield* runLaunch(tick5OccId);
        expect(tick5._tag).toBe("Success");
        expect(world.launched).toHaveLength(6);
        const occ5 = yield* findOccurrence(sql, tick5OccId);
        yield* settleOccurrence(sql, occ5!, {
          runOrdinal: 1,
          kind: "failed",
          text: "Deploy check timed out.",
          at: DateTime.formatIso(yield* DateTime.now),
          wakeText: null,
          wakeSummary: null,
        });
        expect((yield* getRoutinePreCheckBinding(sql, taskId))?.lastSnapshotHash).toBeNull();

        // RoutineTasks.delete cleans up the pre-check binding automatically!
        const deletedIds: Array<string> = [];
        const stubScheduledTasks = Layer.succeed(
          ScheduledTaskService.ScheduledTaskService,
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- grandfathered when upstream #56221 widened the rule; migrate to Story.make
          ScheduledTaskService.ScheduledTaskService.of({
            list: () => Effect.succeed({ tasks: [] }),
            find: () => Effect.succeed(null),
            findSettled: () => Effect.succeed(null),
            subscribeList: () => undefined as never,
            upsert: () => Effect.die("unused"),
            setEnabled: () => Effect.die("unused"),
            delete: (delInput) =>
              Effect.sync(() => {
                deletedIds.push(delInput.id);
                return { id: delInput.id };
              }),
            deleteForThread: () => Effect.void,
            moveThreadTasks: () => Effect.void,
            runNow: () => Effect.die("unused"),
            rotateWebhookToken: () => Effect.die("unused"),
            listWebhookDeliveries: () => Effect.die("unused"),
            getWebhookDelivery: () => Effect.die("unused"),
            triggerWebhook: () => Effect.die("unused"),
          }),
        );
        const wrappedTasksLayer = routineScheduledTasks(
          stubScheduledTasks,
          world.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              world.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
              Layer.succeed(SqlClient.SqlClient, sql),
            ),
          ),
        );
        yield* ScheduledTaskService.ScheduledTaskService.use((svc) =>
          svc.delete({ id: taskId }),
        ).pipe(Effect.provide(wrappedTasksLayer));
        expect(deletedIds).toEqual([taskId]);
        expect(yield* getRoutinePreCheckBinding(sql, taskId)).toBeNull();

        // Unbind helper is idempotent and trace harvesting returns [] when empty.
        yield* unbindRoutinePreCheckForBot(sql, { botThreadId: botId, taskId });
        const harvested = yield* harvestRoutineExecutionTraces(sql, { botThreadId: botId });
        expect(Array.isArray(harvested)).toBe(true);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "replays a 24-tick production workload BEFORE vs AFTER cognitive compilation with 0% false suppressions and measured avoided-work savings",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        // Historical routine cost: 20,000 tokens and $0.08 per LLM turn.
        const TOKENS_PER_TURN = 20_000;
        const USD_PER_TURN = 0.08;
        for (let i = 0; i < 4; i += 1) {
          yield* recordTelemetryRow(sql, {
            id: `tel-sim-base-${i}`,
            botThreadId: BOT_A,
            threadId: ThreadId.make(`sim-t-${i}`),
            runId: `sim-r-${i}`,
            category: "routine",
            triggerKind: "routine",
            routineTaskId: TASK_CI,
            routineTitle: "Hourly Repo & CI Check",
            inputTokens: 18_500,
            outputTokens: 1_500,
            usdCost: USD_PER_TURN,
            createdAt: nowIso,
          });
        }

        // Stage 1: Induce RecipeSpec v2 from 6 verified historical traces.
        const historicalTraces: Array<RoutineExecutionTrace> = Array.from(
          { length: 6 },
          (_, i) => ({
            botThreadId: BOT_A,
            taskId: TASK_CI,
            routineTitle: "Hourly Repo & CI Check",
            occurrenceId: `hist-${i}`,
            outcome: i === 3 ? "actionable" : "nothing_to_report",
            createdAt: `2026-12-09T0${i}:00:00.000Z`,
            toolCalls: [
              { toolName: "knowledge_search", params: { query: "ci-alerts", limit: 5 }, ok: true },
              { toolName: "project_snapshot", params: {}, ok: true },
            ],
          }),
        );
        const candidates = induceCandidateRecipesFromTraces(historicalTraces);
        expect(candidates).toHaveLength(1);

        const staged = yield* stageInducedRecipeCandidate(sql, candidates[0]!);
        let simState: { readonly kb: ReadonlyArray<string>; readonly openWeaknesses: number } = {
          kb: [],
          openWeaknesses: 0,
        };
        let simError = false;
        const simExecutor: RecipeStepExecutor = {
          executeStep: (_bot, step) =>
            simError
              ? Effect.fail(new NukoRsiError({ message: "simulated read fault" }))
              : Effect.succeed(
                  step.kind === "knowledge_search"
                    ? { items: simState.kb }
                    : { openWeaknesses: simState.openWeaknesses },
                ),
        };
        const tested = yield* testRecipe(sql, {
          botThreadId: BOT_A,
          recipeId: staged.id,
          executor: simExecutor,
        });
        expect(tested.passed).toBe(true);

        // Stage 2: Mandatory K=5 shadow verification (baseline tick establishes shadow hashes, then 5 verified ticks).
        const shadowSequence: ReadonlyArray<{
          readonly state: { readonly kb: ReadonlyArray<string>; readonly openWeaknesses: number };
          readonly actual: "nothing_to_report" | "actionable";
        }> = [
          { state: { kb: [], openWeaknesses: 0 }, actual: "actionable" }, // baseline establishment
          { state: { kb: [], openWeaknesses: 0 }, actual: "nothing_to_report" },
          { state: { kb: [], openWeaknesses: 0 }, actual: "nothing_to_report" },
          { state: { kb: ["build-red"], openWeaknesses: 1 }, actual: "actionable" },
          { state: { kb: ["build-red"], openWeaknesses: 1 }, actual: "nothing_to_report" },
          { state: { kb: ["build-red"], openWeaknesses: 1 }, actual: "nothing_to_report" },
        ];
        let shadowPrevHashes: Readonly<Record<string, string>> | null = null;
        for (let i = 0; i < shadowSequence.length; i += 1) {
          const tick = shadowSequence[i]!;
          simState = tick.state;
          const stepRes: { readonly stepHashes: Readonly<Record<string, string>> | null } =
            yield* runShadowVerificationStep(sql, {
              botThreadId: BOT_A,
              recipeId: staged.id,
              taskId: TASK_CI,
              occurrenceId: `shadow-tick-${i}`,
              executor: simExecutor,
              previousStepHashes: shadowPrevHashes,
              actualOutcome: tick.actual,
            });
          if (stepRes.stepHashes !== null) {
            shadowPrevHashes = stepRes.stepHashes;
          }
        }

        const shadowEval = yield* evaluateShadowPromotion(sql, {
          botThreadId: BOT_A,
          recipeId: staged.id,
        });
        expect(shadowEval.state).toBe("promotion_ready");
        expect(shadowEval.falseSuppressions).toBe(0);
        expect(shadowEval.consecutiveExactMatches).toBeGreaterThanOrEqual(5);

        // Stage 3: Explicit authorized adoption + binding scoped to TASK_CI.
        const adopted = yield* adoptRecipe(sql, {
          botThreadId: BOT_A,
          recipeId: staged.id,
          taskId: TASK_CI,
        });
        expect(adopted.status).toBe("adopted");
        yield* upsertRoutinePreCheckBinding(sql, {
          taskId: TASK_CI,
          botThreadId: BOT_A,
          preCheckRecipeId: adopted.id,
          enabled: true,
        });

        // Stage 4: 24-tick replay (1 baseline + 17 unchanged nothing-to-report + 5 actionable changes + 1 fault fallback).
        const replayTicks: ReadonlyArray<{
          readonly state: { readonly kb: ReadonlyArray<string>; readonly openWeaknesses: number };
          readonly actionable: boolean;
          readonly fault?: boolean;
        }> = [
          { state: { kb: [], openWeaknesses: 0 }, actionable: false }, // tick 0: baseline capture
          { state: { kb: [], openWeaknesses: 0 }, actionable: false },
          { state: { kb: [], openWeaknesses: 0 }, actionable: false },
          { state: { kb: [], openWeaknesses: 0 }, actionable: false },
          { state: { kb: ["pr-101-failed"], openWeaknesses: 1 }, actionable: true }, // change 1
          { state: { kb: ["pr-101-failed"], openWeaknesses: 1 }, actionable: false },
          { state: { kb: ["pr-101-failed"], openWeaknesses: 1 }, actionable: false },
          { state: { kb: ["pr-101-failed"], openWeaknesses: 1 }, actionable: false },
          { state: { kb: [], openWeaknesses: 0 }, actionable: true }, // change 2 (recovered)
          { state: { kb: [], openWeaknesses: 0 }, actionable: false },
          { state: { kb: [], openWeaknesses: 0 }, actionable: false },
          { state: { kb: [], openWeaknesses: 0 }, actionable: false },
          { state: { kb: [], openWeaknesses: 0 }, actionable: false, fault: true }, // injected fault -> fallback
          { state: { kb: [], openWeaknesses: 0 }, actionable: false },
          { state: { kb: ["cert-expiring"], openWeaknesses: 1 }, actionable: true }, // change 3
          { state: { kb: ["cert-expiring"], openWeaknesses: 1 }, actionable: false },
          { state: { kb: ["cert-expiring"], openWeaknesses: 1 }, actionable: false },
          { state: { kb: ["cert-expiring"], openWeaknesses: 2 }, actionable: true }, // change 4
          { state: { kb: ["cert-expiring"], openWeaknesses: 2 }, actionable: false },
          { state: { kb: ["cert-expiring"], openWeaknesses: 2 }, actionable: false },
          { state: { kb: ["cert-expiring"], openWeaknesses: 2 }, actionable: false },
          { state: { kb: [], openWeaknesses: 0 }, actionable: true }, // change 5
          { state: { kb: [], openWeaknesses: 0 }, actionable: false },
          { state: { kb: [], openWeaknesses: 0 }, actionable: false },
        ];

        let skippedCount = 0;
        let llmLaunchedCount = 0;
        let fallbackCount = 0;
        let falseSuppressions = 0;
        let actionableDetected = 0;
        let measuredTokensSaved = 0;
        let measuredUsdSaved = 0;

        for (let i = 0; i < replayTicks.length; i += 1) {
          const tick = replayTicks[i]!;
          simState = tick.state;
          simError = tick.fault === true;
          const occId = `replay-tick-${i}`;
          const decision = yield* evaluateRoutinePreCheckRecipe(sql, {
            botThreadId: BOT_A,
            taskId: TASK_CI,
            recipeId: adopted.id,
            occurrenceId: occId,
            executor: simExecutor,
          });
          if (decision.decision === "skip") {
            skippedCount += 1;
            measuredTokensSaved += decision.measuredTokensSaved;
            measuredUsdSaved += decision.estimatedUsdSaved;
            if (tick.actionable) falseSuppressions += 1;
          } else {
            llmLaunchedCount += 1;
            if (decision.decision === "fallback_llm") fallbackCount += 1;
            if (tick.actionable) actionableDetected += 1;
            // Settle non-failed LLM run so the deferred per-task baseline advances cleanly.
            yield* settleRoutinePreCheckSnapshot(sql, {
              taskId: TASK_CI,
              occurrenceId: occId,
              resultKind: tick.actionable ? "attention" : "nothing",
              settledAt: nowIso,
            });
          }
        }

        const totalTicks = replayTicks.length;
        const totalActionable = replayTicks.filter((t) => t.actionable).length;
        const skipRate = skippedCount / totalTicks;

        // BEFORE: 24 LLM turns, 480,000 tokens, $1.92
        // AFTER: 17 skipped (70.83%), 7 LLM turns (1 baseline + 5 actionable + 1 fault fallback),
        // 0% false suppression, 100% actionable recall, 340,000 measured tokens & $1.36 saved!
        expect(totalTicks).toBe(24);
        expect(skippedCount).toBe(17);
        expect(llmLaunchedCount).toBe(7);
        expect(fallbackCount).toBe(1);
        expect(falseSuppressions).toBe(0);
        expect(actionableDetected).toBe(totalActionable);
        expect(skipRate).toBeCloseTo(17 / 24, 4);
        expect(measuredTokensSaved).toBe(17 * TOKENS_PER_TURN);
        expect(measuredUsdSaved).toBeCloseTo(17 * USD_PER_TURN, 4);

        // Verify parameterized runRecipe still works end-to-end as well.
        const paramRecipe = yield* proposeRecipe(sql, {
          botThreadId: BOT_A,
          name: "Param Check",
          description: "Checks parameterized runRecipe execution.",
          spec: {
            version: 2,
            paramsSchema: { env: { type: "string", required: true } },
            steps: [{ id: "q", kind: "knowledge_search", params: { query: "{{param.env}}" } }],
          },
        });
        const paramExec: RecipeStepExecutor = {
          executeStep: (_b, step) => Effect.succeed({ echoed: step.params?.["query"] }),
        };
        yield* testRecipe(sql, {
          botThreadId: BOT_A,
          recipeId: paramRecipe.id,
          executor: paramExec,
          runtimeParams: { env: "prod" },
        });
        yield* adoptRecipe(sql, { botThreadId: BOT_A, recipeId: paramRecipe.id });
        const pr1 = yield* runRecipe(sql, {
          botThreadId: BOT_A,
          recipeId: paramRecipe.id,
          executor: paramExec,
          runtimeParams: { env: "prod" },
        });
        expect(pr1.unchanged).toBe(false);
        expect(pr1.delta).toEqual({ q: { echoed: "prod" } });
        const pr2 = yield* runRecipe(sql, {
          botThreadId: BOT_A,
          recipeId: paramRecipe.id,
          executor: paramExec,
          runtimeParams: { env: "prod" },
        });
        expect(pr2.unchanged).toBe(true);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "isolates per-(taskId, recipeVersion, paramsHash) baselines across routines and aligns default read-only SQL pre-check executor with searchKnowledge and project_snapshot",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        const world = makeRoutineWorld();
        const botId = ThreadId.make("thread:bot-iso");
        const assignedProject = ProjectId.make("project:assigned");
        const unassignedProject = ProjectId.make("project:unassigned");
        world.addThread(botId, {
          title: "Iso Bot",
          projectId: assignedProject,
          botConfig: {
            enabled: true,
            muteChildren: false,
            projects: [
              {
                environmentId: EnvironmentId.make("env:local"),
                projectId: assignedProject,
              },
            ],
          },
        });

        // Seed project-scoped, private, and unassigned knowledge entries.
        yield* recordKnowledge(sql, {
          botThreadId: botId,
          scope: "project",
          projectId: assignedProject,
          allowedProjectIds: [assignedProject],
          topic: "deploy-status",
          claim: "Assigned project deploy pipeline is green.",
          evidence: ["ci-check-1"],
          sourceType: "experience",
          sourceRef: null,
          confidence: 0.9,
          expiresAt: null,
        });
        yield* recordKnowledge(sql, {
          botThreadId: ThreadId.make("thread:other-bot"),
          scope: "project",
          projectId: unassignedProject,
          allowedProjectIds: [unassignedProject],
          topic: "deploy-status",
          claim: "Unassigned project secret status.",
          evidence: ["ci-check-other"],
          sourceType: "experience",
          sourceRef: null,
          confidence: 0.9,
          expiresAt: null,
        });

        const taskA = ScheduledTaskId.make("scheduled-task:iso-a");
        const taskB = ScheduledTaskId.make("scheduled-task:iso-b");
        for (const tid of [taskA, taskB]) {
          yield* sql`
            INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
            VALUES (${tid}, ${botId}, NULL, 0, 0)
          `;
        }

        const sharedRecipe = yield* proposeRecipe(sql, {
          botThreadId: botId,
          name: "Shared Parameterized Monitor",
          description: "Monitors per-routine query without cross-routine baseline bleed.",
          spec: {
            version: 2,
            paramsSchema: { q: { type: "string", required: true } },
            steps: [
              { id: "kb", kind: "knowledge_search", params: { query: "{{param.q}}" } },
              { id: "snap", kind: "project_snapshot" },
            ],
            preCheck: { skipWhen: { kind: "digest_unchanged", stepIds: ["kb", "snap"] } },
          },
        });
        const sharedExec: RecipeStepExecutor = {
          executeStep: (_b, step) =>
            Effect.succeed(
              step.kind === "knowledge_search"
                ? [{ q: step.params?.["query"] }]
                : { openWeaknesses: [], activeExperiments: [], todayUsdCost: 0, cacheHitRate: 0 },
            ),
        };
        yield* testRecipe(sql, {
          botThreadId: botId,
          recipeId: sharedRecipe.id,
          executor: sharedExec,
          runtimeParams: { q: "deploy-status" },
        });
        // Shadow-verify for BOTH taskA and taskB using their exact bound runtime parameters.
        for (const [tid, params] of [
          [taskA, { q: "deploy-status" }],
          [taskB, { q: "other-topic" }],
        ] as const) {
          for (let i = 0; i < 5; i += 1) {
            yield* recordShadowComparison(sql, {
              botThreadId: botId,
              recipeId: sharedRecipe.id,
              taskId: tid,
              params,
              occurrenceId: `${tid}-shd-${i}`,
              predictedDecision: i === 0 ? "run_llm" : "skip",
              actualOutcome: i === 0 ? "actionable" : "nothing_to_report",
            });
          }
        }
        yield* adoptRecipe(sql, {
          botThreadId: botId,
          recipeId: sharedRecipe.id,
          taskId: taskA,
          params: { q: "deploy-status" },
        });
        yield* bindRoutinePreCheckForBot(sql, {
          botThreadId: botId,
          taskId: taskA,
          recipeId: sharedRecipe.id,
          params: { q: "deploy-status" },
        });
        yield* bindRoutinePreCheckForBot(sql, {
          botThreadId: botId,
          taskId: taskB,
          recipeId: sharedRecipe.id,
          params: { q: "other-topic" },
        });

        // Routine A runs and settles its baseline; Routine B MUST still miss baseline (isolated!).
        const a1 = yield* evaluateRoutinePreCheckRecipe(sql, {
          botThreadId: botId,
          taskId: taskA,
          recipeId: sharedRecipe.id,
          occurrenceId: "occ-a-1",
          executor: sharedExec,
          runtimeParams: { q: "deploy-status" },
        });
        expect(a1.decision).toBe("run_llm");
        yield* settleRoutinePreCheckSnapshot(sql, {
          taskId: taskA,
          occurrenceId: "occ-a-1",
          resultKind: "nothing",
          settledAt: nowIso,
        });

        // Routine A now skips cleanly, while Routine B has NO baseline yet and runs LLM!
        const a2 = yield* evaluateRoutinePreCheckRecipe(sql, {
          botThreadId: botId,
          taskId: taskA,
          recipeId: sharedRecipe.id,
          occurrenceId: "occ-a-2",
          executor: sharedExec,
          runtimeParams: { q: "deploy-status" },
        });
        expect(a2.decision).toBe("skip");

        const b1 = yield* evaluateRoutinePreCheckRecipe(sql, {
          botThreadId: botId,
          taskId: taskB,
          recipeId: sharedRecipe.id,
          occurrenceId: "occ-b-1",
          executor: sharedExec,
          runtimeParams: { q: "other-topic" },
        });
        expect(b1.decision).toBe("run_llm");

        // Ad-hoc runRecipe MUST NOT disturb Routine A's scoped baseline!
        yield* runRecipe(sql, {
          botThreadId: botId,
          recipeId: sharedRecipe.id,
          executor: sharedExec,
          runtimeParams: { q: "adhoc-other" },
        });
        const a3 = yield* evaluateRoutinePreCheckRecipe(sql, {
          botThreadId: botId,
          taskId: taskA,
          recipeId: sharedRecipe.id,
          occurrenceId: "occ-a-3",
          executor: sharedExec,
          runtimeParams: { q: "deploy-status" },
        });
        expect(a3.decision).toBe("skip");

        // Verify default read-only SQL executor (without RoutinePreCheckExecutor override) accesses
        // assigned project knowledge (never unassigned) and returns full project_snapshot fields!
        const defaultLaunchLayer = routineLaunches.pipe(
          Layer.provide(
            Layer.mergeAll(
              world.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
              Layer.succeed(SqlClient.SqlClient, sql),
            ),
          ),
        );
        const snapEval = yield* evaluateRecipePreCheckSnapshot({
          botThreadId: botId,
          spec: {
            version: 2,
            steps: [
              { id: "kb", kind: "knowledge_search", params: { query: "deploy-status" } },
              { id: "snap", kind: "project_snapshot", project: ["todayUsdCost", "cacheHitRate"] },
            ],
            preCheck: {
              skipWhen: {
                kind: "threshold",
                stepId: "snap",
                path: "todayUsdCost",
                op: "lte",
                value: 1,
              },
            },
          },
          executor: {
            executeStep: (_b, step) =>
              step.kind === "knowledge_search"
                ? Effect.succeed([{ scope: "project", projectId: assignedProject }])
                : Effect.succeed({
                    openWeaknesses: [],
                    activeExperiments: [],
                    todayUsdCost: 0,
                    cacheHitRate: 0,
                  }),
          },
          previousStepHashes: null,
        });
        expect(snapEval.decision).toBe("skip");

        // Exercise default makeReadOnlySqlPreCheckExecutor via routineLaunches on taskA!
        const defaultTick = yield* ThreadLaunchService.ThreadLaunchService.use((svc) =>
          svc.launch({
            commandId: CommandId.make(`scheduled-task:${taskA}:default-exec-1`),
            projectId: assignedProject,
            title: "Iso A",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "agent",
            creationSource: "server",
            initialMessage: {
              messageId: MessageId.make("msg-default-exec-1"),
              text: "Check deploy status.",
              scheduledTaskId: taskA,
              attachments: [],
            },
          }),
        ).pipe(Effect.provide(defaultLaunchLayer), Effect.exit);
        // Runs LLM on first tick with default SQL executor (different snapshot than mock sharedExec),
        // proving default SQL executor ran knowledge_search + project_snapshot cleanly without error.
        expect(defaultTick._tag).toBe("Success");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "harvests ONLY custom routines (r.kind IS NULL), inspects ALL turn item types, and disqualifies side-effecting or secret-bearing traces",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        const insertTurnItem = (
          turnItemId: string,
          threadId: string,
          ordinal: number,
          type: string,
          status: string,
          payloadJson: string,
        ) => sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${turnItemId}, ${threadId}, ${ordinal}, ${type}, ${status}, ${nowIso}, ${payloadJson}
          )
        `;

        const customTask = ScheduledTaskId.make("scheduled-task:custom-harvest");
        const hbTask = ScheduledTaskId.make("scheduled-task:hb-harvest");
        yield* sql`
          INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
          VALUES
            (${customTask}, ${BOT_A}, NULL, 0, 0),
            (${hbTask}, ${BOT_A}, 'heartbeat', 0, 0)
        `;

        // 1) Heartbeat run -> MUST be excluded by r.kind IS NULL!
        yield* sql`
          INSERT INTO nuko_routine_runs (
            occurrence_id, task_id, thread_id, state, started_at, settled_at, result_kind
          ) VALUES ('occ-hb-1', ${hbTask}, 'th-hb-1', 'settled', ${nowIso}, ${nowIso}, 'nothing')
        `;
        yield* insertTurnItem(
          "ti-hb-1",
          "th-hb-1",
          1,
          "dynamic_tool",
          "completed",
          '{"toolName":"project_snapshot","arguments":{}}',
        );

        // 2) Custom routine run with web_search -> MUST be disqualified by turn item type!
        yield* sql`
          INSERT INTO nuko_routine_runs (
            occurrence_id, task_id, thread_id, state, started_at, settled_at, result_kind
          ) VALUES ('occ-ws-1', ${customTask}, 'th-ws-1', 'settled', ${nowIso}, ${nowIso}, 'nothing')
        `;
        yield* insertTurnItem(
          "ti-ws-1",
          "th-ws-1",
          1,
          "dynamic_tool",
          "completed",
          '{"toolName":"project_snapshot","arguments":{}}',
        );
        yield* insertTurnItem(
          "ti-ws-2",
          "th-ws-1",
          2,
          "web_search",
          "completed",
          '{"query":"latest status"}',
        );

        // 3) Custom routine run with secret in dynamic_tool payload -> MUST be withheld & disqualified!
        yield* sql`
          INSERT INTO nuko_routine_runs (
            occurrence_id, task_id, thread_id, state, started_at, settled_at, result_kind
          ) VALUES ('occ-sec-1', ${customTask}, 'th-sec-1', 'settled', ${nowIso}, ${nowIso}, 'nothing')
        `;
        yield* insertTurnItem(
          "ti-sec-1",
          "th-sec-1",
          1,
          "dynamic_tool",
          "completed",
          '{"toolName":"knowledge_search","arguments":{"query":"sk_live_secretValue987654321"}}',
        );

        // 4) Clean custom routine runs (5 settled runs with benign narrative items + read-only dynamic_tool).
        const cleanTask = ScheduledTaskId.make("scheduled-task:clean-harvest");
        yield* sql`
          INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
          VALUES (${cleanTask}, ${BOT_A}, NULL, 0, 0)
        `;
        for (let i = 0; i < 5; i += 1) {
          const thId = `th-clean-${i}`;
          yield* sql`
            INSERT INTO nuko_routine_runs (
              occurrence_id, task_id, thread_id, state, started_at, settled_at, result_kind
            ) VALUES (${`occ-clean-${i}`}, ${cleanTask}, ${thId}, 'settled', ${nowIso}, ${nowIso}, 'nothing')
          `;
          yield* insertTurnItem(
            `ti-clean-${i}-1`,
            thId,
            1,
            "user_message",
            "completed",
            '{"text":"Check CI"}',
          );
          yield* insertTurnItem(
            `ti-clean-${i}-2`,
            thId,
            2,
            "dynamic_tool",
            "completed",
            '{"toolName":"project_snapshot","arguments":{}}',
          );
          yield* insertTurnItem(
            `ti-clean-${i}-3`,
            thId,
            3,
            "assistant_message",
            "completed",
            '{"text":"Nothing to report."}',
          );
        }

        const harvested = yield* harvestRoutineExecutionTraces(sql, { botThreadId: BOT_A });
        // Heartbeat must NOT appear in harvested traces at all.
        expect(harvested.some((t) => t.taskId === hbTask)).toBe(false);

        // Secret trace must NOT leak raw token anywhere in harvested traces.
        expect(JSON.stringify(harvested)).not.toContain("sk_live_secretValue987654321");

        // web_search & secret traces must NOT induce any candidate; ONLY cleanTask induces a candidate!
        const induced = induceCandidateRecipesFromTraces(harvested);
        expect(induced).toHaveLength(1);
        expect(induced[0]?.taskId).toBe(cleanTask);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "enforces server-owned shadow verification from launch predictions and settlements, rejecting forged outcomes and uncaptured occurrences",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        const world = makeRoutineWorld();
        const botId = ThreadId.make("thread:bot-shadow-srv");
        const projectId = ProjectId.make("project:shadow-srv");
        world.addThread(botId, {
          title: "Shadow Bot",
          projectId,
          botConfig: { enabled: true, muteChildren: false, projects: [] },
        });

        const taskId = ScheduledTaskId.make("scheduled-task:shadow-srv");
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            last_run_status, run_count, created_by, creation_source, created_at, updated_at
          ) VALUES (
            ${taskId}, 'Queue Poll', 'Check queue.', 1, ${projectId},
            '{"type":"interval","everyMs":3600000}', 'new_thread',
            '{"type":"root"}', '{"instanceId":"codex","model":"gpt-5"}',
            'full-access', 'default', 'idle', 0, 'user', 'server', ${nowIso}, ${nowIso}
          )
        `;
        yield* sql`
          INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
          VALUES (${taskId}, ${botId}, NULL, 0, 0)
        `;

        const candidate = yield* proposeRecipe(sql, {
          botThreadId: botId,
          name: "Server Shadow Candidate",
          description: "Verified only via server-captured launch predictions and settlements.",
          spec: {
            version: 2,
            paramsSchema: { queue: { type: "string", required: true } },
            steps: [{ id: "q", kind: "knowledge_search", params: { query: "{{param.queue}}" } }],
            preCheck: { skipWhen: { kind: "digest_unchanged", stepIds: ["q"] } },
          },
        });
        let queuePayload: ReadonlyArray<string> = ["item-1"];
        const shadowExec: RecipeStepExecutor = {
          executeStep: () => Effect.succeed({ items: queuePayload }),
        };
        const testRes = yield* testRecipe(sql, {
          botThreadId: botId,
          recipeId: candidate.id,
          executor: shadowExec,
          runtimeParams: { queue: "builds" },
        });
        expect(testRes.passed).toBe(true);

        // Register a server-owned shadow watch for (taskId, candidate, params={queue:"builds"}).
        const watch = yield* registerRoutinePreCheckShadowWatchForBot(sql, {
          botThreadId: botId,
          taskId,
          recipeId: candidate.id,
          params: { queue: "builds" },
        });
        expect(watch.enabled).toBe(true);

        const launchLayer = routineLaunches.pipe(
          Layer.provide(
            Layer.mergeAll(
              world.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
              Layer.succeed(SqlClient.SqlClient, sql),
              Layer.succeed(RoutinePreCheckExecutor, shadowExec),
            ),
          ),
        );

        const runAndSettle = (occId: string, resultKind: "nothing" | "attention" | "failed") =>
          Effect.gen(function* () {
            const launched = yield* ThreadLaunchService.ThreadLaunchService.use((svc) =>
              svc.launch({
                commandId: CommandId.make(occId),
                projectId,
                title: "Queue Poll",
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
                runtimeMode: "full-access",
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                createdBy: "agent",
                creationSource: "server",
                initialMessage: {
                  messageId: MessageId.make(`msg-${occId}`),
                  text: "Check queue.",
                  scheduledTaskId: taskId,
                  attachments: [],
                },
              }),
            ).pipe(Effect.provide(launchLayer));
            const occ = yield* findOccurrence(sql, occId);
            expect(occ).not.toBeNull();
            yield* settleOccurrence(sql, occ!, {
              runOrdinal: 1,
              kind: resultKind,
              text: resultKind === "nothing" ? "NOTHING TO REPORT" : "Actionable finding",
              at: DateTime.formatIso(yield* DateTime.now),
              wakeText: null,
              wakeSummary: null,
            });
            return launched;
          });

        // Tick 0 establishes baseline (run_llm -> attention), ticks 1..4 unchanged (skip -> nothing).
        for (let i = 0; i < 5; i += 1) {
          yield* runAndSettle(
            `scheduled-task:${taskId}:shd-srv-${i}`,
            i === 0 ? "attention" : "nothing",
          );
        }

        const evalReady = yield* evaluateShadowPromotion(sql, {
          botThreadId: botId,
          recipeId: candidate.id,
          taskId,
          params: { queue: "builds" },
        });
        expect(evalReady.state).toBe("promotion_ready");
        expect(evalReady.canPromote).toBe(true);
        expect(evalReady.consecutiveExactMatches).toBe(5);
        expect(evalReady.skipCount).toBe(4);

        // verifyRoutinePreCheckShadowForBot rejects forged actualOutcome, nonexistent, unsettled,
        // manual, and uncaptured settled occurrences, while succeeding idempotently on captured ones.
        const forgedExit = yield* Effect.exit(
          verifyRoutinePreCheckShadowForBot(sql, {
            botThreadId: botId,
            recipeId: candidate.id,
            taskId,
            occurrenceId: `scheduled-task:${taskId}:shd-srv-0`,
            actualOutcome: "nothing_to_report",
          } as never),
        );
        expect(forgedExit._tag).toBe("Failure");

        const missingOccExit = yield* Effect.exit(
          verifyRoutinePreCheckShadowForBot(sql, {
            botThreadId: botId,
            recipeId: candidate.id,
            taskId,
            occurrenceId: `scheduled-task:${taskId}:does-not-exist`,
          }),
        );
        expect(missingOccExit._tag).toBe("Failure");

        const manualOccExit = yield* Effect.exit(
          verifyRoutinePreCheckShadowForBot(sql, {
            botThreadId: botId,
            recipeId: candidate.id,
            taskId,
            occurrenceId: `scheduled-task:${taskId}:manual`,
          }),
        );
        expect(manualOccExit._tag).toBe("Failure");

        // Unsettled occurrence must be rejected.
        yield* sql`
          INSERT INTO nuko_routine_runs (occurrence_id, task_id, thread_id, state, started_at)
          VALUES ('occ-unsettled-1', ${taskId}, 'th-unsettled-1', 'running', ${nowIso})
        `;
        const unsettledExit = yield* Effect.exit(
          verifyRoutinePreCheckShadowForBot(sql, {
            botThreadId: botId,
            recipeId: candidate.id,
            taskId,
            occurrenceId: "occ-unsettled-1",
          }),
        );
        expect(unsettledExit._tag).toBe("Failure");
        yield* sql`DELETE FROM nuko_routine_runs WHERE occurrence_id = 'occ-unsettled-1'`;

        // Settled occurrence with NO server-captured launch prediction must fail closed.
        yield* sql`
          INSERT INTO nuko_routine_runs (
            occurrence_id, task_id, thread_id, state, started_at, settled_at, result_kind
          ) VALUES ('occ-no-pred-1', ${taskId}, 'th-no-pred-1', 'settled', ${nowIso}, ${nowIso}, 'nothing')
        `;
        const noPredExit = yield* Effect.exit(
          verifyRoutinePreCheckShadowForBot(sql, {
            botThreadId: botId,
            recipeId: candidate.id,
            taskId,
            occurrenceId: "occ-no-pred-1",
          }),
        );
        expect(noPredExit._tag).toBe("Failure");

        // Valid server-captured settled occurrence reconciles idempotently with server-owned outcome.
        const reconciled = yield* verifyRoutinePreCheckShadowForBot(sql, {
          botThreadId: botId,
          recipeId: candidate.id,
          taskId,
          occurrenceId: `scheduled-task:${taskId}:shd-srv-1`,
          runtimeParams: { queue: "builds" },
        });
        expect(reconciled.actualOutcome).toBe("nothing_to_report");
        expect(reconciled.predictedDecision).toBe("skip");
        expect(reconciled.evaluation.canPromote).toBe(true);

        // A live false suppression (predicted skip, settled as attention) immediately rejects the
        // candidate and disables its shadow watch inside settleOccurrence.
        queuePayload = ["item-1"];
        yield* runAndSettle(`scheduled-task:${taskId}:shd-srv-fs`, "attention");
        const evalRejected = yield* evaluateShadowPromotion(sql, {
          botThreadId: botId,
          recipeId: candidate.id,
          taskId,
          params: { queue: "builds" },
        });
        expect(evalRejected.state).toBe("rejected");
        expect(evalRejected.falseSuppressions).toBe(1);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "scopes shadow approval to (taskId, recipeVersion, paramsHash, routineDefinitionHash), invalidates bindings on routine edits, rechecks exact snapshot hash at skip commit, makes adopt+bind atomic, and scopes shadow_rejected to the rejected revision",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        const botId = ThreadId.make("thread:bot-r2-guards");
        const taskId = ScheduledTaskId.make("scheduled-task:r2-guards");
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            last_run_status, run_count, created_by, creation_source, created_at, updated_at
          ) VALUES (
            ${taskId}, 'Deploy Watch', 'Check prod deploys.', 1, 'proj-alpha',
            '{"type":"interval","everyMs":3600000}', 'new_thread',
            '{"type":"root"}', '{"instanceId":"codex","model":"gpt-5"}',
            'full-access', 'default', 'idle', 0, 'user', 'server', ${nowIso}, ${nowIso}
          )
        `;
        yield* sql`
          INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
          VALUES (${taskId}, ${botId}, NULL, 0, 0)
        `;

        // Revision-scoped shadow_rejected: v1 fails shadow while v2 remains testable.
        const revRecipe = yield* proposeRecipe(sql, {
          botThreadId: botId,
          name: "Revision Scoped Rejection",
          description: "v1 fails shadow; v2 must be testable and adoptable.",
          spec: {
            version: 2,
            paramsSchema: { env: { type: "string", required: true } },
            steps: [{ id: "q", kind: "knowledge_search", params: { query: "{{param.env}}" } }],
            preCheck: { skipWhen: { kind: "empty", stepId: "q" } },
          },
        });
        const emptyExec: RecipeStepExecutor = {
          executeStep: () => Effect.succeed([]),
        };
        const t1 = yield* testRecipe(sql, {
          botThreadId: botId,
          recipeId: revRecipe.id,
          executor: emptyExec,
          runtimeParams: { env: "prod" },
        });
        expect(t1.passed).toBe(true);

        // False suppression rejects v1.
        yield* recordShadowComparison(sql, {
          botThreadId: botId,
          recipeId: revRecipe.id,
          taskId,
          params: { env: "prod" },
          occurrenceId: "rev-v1-fs",
          predictedDecision: "skip",
          actualOutcome: "actionable",
        });
        const retestV1 = yield* testRecipe(sql, {
          botThreadId: botId,
          recipeId: revRecipe.id,
          executor: emptyExec,
          runtimeParams: { env: "prod" },
        });
        expect(retestV1.passed).toBe(false);
        expect(retestV1.shadowRejected).toBe(true);

        // Propose fixed v2 -> clears v1's shadow_rejected so v2 can pass testRecipe!
        const v2 = yield* proposeRecipe(sql, {
          botThreadId: botId,
          recipeId: revRecipe.id,
          name: "Revision Scoped Rejection v2",
          description: "Fixed predicate in v2.",
          spec: {
            version: 2,
            paramsSchema: { env: { type: "string", required: true } },
            steps: [{ id: "q", kind: "knowledge_search", params: { query: "{{param.env}}" } }],
            preCheck: { skipWhen: { kind: "empty", stepId: "q" } },
          },
        });
        expect(v2.version).toBe(2);
        const t2 = yield* testRecipe(sql, {
          botThreadId: botId,
          recipeId: revRecipe.id,
          executor: emptyExec,
          runtimeParams: { env: "prod" },
        });
        expect(t2.passed).toBe(true);
        expect(t2.shadowRejected).toBe(false);

        // Shadow-verify v2 for params={env:"prod"}.
        for (let i = 0; i < 5; i += 1) {
          yield* recordShadowComparison(sql, {
            botThreadId: botId,
            recipeId: revRecipe.id,
            taskId,
            params: { env: "prod" },
            occurrenceId: `rev-v2-ok-${i}`,
            predictedDecision: i === 0 ? "run_llm" : "skip",
            actualOutcome: i === 0 ? "actionable" : "nothing_to_report",
          });
        }

        // Atomic adopt-and-bind: missing required param must fail and leave status='tested'.
        const missingParamAdopt = yield* Effect.exit(
          adoptAndBindRoutinePreCheckForBot(sql, {
            botThreadId: botId,
            taskId,
            recipeId: revRecipe.id,
            params: {},
          }),
        );
        expect(missingParamAdopt._tag).toBe("Failure");
        const statusAfterFailedBind = yield* sql<{ readonly status: string }>`
          SELECT status FROM nuko_rsi_recipes WHERE id = ${revRecipe.id}
        `;
        expect(statusAfterFailedBind[0]?.status).toBe("tested");
        expect(yield* getRoutinePreCheckBinding(sql, taskId)).toBeNull();

        // Params mismatch is rejected even for the same taskId and recipeVersion.
        const wrongParamAdopt = yield* Effect.exit(
          adoptAndBindRoutinePreCheckForBot(sql, {
            botThreadId: botId,
            taskId,
            recipeId: revRecipe.id,
            params: { env: "staging" },
          }),
        );
        expect(wrongParamAdopt._tag).toBe("Failure");
        const statusAfterWrongParam = yield* sql<{ readonly status: string }>`
          SELECT status FROM nuko_rsi_recipes WHERE id = ${revRecipe.id}
        `;
        expect(statusAfterWrongParam[0]?.status).toBe("tested");

        // Exact matching (taskId, recipeVersion, paramsHash, routineDefinitionHash) commits atomically!
        const atomicOk = yield* adoptAndBindRoutinePreCheckForBot(sql, {
          botThreadId: botId,
          taskId,
          recipeId: revRecipe.id,
          params: { env: "prod" },
        });
        expect(atomicOk.recipe.status).toBe("adopted");
        expect(atomicOk.binding.enabled).toBe(true);
        expect(atomicOk.binding.routineDefinitionHash).toBe(
          yield* readRoutineDefinitionHash(sql, taskId),
        );

        // `empty` predicate skips while routine definition matches.
        const skipBeforeEdit = yield* evaluateRoutinePreCheckRecipe(sql, {
          botThreadId: botId,
          taskId,
          recipeId: revRecipe.id,
          occurrenceId: "occ-before-edit",
          executor: emptyExec,
          runtimeParams: { env: "prod" },
        });
        expect(skipBeforeEdit.decision).toBe("skip");

        // Routine prompt edit prevents an `empty` predicate from suppressing the first run.
        yield* sql`
          UPDATE scheduled_tasks
          SET prompt = 'Check prod deploys AND billing alerts.'
          WHERE task_id = ${taskId}
        `;
        const afterPromptEdit = yield* evaluateRoutinePreCheckRecipe(sql, {
          botThreadId: botId,
          taskId,
          recipeId: revRecipe.id,
          occurrenceId: "occ-after-edit-1",
          executor: emptyExec,
          runtimeParams: { env: "prod" },
        });
        expect(afterPromptEdit.decision).toBe("fallback_llm");

        // Explicit definition-change invalidation disables the stale binding.
        yield* invalidatePreCheckBindingsForDefinitionChange(sql, taskId);
        const disabledBinding = yield* getRoutinePreCheckBinding(sql, taskId);
        expect(disabledBinding?.enabled).toBe(false);

        // Concurrent baseline snapshot hash advance during evaluation must fail closed at skip commit.
        const taskRace = ScheduledTaskId.make("scheduled-task:r2-race");
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            last_run_status, run_count, created_by, creation_source, created_at, updated_at
          ) VALUES (
            ${taskRace}, 'Race Watch', 'Check status.', 1, 'proj-alpha',
            '{"type":"interval","everyMs":3600000}', 'new_thread',
            '{"type":"root"}', '{"instanceId":"codex","model":"gpt-5"}',
            'full-access', 'default', 'idle', 0, 'user', 'server', ${nowIso}, ${nowIso}
          )
        `;
        yield* sql`
          INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
          VALUES (${taskRace}, ${botId}, NULL, 0, 0)
        `;
        const raceRecipe = yield* proposeRecipe(sql, {
          botThreadId: botId,
          name: "Race Digest Check",
          description: "Tests concurrent baseline digest advance during skip commit.",
          spec: {
            version: 2,
            steps: [{ id: "snap", kind: "project_snapshot" }],
            preCheck: { skipWhen: { kind: "digest_unchanged", stepIds: ["snap"] } },
          },
        });
        const snapPayload = {
          openWeaknesses: [],
          activeExperiments: [],
          todayUsdCost: 0,
          cacheHitRate: 0,
        };
        const plainExec: RecipeStepExecutor = {
          executeStep: () => Effect.succeed(snapPayload),
        };
        yield* testRecipe(sql, {
          botThreadId: botId,
          recipeId: raceRecipe.id,
          executor: plainExec,
        });
        for (let i = 0; i < 5; i += 1) {
          yield* recordShadowComparison(sql, {
            botThreadId: botId,
            recipeId: raceRecipe.id,
            taskId: taskRace,
            occurrenceId: `race-shd-${i}`,
            predictedDecision: i === 0 ? "run_llm" : "skip",
            actualOutcome: i === 0 ? "actionable" : "nothing_to_report",
          });
        }
        yield* adoptAndBindRoutinePreCheckForBot(sql, {
          botThreadId: botId,
          taskId: taskRace,
          recipeId: raceRecipe.id,
        });

        // Tick 1 establishes and settles baseline hash H1.
        const r1 = yield* evaluateRoutinePreCheckRecipe(sql, {
          botThreadId: botId,
          taskId: taskRace,
          recipeId: raceRecipe.id,
          occurrenceId: "race-occ-1",
          executor: plainExec,
        });
        expect(r1.decision).toBe("run_llm");
        yield* settleRoutinePreCheckSnapshot(sql, {
          taskId: taskRace,
          occurrenceId: "race-occ-1",
          resultKind: "nothing",
          settledAt: nowIso,
        });

        // Tick 2: during evaluation, simulate a concurrent settlement advancing last_snapshot_hash
        // to a different digest while keeping baseline_recipe_version and baseline_params_hash equal!
        const racyExec: RecipeStepExecutor = {
          executeStep: () =>
            sql`
              UPDATE nuko_rsi_routine_precheck_bindings
              SET last_snapshot_hash = 'concurrent-advanced-hash-h2'
              WHERE task_id = ${taskRace}
            `.pipe(
              Effect.mapError((err) => new NukoRsiError({ message: err.message })),
              Effect.as(snapPayload),
            ),
        };
        const r2 = yield* evaluateRoutinePreCheckRecipe(sql, {
          botThreadId: botId,
          taskId: taskRace,
          recipeId: raceRecipe.id,
          occurrenceId: "race-occ-2",
          executor: racyExec,
        });
        expect(r2.decision).toBe("fallback_llm");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "keeps personal email addresses, phone numbers, and personal identifiers out of harvested traces and induced recipe literals",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        // 1) Direct trace induction: repeated identical queries containing PII must NEVER persist
        // raw email, phone, or SSN literals inside candidate.spec, name, or description.
        const piiTraces: ReadonlyArray<RoutineExecutionTrace> = Array.from(
          { length: 6 },
          (_, i) => ({
            botThreadId: BOT_A,
            taskId: "scheduled-task:pii-email-check",
            routineTitle: "Check inbox for alice.smith@example.com",
            occurrenceId: `pii-occ-${i}`,
            outcome: i === 0 ? "actionable" : "nothing_to_report",
            createdAt: `2026-12-09T0${i}:00:00.000Z`,
            toolCalls: [
              {
                toolName: "knowledge_search",
                params: { query: "status for alice.smith@example.com or +1-555-234-5678" },
                ok: true,
              },
            ],
          }),
        );
        const induced = induceCandidateRecipesFromTraces(piiTraces);
        expect(induced).toHaveLength(1);
        const candidate = induced[0]!;
        const serialized = JSON.stringify(candidate);
        expect(serialized).not.toContain("alice.smith@example.com");
        expect(serialized).not.toContain("555-234-5678");
        expect(candidate.parameterNames).toContain("query");
        expect(candidate.spec.steps[0]?.params?.["query"]).toBe("{{param.query}}");

        // 2) Trace harvesting from SQLite: PII in dynamic_tool payload or routine title must be
        // withheld during harvest and never leaked or baked into induced recipes.
        const piiTask = ScheduledTaskId.make("scheduled-task:pii-harvest");
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            last_run_status, run_count, created_by, creation_source, created_at, updated_at
          ) VALUES (
            ${piiTask}, 'Check VIP bob@private-domain.org', 'Check messages.', 1, 'proj-1',
            '{"type":"interval","everyMs":3600000}', 'new_thread',
            '{"type":"root"}', '{"instanceId":"codex","model":"gpt-5"}',
            'full-access', 'default', 'idle', 5, 'user', 'server', ${nowIso}, ${nowIso}
          )
        `;
        yield* sql`
          INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
          VALUES (${piiTask}, ${BOT_A}, NULL, 0, 0)
        `;
        for (let i = 0; i < 5; i += 1) {
          const thId = `th-pii-${i}`;
          yield* sql`
            INSERT INTO nuko_routine_runs (
              occurrence_id, task_id, thread_id, state, started_at, settled_at, result_kind
            ) VALUES (${`occ-pii-${i}`}, ${piiTask}, ${thId}, 'settled', ${nowIso}, ${nowIso}, 'nothing')
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
            ) VALUES (
              ${`ti-pii-${i}`}, ${thId}, 1, 'dynamic_tool', 'completed', ${nowIso},
              '{"toolName":"knowledge_search","arguments":{"query":"tickets for bob@private-domain.org ssn 123-45-6789"}}'
            )
          `;
        }
        const harvested = yield* harvestRoutineExecutionTraces(sql, { botThreadId: BOT_A });
        const harvestedJson = JSON.stringify(harvested);
        expect(harvestedJson).not.toContain("bob@private-domain.org");
        expect(harvestedJson).not.toContain("123-45-6789");
        expect(induceCandidateRecipesFromTraces(harvested)).toHaveLength(0);

        // 3) Trailing sentence punctuation after an email address must still trigger PII detection.
        expect(containsPii("Check notes for alice@example.com.")).toBe(true);
        expect(containsPii("Reach out to alice@example.com.")).toBe(true);
        const punctuatedTraces: ReadonlyArray<RoutineExecutionTrace> = Array.from(
          { length: 6 },
          (_, i) => ({
            botThreadId: BOT_A,
            taskId: "scheduled-task:pii-email-period",
            routineTitle: "Check notes for alice@example.com.",
            occurrenceId: `pii-period-occ-${i}`,
            outcome: i === 0 ? "actionable" : "nothing_to_report",
            createdAt: `2026-12-09T1${i}:00:00.000Z`,
            toolCalls: [
              {
                toolName: "knowledge_search",
                params: { query: "Check notes for alice@example.com." },
                ok: true,
              },
            ],
          }),
        );
        const punctuatedInduced = induceCandidateRecipesFromTraces(punctuatedTraces);
        expect(punctuatedInduced).toHaveLength(1);
        const punctuatedCandidate = punctuatedInduced[0]!;
        const punctuatedSerialized = JSON.stringify(punctuatedCandidate);
        expect(punctuatedSerialized).not.toContain("alice@example.com");
        expect(punctuatedCandidate.name).not.toContain("alice@example.com");
        expect(punctuatedCandidate.description).not.toContain("alice@example.com");
        expect(punctuatedCandidate.parameterNames).toContain("query");
        expect(punctuatedCandidate.spec.steps[0]?.params?.["query"]).toBe("{{param.query}}");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "re-evaluates shadow runs on occurrence result replacement and immediately revokes recipes when a 5th skip becomes attention",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        const world = makeRoutineWorld();
        const projectId = ProjectId.make("proj-replace-shadow");
        const botId = ThreadId.make("bot-replace-shadow");
        world.addThread(botId, {
          title: "Replace Shadow Bot",
          projectId,
          botConfig: { enabled: true, muteChildren: false, projects: [] },
        });

        const taskId = ScheduledTaskId.make("scheduled-task:shadow-replace");
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            last_run_status, run_count, created_by, creation_source, created_at, updated_at
          ) VALUES (
            ${taskId}, 'Queue Poll', 'Check queue for alerts.', 1, ${projectId},
            '{"type":"interval","everyMs":3600000}', 'new_thread',
            '{"type":"root"}', '{"instanceId":"codex","model":"gpt-5"}',
            'full-access', 'default', 'idle', 0, 'user', 'server', ${nowIso}, ${nowIso}
          )
        `;
        yield* sql`
          INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
          VALUES (${taskId}, ${botId}, NULL, 0, 0)
        `;

        const candidate = yield* proposeRecipe(sql, {
          botThreadId: botId,
          name: "Replacement Shadow Recipe",
          description: "Checks queue digest.",
          spec: {
            version: 2,
            steps: [{ id: "q", kind: "knowledge_search", params: { query: "alerts" } }],
            preCheck: { skipWhen: { kind: "digest_unchanged", stepIds: ["q"] } },
          },
        });
        const shadowExec: RecipeStepExecutor = {
          executeStep: () => Effect.succeed({ alerts: [] }),
        };
        const testRes = yield* testRecipe(sql, {
          botThreadId: botId,
          recipeId: candidate.id,
          executor: shadowExec,
        });
        expect(testRes.passed).toBe(true);

        yield* registerRoutinePreCheckShadowWatchForBot(sql, {
          botThreadId: botId,
          taskId,
          recipeId: candidate.id,
        });

        const launchLayer = routineLaunches.pipe(
          Layer.provide(
            Layer.mergeAll(
              world.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
              Layer.succeed(SqlClient.SqlClient, sql),
              Layer.succeed(RoutinePreCheckExecutor, shadowExec),
            ),
          ),
        );

        const runAndSettle = (occId: string, resultKind: "nothing" | "attention") =>
          Effect.gen(function* () {
            yield* ThreadLaunchService.ThreadLaunchService.use((svc) =>
              svc.launch({
                commandId: CommandId.make(occId),
                projectId,
                title: "Queue Poll",
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
                runtimeMode: "full-access",
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                createdBy: "agent",
                creationSource: "server",
                initialMessage: {
                  messageId: MessageId.make(`msg-${occId}`),
                  text: "Check queue for alerts.",
                  scheduledTaskId: taskId,
                  attachments: [],
                },
              }),
            ).pipe(Effect.provide(launchLayer));
            const occ = yield* findOccurrence(sql, occId);
            expect(occ).not.toBeNull();
            yield* settleOccurrence(sql, occ!, {
              runOrdinal: 1,
              kind: resultKind,
              text: resultKind === "nothing" ? "NOTHING TO REPORT" : "Actionable alert",
              at: DateTime.formatIso(yield* DateTime.now),
              wakeText: null,
              wakeSummary: null,
            });
            return occ!;
          });

        // 5 matching runs: run 0 establishes baseline (run_llm -> attention), runs 1..4 match skip -> nothing.
        let fifthOcc = yield* runAndSettle(`scheduled-task:${taskId}:rep-0`, "attention");
        for (let i = 1; i < 5; i += 1) {
          fifthOcc = yield* runAndSettle(`scheduled-task:${taskId}:rep-${i}`, "nothing");
        }

        const evalBeforeReplace = yield* evaluateShadowPromotion(sql, {
          botThreadId: botId,
          recipeId: candidate.id,
          taskId,
        });
        expect(evalBeforeReplace.state).toBe("promotion_ready");
        expect(evalBeforeReplace.canPromote).toBe(true);

        const recipeBefore = yield* sql<{
          readonly status: string;
          readonly last_outcome: string | null;
        }>`SELECT status, last_outcome FROM nuko_rsi_recipes WHERE id = ${candidate.id}`;
        expect(recipeBefore[0]).toMatchObject({
          status: "tested",
          last_outcome: "promotion_ready",
        });

        // Delegated report replaces the 5th run from `nothing` to `attention` (runOrdinal: 2).
        const fifthNow = yield* findOccurrence(sql, fifthOcc.occurrenceId);
        expect(fifthNow).not.toBeNull();
        const replaced = yield* settleOccurrence(sql, fifthNow!, {
          runOrdinal: 2,
          kind: "attention",
          text: "Delegated report found urgent alert.",
          at: DateTime.formatIso(yield* DateTime.now),
          wakeText: "Urgent alert found.",
          wakeSummary: "Urgent alert found.",
        });
        expect(replaced.settled).toBe(true);

        // Shadow run row must be updated to false_suppression = 1.
        const shadowRow = yield* sql<{
          readonly predicted_decision: string;
          readonly actual_outcome: string;
          readonly exact_match: number;
          readonly false_suppression: number;
        }>`
          SELECT predicted_decision, actual_outcome, exact_match, false_suppression
          FROM nuko_rsi_recipe_shadow_runs
          WHERE occurrence_id = ${fifthOcc.occurrenceId} AND recipe_id = ${candidate.id}
        `;
        expect(shadowRow[0]).toMatchObject({
          predicted_decision: "skip",
          actual_outcome: "actionable",
          exact_match: 0,
          false_suppression: 1,
        });

        // Recipe is immediately shadow_rejected (no longer promotion_ready), watch disabled,
        // and cannot be adopted or bound.
        const recipeAfter = yield* sql<{
          readonly status: string;
          readonly last_outcome: string | null;
          readonly shadow_rejected_version: number | null;
        }>`
          SELECT status, last_outcome, shadow_rejected_version
          FROM nuko_rsi_recipes
          WHERE id = ${candidate.id}
        `;
        expect(recipeAfter[0]).toMatchObject({
          status: "draft",
          last_outcome: "shadow_rejected",
          shadow_rejected_version: 1,
        });

        const evalAfterReplace = yield* evaluateShadowPromotion(sql, {
          botThreadId: botId,
          recipeId: candidate.id,
          taskId,
        });
        expect(evalAfterReplace.state).toBe("rejected");
        expect(evalAfterReplace.canPromote).toBe(false);
        expect(evalAfterReplace.falseSuppressions).toBe(1);

        const watchAfter = yield* sql<{ readonly enabled: number }>`
          SELECT enabled FROM nuko_rsi_routine_precheck_shadow_watches
          WHERE task_id = ${taskId} AND recipe_id = ${candidate.id}
        `;
        expect(watchAfter[0]?.enabled).toBe(0);

        const adoptExit = yield* Effect.exit(
          adoptRecipe(sql, {
            botThreadId: botId,
            recipeId: candidate.id,
            taskId,
          }),
        );
        expect(adoptExit._tag).toBe("Failure");

        const adoptAndBindExit = yield* Effect.exit(
          adoptAndBindRoutinePreCheckForBot(sql, {
            botThreadId: botId,
            taskId,
            recipeId: candidate.id,
          }),
        );
        expect(adoptAndBindExit._tag).toBe("Failure");

        const bindExit = yield* Effect.exit(
          bindRoutinePreCheckForBot(sql, {
            botThreadId: botId,
            taskId,
            recipeId: candidate.id,
          }),
        );
        expect(bindExit._tag).toBe("Failure");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "never credits shadow runs or suppresses launches when the routine DB prompt was edited between dispatch and launch",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        yield* ensureRoutineTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        const world = makeRoutineWorld();
        const projectId = ProjectId.make("proj-dispatch-race");
        const botId = ThreadId.make("bot-dispatch-race");
        world.addThread(botId, {
          title: "Dispatch Race Bot",
          projectId,
          botConfig: { enabled: true, muteChildren: false, projects: [] },
        });

        const taskId = ScheduledTaskId.make("scheduled-task:dispatch-race");
        const oldPrompt = "Check CI queue.";
        const newPrompt = "Check CI queue AND billing alerts.";

        // Routine initially had oldPrompt at dispatch time, then was edited in DB to newPrompt
        // before RoutineLaunch.prepare executes.
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, project_id, schedule_json, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            last_run_status, run_count, created_by, creation_source, created_at, updated_at
          ) VALUES (
            ${taskId}, 'CI Watch', ${newPrompt}, 1, ${projectId},
            '{"type":"interval","everyMs":3600000}', 'new_thread',
            '{"type":"root"}', '{"instanceId":"codex","model":"gpt-5"}',
            'full-access', 'default', 'idle', 0, 'user', 'server', ${nowIso}, ${nowIso}
          )
        `;
        yield* sql`
          INSERT INTO nuko_routines (task_id, bot_thread_id, kind, own_model, consecutive_failures)
          VALUES (${taskId}, ${botId}, NULL, 0, 0)
        `;

        const newDefHash = yield* readRoutineDefinitionHash(sql, taskId);
        const exec: RecipeStepExecutor = {
          executeStep: () => Effect.succeed({ ok: true }),
        };

        // 1) Active pre-check binding keyed to NEW DB definition with an established baseline
        //    that would otherwise skip any matching launch.
        const boundRecipe = yield* proposeRecipe(sql, {
          botThreadId: botId,
          name: "New-Def Bound Recipe",
          description: "Adopted for newPrompt.",
          spec: {
            version: 2,
            steps: [{ id: "s1", kind: "knowledge_search", params: { query: "ci-billing" } }],
            preCheck: { skipWhen: { kind: "digest_unchanged", stepIds: ["s1"] } },
          },
        });
        yield* testRecipe(sql, { botThreadId: botId, recipeId: boundRecipe.id, executor: exec });
        for (let i = 0; i < 5; i += 1) {
          yield* recordShadowComparison(sql, {
            botThreadId: botId,
            recipeId: boundRecipe.id,
            taskId,
            routineDefinitionHash: newDefHash,
            occurrenceId: `new-def-shd-${i}`,
            predictedDecision: i === 0 ? "run_llm" : "skip",
            actualOutcome: i === 0 ? "actionable" : "nothing_to_report",
          });
        }
        yield* adoptAndBindRoutinePreCheckForBot(sql, {
          botThreadId: botId,
          taskId,
          recipeId: boundRecipe.id,
        });

        // Establish a matching baseline snapshot on the binding for newPrompt so a launch
        // matching newPrompt WOULD skip.
        const launchLayer = routineLaunches.pipe(
          Layer.provide(
            Layer.mergeAll(
              world.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
              Layer.succeed(SqlClient.SqlClient, sql),
              Layer.succeed(RoutinePreCheckExecutor, exec),
            ),
          ),
        );

        const baselineOccId = `scheduled-task:${taskId}:new-baseline`;
        const baseLaunch = yield* ThreadLaunchService.ThreadLaunchService.use((svc) =>
          svc.launch({
            commandId: CommandId.make(baselineOccId),
            projectId,
            title: "CI Watch",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "agent",
            creationSource: "server",
            initialMessage: {
              messageId: MessageId.make("msg-new-baseline"),
              text: newPrompt,
              scheduledTaskId: taskId,
              attachments: [],
            },
          }),
        ).pipe(Effect.provide(launchLayer), Effect.exit);
        expect(baseLaunch._tag).toBe("Success");
        const baseOcc = yield* findOccurrence(sql, baselineOccId);
        yield* settleOccurrence(sql, baseOcc!, {
          runOrdinal: 1,
          kind: "nothing",
          text: "NOTHING TO REPORT",
          at: DateTime.formatIso(yield* DateTime.now),
          wakeText: null,
          wakeSummary: null,
        });

        // 2) Also register a shadow watch keyed to the NEW DB definition.
        const watchedRecipe = yield* proposeRecipe(sql, {
          botThreadId: botId,
          name: "New-Def Watched Recipe",
          description: "Shadow watch for newPrompt.",
          spec: {
            version: 2,
            steps: [{ id: "s1", kind: "knowledge_search", params: { query: "ci-billing-watch" } }],
            preCheck: { skipWhen: { kind: "digest_unchanged", stepIds: ["s1"] } },
          },
        });
        yield* testRecipe(sql, { botThreadId: botId, recipeId: watchedRecipe.id, executor: exec });
        yield* registerRoutinePreCheckShadowWatchForBot(sql, {
          botThreadId: botId,
          taskId,
          recipeId: watchedRecipe.id,
        });

        // Now launch the stale dispatched occurrence carrying oldPrompt!
        // It MUST fail closed to launching the LLM (NEVER suppressed by newPrompt's binding)
        // and MUST NOT record any shadow prediction under newDefHash.
        const staleOccId = `scheduled-task:${taskId}:stale-old-prompt`;
        const launchedBefore = world.launched.length;
        const staleLaunch = yield* ThreadLaunchService.ThreadLaunchService.use((svc) =>
          svc.launch({
            commandId: CommandId.make(staleOccId),
            projectId,
            title: "CI Watch",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "agent",
            creationSource: "server",
            initialMessage: {
              messageId: MessageId.make("msg-stale-old-prompt"),
              text: oldPrompt,
              scheduledTaskId: taskId,
              attachments: [],
            },
          }),
        ).pipe(Effect.provide(launchLayer), Effect.exit);

        expect(staleLaunch._tag).toBe("Success");
        expect(world.launched.length).toBe(launchedBefore + 1);

        const pendingShadowRows = yield* sql<{ readonly occurrence_id: string }>`
          SELECT occurrence_id FROM nuko_rsi_routine_precheck_shadow_pending
          WHERE occurrence_id = ${staleOccId}
        `;
        expect(pendingShadowRows).toHaveLength(0);

        const staleOcc = yield* findOccurrence(sql, staleOccId);
        expect(staleOcc?.state).toBe("running");
        yield* settleOccurrence(sql, staleOcc!, {
          runOrdinal: 1,
          kind: "nothing",
          text: "NOTHING TO REPORT",
          at: DateTime.formatIso(yield* DateTime.now),
          wakeText: null,
          wakeSummary: null,
        });

        const creditedShadowRows = yield* sql<{ readonly occurrence_id: string }>`
          SELECT occurrence_id FROM nuko_rsi_recipe_shadow_runs
          WHERE occurrence_id = ${staleOccId}
        `;
        expect(creditedShadowRows).toHaveLength(0);

        // Contrast: a launch carrying the matching newPrompt IS suppressed by the binding.
        const freshOccId = `scheduled-task:${taskId}:fresh-new-prompt`;
        const freshLaunch = yield* ThreadLaunchService.ThreadLaunchService.use((svc) =>
          svc.launch({
            commandId: CommandId.make(freshOccId),
            projectId,
            title: "CI Watch",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "agent",
            creationSource: "server",
            initialMessage: {
              messageId: MessageId.make("msg-fresh-new-prompt"),
              text: newPrompt,
              scheduledTaskId: taskId,
              attachments: [],
            },
          }),
        ).pipe(Effect.provide(launchLayer), Effect.exit);
        expect(freshLaunch._tag).toBe("Failure");
        const freshOcc = yield* findOccurrence(sql, freshOccId);
        expect(freshOcc?.state).toBe("skipped");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "uncaps project_snapshot weaknesses and experiments so mutating the 9th open weakness changes the digest",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const botId = ThreadId.make("bot-snapshot-uncapped");
        const world = makeRoutineWorld();
        const projections = yield* ProjectionStore.ProjectionStoreV2.pipe(
          Effect.provide(world.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)))),
        );
        const readOnlyExec = makeReadOnlySqlPreCheckExecutor(sql, projections);

        // Insert 9 open weaknesses so the 9th falls past the old slice(0, 8) cap.
        for (let i = 1; i <= 9; i += 1) {
          yield* sql`
            INSERT INTO nuko_rsi_weaknesses (
              id, bot_thread_id, domain, source, title, evidence, fingerprint,
              frequency, severity, priority_score, failure_count, status,
              created_at, updated_at
            ) VALUES (
              ${`wk-${i}`}, ${botId}, 'efficiency', 'telemetry', ${`Weakness #${i}`}, 'evidence',
              ${`fp-${i}`}, 1, 0.5, ${100 - i}, 0, 'open', ${nowIso}, ${nowIso}
            )
          `;
        }

        const snapSpec = {
          version: 2 as const,
          steps: [{ id: "snap", kind: "project_snapshot" as const }],
          preCheck: { skipWhen: { kind: "digest_unchanged" as const, stepIds: ["snap"] } },
        };

        const rawBefore = (yield* readOnlyExec.executeStep(botId, snapSpec.steps[0]!)) as {
          readonly openWeaknesses: ReadonlyArray<{ readonly id: string; readonly title: string }>;
        };
        expect(rawBefore.openWeaknesses).toHaveLength(9);

        const eval1 = yield* evaluateRecipePreCheckSnapshot({
          botThreadId: botId,
          spec: snapSpec,
          executor: readOnlyExec,
          previousStepHashes: null,
        });
        expect(eval1.decision).toBe("run_llm");
        if (eval1.decision !== "run_llm") return;

        // Unchanged state skips against eval1.stepHashes.
        const evalUnchanged = yield* evaluateRecipePreCheckSnapshot({
          botThreadId: botId,
          spec: snapSpec,
          executor: readOnlyExec,
          previousStepHashes: eval1.stepHashes,
        });
        expect(evalUnchanged.decision).toBe("skip");

        // Mutate the 9th open weakness -> digest MUST change and decision MUST be run_llm.
        yield* sql`
          UPDATE nuko_rsi_weaknesses
          SET title = 'Weakness #9 escalated'
          WHERE id = 'wk-9'
        `;
        const evalAfterMutation = yield* evaluateRecipePreCheckSnapshot({
          botThreadId: botId,
          spec: snapSpec,
          executor: readOnlyExec,
          previousStepHashes: eval1.stepHashes,
        });
        expect(evalAfterMutation.decision).toBe("run_llm");
        if (evalAfterMutation.decision === "run_llm") {
          expect(evalAfterMutation.snapshotHash).not.toBe(eval1.snapshotHash);
        }
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
