// oxlint-disable-next-line effecttsgo/node-builtin-import -- Creates temp fixture for usage-model-rates.json mtime cache test.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds temp fixture path.
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { NukoRsiError } from "@t3tools/contracts/nuko/rsi";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";

import { resolveAdaptiveInferencePolicy } from "../inferenceRouter.ts";
import { runRsiSuiteEvaluation } from "../rsi/evaluator.ts";
import {
  adoptRecipe,
  invalidateRecipe,
  proposeRecipe,
  rollbackRecipe,
  runAdHocRecipeBatch,
  runRecipe,
  testRecipe,
  validateRecipeSpec,
  type RecipeStepExecutor,
} from "../rsi/recipes.ts";
import * as RsiService from "../rsi/RsiService.ts";
import {
  ensureRsiTables,
  listWeaknesses,
  readTelemetrySummary,
  recordAvoidedWorkRow,
  subscribeAvoidedWorkRecorded,
} from "../rsi/store.ts";
import {
  classifyTelemetryTriggerKind,
  estimateTurnPricing,
  loadCachedUsageRateTable,
  normalizeTurnUsageForTelemetry,
  recordTurnTelemetryAndDetectWeaknesses,
} from "../rsi/telemetry.ts";

const botA = ThreadId.make("bot-eff-pr3-a");
const botB = ThreadId.make("bot-eff-pr3-b");
const claudeSelection = {
  instanceId: ProviderInstanceId.make("claude-1"),
  model: "claude-opus-5-5",
};
const codexSelection = {
  instanceId: ProviderInstanceId.make("codex-1"),
  model: "gpt-6.2-sol",
};
const claudeAdvertisedOptions: ReadonlyArray<ProviderOptionDescriptor> = [
  {
    id: "effort",
    label: "Effort",
    type: "select",
    role: "reasoning",
    options: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ],
  },
];
const codexAdvertisedOptions: ReadonlyArray<ProviderOptionDescriptor> = [
  {
    id: "reasoningEffort",
    label: "Reasoning effort",
    type: "select",
    role: "reasoning",
    options: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ],
  },
];

describe("PR 3 deterministic recipes, adaptive routing, telemetry, and observability", () => {
  it.effect(
    "runs versioned deterministic recipes with projection, secret masking, diff-only output, rollback, invalidation, and ad-hoc batch",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);

        let stepState = {
          notes: ["deploy-checklist.md", "runbook.md"],
          secretLine: "token=ghp_abcdefghijklmnop1234567890",
          alerts: ["disk ok", "cert valid 60d"],
        };

        const executor: RecipeStepExecutor = {
          executeStep: (_botId, step) =>
            Effect.sync(() => {
              if (step.id === "mem") {
                return { notes: stepState.notes, extra: stepState.secretLine };
              }
              return { alerts: stepState.alerts };
            }),
        };

        // Unsafe / unknown step kinds, reserved step IDs, invalid file_read params, unknown expectedStepIds,
        // and reserved projection keys are rejected up front.
        expect(
          validateRecipeSpec({ steps: [{ id: "bad", kind: "shell", params: { cmd: "rm -rf /" } }] })
            .ok,
        ).toBe(false);
        expect(
          validateRecipeSpec({ steps: [{ id: "constructor", kind: "bot_memory_read" }] }).ok,
        ).toBe(false);
        expect(
          validateRecipeSpec({
            steps: [
              { id: "bigread", kind: "file_read", params: { path: "/tmp/a.txt", limit: 999_999 } },
            ],
          }).ok,
        ).toBe(false);
        expect(
          validateRecipeSpec({
            steps: [{ id: "relpath", kind: "file_read", params: { path: "relative/file.txt" } }],
          }).ok,
        ).toBe(false);
        expect(
          validateRecipeSpec({
            steps: [
              {
                id: "conflict",
                kind: "file_read",
                params: { path: "/tmp/a.txt", offset: 0, tailBytes: 100 },
              },
            ],
          }).ok,
        ).toBe(false);
        expect(
          validateRecipeSpec({
            steps: [{ id: "ok", kind: "bot_memory_read" }],
            expectedStepIds: ["typo_id"],
          }).ok,
        ).toBe(false);
        expect(
          validateRecipeSpec({
            steps: [{ id: "proto", kind: "bot_memory_read", project: ["__proto__.polluted"] }],
          }).ok,
        ).toBe(false);

        // Note: `toString` is an inherited Object.prototype key and not included in expectedStepIds projection.
        const draft = yield* proposeRecipe(sql, {
          botThreadId: botA,
          name: "Daily Ops Diff",
          description: "Check notes & alerts outside LLM context and emit only changes.",
          spec: {
            steps: [
              { id: "mem", kind: "bot_memory_read", project: ["notes", "extra"] },
              { id: "alerts", kind: "project_snapshot", filterContains: "cert" },
            ],
            expectedStepIds: ["mem", "alerts"],
          },
        });
        expect(draft.status).toBe("draft");
        expect(draft.version).toBe(1);

        // Normal runs reject unadopted drafts, and adopting before testing is refused.
        const runDraft = yield* Effect.exit(
          runRecipe(sql, { botThreadId: botA, recipeId: draft.id, executor }),
        );
        expect(runDraft._tag).toBe("Failure");
        const adoptBeforeTest = yield* Effect.exit(
          adoptRecipe(sql, { botThreadId: botA, recipeId: draft.id }),
        );
        expect(adoptBeforeTest._tag).toBe("Failure");

        const tested = yield* testRecipe(sql, {
          botThreadId: botA,
          recipeId: draft.id,
          executor,
        });
        expect(tested.passed).toBe(true);
        expect(tested.status).toBe("tested");
        // Fail-closed secret masking applied inside recipe step output; inherited Object.prototype keys ignored.
        expect(JSON.stringify(tested.results)).not.toContain("ghp_abcdefghijklmnop1234567890");
        expect(
          Object.prototype.hasOwnProperty.call(
            tested.results["mem"] as Record<string, unknown>,
            "toString",
          ),
        ).toBe(false);

        const adopted = yield* adoptRecipe(sql, { botThreadId: botA, recipeId: draft.id });
        expect(adopted.status).toBe("adopted");

        // Run 1: baseline snapshot establishes hash and returns full delta.
        const run1 = yield* runRecipe(sql, { botThreadId: botA, recipeId: draft.id, executor });
        expect(run1.unchanged).toBe(false);
        expect(run1.changedStepIds).toEqual(["mem", "alerts"]);

        // Run 2: identical state returns unchanged: true with 0 delta payload and logs estimated avoided-work!
        const run2 = yield* runRecipe(sql, { botThreadId: botA, recipeId: draft.id, executor });
        expect(run2.unchanged).toBe(true);
        expect(run2.delta).toBeUndefined();
        expect(run2.estimatedTokensSaved).toBeGreaterThan(0);

        const telAfterUnchanged = yield* readTelemetrySummary(sql, botA, 168);
        expect(telAfterUnchanged.avoidedWork?.totalEvents).toBe(1);
        expect(telAfterUnchanged.avoidedWork?.measuredTokensSaved).toBe(0);
        expect(telAfterUnchanged.avoidedWork?.estimatedTokensSaved).toBe(run2.estimatedTokensSaved);

        // Run 3: only `alerts` changed -> `mem` omitted from delta!
        stepState = { ...stepState, alerts: ["disk ok", "cert expires in 5d"] };
        const run3 = yield* runRecipe(sql, { botThreadId: botA, recipeId: draft.id, executor });
        expect(run3.unchanged).toBe(false);
        expect(run3.changedStepIds).toEqual(["alerts"]);
        expect(run3.unchangedStepIds).toEqual(["mem"]);
        expect(run3.delta).toEqual({ alerts: { alerts: ["cert expires in 5d"] } });

        // S1: Same-length change beyond preview cap MUST NOT return unchanged: true.
        let longBody = `${"a".repeat(300)}TAIL_V1`;
        const longExecutor: RecipeStepExecutor = {
          executeStep: () => Effect.sync(() => ({ text: longBody })),
        };
        const longRecipe = yield* proposeRecipe(sql, {
          botThreadId: botA,
          name: "Long Runbook",
          description: "Tests full-content hashing beyond clipped preview.",
          spec: { steps: [{ id: "doc", kind: "bot_memory_read", maxChars: 120 }] },
        });
        yield* testRecipe(sql, {
          botThreadId: botA,
          recipeId: longRecipe.id,
          executor: longExecutor,
        });
        yield* adoptRecipe(sql, { botThreadId: botA, recipeId: longRecipe.id });
        const longRun1 = yield* runRecipe(sql, {
          botThreadId: botA,
          recipeId: longRecipe.id,
          executor: longExecutor,
        });
        expect(longRun1.unchanged).toBe(false);
        longBody = `${"a".repeat(300)}TAIL_V2`;
        const longRun2 = yield* runRecipe(sql, {
          botThreadId: botA,
          recipeId: longRecipe.id,
          executor: longExecutor,
        });
        expect(longRun2.unchanged).toBe(false);
        expect(longRun2.changedStepIds).toEqual(["doc"]);

        // R2-1: Concurrent runRecipe with stale baseline must fail instead of overwriting a newer snapshot.
        const slowStarted = yield* Deferred.make<void>();
        const slowRelease = yield* Deferred.make<void>();
        const slowRunFiber = yield* Effect.forkChild(
          runRecipe(sql, {
            botThreadId: botA,
            recipeId: longRecipe.id,
            executor: {
              executeStep: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(slowStarted, undefined);
                  yield* Deferred.await(slowRelease);
                  return { text: `${"a".repeat(300)}TAIL_STALE` };
                }),
            },
          }),
        );
        yield* Deferred.await(slowStarted);
        longBody = `${"a".repeat(300)}TAIL_NEWER`;
        const fastRun = yield* runRecipe(sql, {
          botThreadId: botA,
          recipeId: longRecipe.id,
          executor: longExecutor,
        });
        expect(fastRun.unchanged).toBe(false);
        yield* Deferred.succeed(slowRelease, undefined);
        const slowExit = yield* Effect.exit(Fiber.join(slowRunFiber));
        expect(slowExit._tag).toBe("Failure");
        // Subsequent run matching TAIL_NEWER sees unchanged: true (newer snapshot was NOT clobbered).
        const verifyNewer = yield* runRecipe(sql, {
          botThreadId: botA,
          recipeId: longRecipe.id,
          executor: longExecutor,
        });
        expect(verifyNewer.unchanged).toBe(true);

        // S2 & S3: Propose v2, rollback to v1, propose v3 without unique-constraint collision;
        // stale concurrent v1 test cannot promote v2; invalidated recipe cannot be adopted.
        const v2 = yield* proposeRecipe(sql, {
          botThreadId: botA,
          recipeId: draft.id,
          name: "Daily Ops Diff v2",
          description: "Narrowed to alerts only.",
          spec: { steps: [{ id: "alerts", kind: "project_snapshot" }] },
        });
        expect(v2.version).toBe(2);
        const rolled = yield* rollbackRecipe(sql, {
          botThreadId: botA,
          recipeId: draft.id,
          targetVersion: 1,
        });
        expect(rolled.version).toBe(1);
        expect(rolled.status).toBe("rolled_back");

        const v3 = yield* proposeRecipe(sql, {
          botThreadId: botA,
          recipeId: draft.id,
          name: "Daily Ops Diff v3",
          description: "Correction after rollback.",
          spec: { steps: [{ id: "alerts", kind: "project_snapshot" }] },
        });
        expect(v3.version).toBe(3);

        // Concurrent test for v3 while v4 is proposed must NOT promote v4 to tested.
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const gatedExecutor: RecipeStepExecutor = {
          executeStep: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              return { alerts: ["ok"] };
            }),
        };
        const testFiber = yield* Effect.forkChild(
          testRecipe(sql, { botThreadId: botA, recipeId: draft.id, executor: gatedExecutor }),
        );
        yield* Deferred.await(started);
        const v4 = yield* proposeRecipe(sql, {
          botThreadId: botA,
          recipeId: draft.id,
          name: "Daily Ops Diff v4",
          description: "Untested edit during v3 test.",
          spec: { steps: [{ id: "alerts", kind: "project_snapshot" }] },
        });
        expect(v4.version).toBe(4);
        expect(v4.status).toBe("draft");
        yield* Deferred.succeed(gate, undefined);
        const staleTestResult = yield* Fiber.join(testFiber);
        expect(staleTestResult.status).toBe("draft");
        expect(staleTestResult.superseded).toBe(true);
        expect(staleTestResult.passed).toBe(false);
        const adoptUntestedV4 = yield* Effect.exit(
          adoptRecipe(sql, { botThreadId: botA, recipeId: draft.id }),
        );
        expect(adoptUntestedV4._tag).toBe("Failure");

        const inv = yield* invalidateRecipe(sql, {
          botThreadId: botA,
          recipeId: draft.id,
          reason: "Replaced by newer check",
        });
        expect(inv.status).toBe("invalidated");
        const adoptInvalidated = yield* Effect.exit(
          adoptRecipe(sql, { botThreadId: botA, recipeId: draft.id }),
        );
        expect(adoptInvalidated._tag).toBe("Failure");
        const runInvalidated = yield* Effect.exit(
          runRecipe(sql, { botThreadId: botA, recipeId: draft.id, executor }),
        );
        expect(runInvalidated._tag).toBe("Failure");

        // S5: Deeply nested secret beyond redaction depth is omitted rather than returned raw.
        const deepSecret = {
          a: { b: { c: { d: { e: { f: { g: "ghp_deepsecret1234567890abcdef" } } } } } },
        };
        const deepBatch = yield* runAdHocRecipeBatch({
          botThreadId: botA,
          steps: [{ id: "deep", kind: "bot_memory_read" }],
          executor: { executeStep: () => Effect.succeed(deepSecret) },
        });
        expect(JSON.stringify(deepBatch.results)).not.toContain("ghp_deepsecret1234567890abcdef");
        expect(JSON.stringify(deepBatch.results)).toContain(
          "omitted: max redaction depth exceeded",
        );

        // R3-3: A broken/typo projection on an expected step must fail dry-run (not pass with {}).
        const brokenProj = yield* proposeRecipe(sql, {
          botThreadId: botA,
          name: "Broken Projection",
          description: "Verifies typo in expected step projection fails dry run.",
          spec: {
            steps: [{ id: "mem", kind: "bot_memory_read", project: ["nonexistent_field"] }],
            expectedStepIds: ["mem"],
          },
        });
        const brokenTest = yield* testRecipe(sql, {
          botThreadId: botA,
          recipeId: brokenProj.id,
          executor,
        });
        expect(brokenTest.passed).toBe(false);
        expect(brokenTest.missingExpected).toContain("mem.nonexistent_field");

        // R3-2: Final serialized step & batch outputs strictly obey 4,000-char step & 12,000-char total caps
        // even when content contains many quotes that expand on JSON escaping.
        const heavyQuoted = `"quote"`.repeat(1_500);
        const heavyBatch = yield* runAdHocRecipeBatch({
          botThreadId: botA,
          steps: Array.from({ length: 8 }, (_, idx) => ({
            id: `s${idx}`,
            kind: "bot_memory_read" as const,
            maxChars: 4_000,
          })),
          executor: { executeStep: () => Effect.succeed({ blob: heavyQuoted }) },
        });
        for (const val of Object.values(heavyBatch.results)) {
          expect(JSON.stringify(val).length).toBeLessThanOrEqual(4_000);
        }
        expect(JSON.stringify(heavyBatch.results).length).toBeLessThanOrEqual(12_000);
        expect(heavyBatch.outputChars).toBe(JSON.stringify(heavyBatch.results).length);

        // R4-3: Array-index typo ("notes.0typo") must fail dry-run instead of parsing as index 0.
        const arrayTypoProj = yield* proposeRecipe(sql, {
          botThreadId: botA,
          name: "Array Typo Projection",
          description: "Verifies malformed array index fails dry-run.",
          spec: {
            steps: [{ id: "mem", kind: "bot_memory_read", project: ["notes.0typo"] }],
            expectedStepIds: ["mem"],
          },
        });
        const arrayTypoTest = yield* testRecipe(sql, {
          botThreadId: botA,
          recipeId: arrayTypoProj.id,
          executor,
        });
        expect(arrayTypoTest.passed).toBe(false);
        expect(arrayTypoTest.missingExpected).toContain("mem.notes.0typo");

        // R4-6: A failed retest demotes a tested recipe and blocks adoption until a later test passes.
        let retestFixturePresent = true;
        const retestExecutor: RecipeStepExecutor = {
          executeStep: () =>
            Effect.succeed(retestFixturePresent ? { ok: true, value: "ready" } : {}),
        };
        const retestRecipe = yield* proposeRecipe(sql, {
          botThreadId: botA,
          name: "Retest Gate",
          description: "Verifies failed retest blocks adoption.",
          spec: {
            steps: [{ id: "check", kind: "bot_memory_read", project: ["value"] }],
            expectedStepIds: ["check"],
          },
        });
        const pass1 = yield* testRecipe(sql, {
          botThreadId: botA,
          recipeId: retestRecipe.id,
          executor: retestExecutor,
        });
        expect(pass1.passed).toBe(true);
        expect(pass1.status).toBe("tested");
        retestFixturePresent = false;
        const fail2 = yield* testRecipe(sql, {
          botThreadId: botA,
          recipeId: retestRecipe.id,
          executor: retestExecutor,
        });
        expect(fail2.passed).toBe(false);
        expect(fail2.status).toBe("draft");
        const adoptAfterFailedRetest = yield* Effect.exit(
          adoptRecipe(sql, { botThreadId: botA, recipeId: retestRecipe.id }),
        );
        expect(adoptAfterFailedRetest._tag).toBe("Failure");
        retestFixturePresent = true;
        const pass3 = yield* testRecipe(sql, {
          botThreadId: botA,
          recipeId: retestRecipe.id,
          executor: retestExecutor,
        });
        expect(pass3.passed).toBe(true);
        expect(pass3.status).toBe("tested");
        const adoptedAfterPass3 = yield* adoptRecipe(sql, {
          botThreadId: botA,
          recipeId: retestRecipe.id,
        });
        expect(adoptedAfterPass3.status).toBe("adopted");

        // R5-1: A retest that fails with an execution error (e.g., deleted input file) records a
        // failed test run, demotes `tested` -> `draft`, and blocks adoption.
        let throwOnRetest = false;
        const errorRetestRecipe = yield* proposeRecipe(sql, {
          botThreadId: botA,
          name: "Error Retest Gate",
          description: "Verifies execution failure during retest blocks adoption.",
          spec: { steps: [{ id: "read", kind: "bot_memory_read" }] },
        });
        const errorPass1 = yield* testRecipe(sql, {
          botThreadId: botA,
          recipeId: errorRetestRecipe.id,
          executor: {
            executeStep: () =>
              throwOnRetest
                ? Effect.fail(new NukoRsiError({ message: "ENOENT: file removed" }))
                : Effect.succeed({ ok: true }),
          },
        });
        expect(errorPass1.passed).toBe(true);
        expect(errorPass1.status).toBe("tested");
        throwOnRetest = true;
        const erroredRetest = yield* Effect.exit(
          testRecipe(sql, {
            botThreadId: botA,
            recipeId: errorRetestRecipe.id,
            executor: {
              executeStep: () => Effect.fail(new NukoRsiError({ message: "ENOENT: file removed" })),
            },
          }),
        );
        expect(erroredRetest._tag).toBe("Failure");
        const adoptAfterErroredRetest = yield* Effect.exit(
          adoptRecipe(sql, { botThreadId: botA, recipeId: errorRetestRecipe.id }),
        );
        expect(adoptAfterErroredRetest._tag).toBe("Failure");

        // R5-5: Linked Windows file_read paths validate on macOS/Linux while relative paths fail.
        const winLinkedSpec = validateRecipeSpec({
          steps: [
            {
              id: "win_log",
              kind: "file_read",
              params: { path: "C:\\Users\\nuko\\logs\\app.log", environmentId: "env-win-1" },
            },
          ],
        });
        expect(winLinkedSpec.ok).toBe(true);
        const relSpec = validateRecipeSpec({
          steps: [{ id: "bad", kind: "file_read", params: { path: "relative/app.log" } }],
        });
        expect(relSpec.ok).toBe(false);

        // R5-6: Projection typos fail dry-run even when `expectedStepIds` is omitted.
        const omittedExpectedTypo = yield* proposeRecipe(sql, {
          botThreadId: botA,
          name: "Omitted Expected Projection Typo",
          description: "Verifies projection typos fail even without expectedStepIds.",
          spec: {
            steps: [{ id: "rows_step", kind: "bot_memory_read", project: ["rows.0typo.text"] }],
          },
        });
        const omittedExpectedTest = yield* testRecipe(sql, {
          botThreadId: botA,
          recipeId: omittedExpectedTypo.id,
          executor: { executeStep: () => Effect.succeed({ rows: [{ text: "hello" }] }) },
        });
        expect(omittedExpectedTest.passed).toBe(false);
        expect(omittedExpectedTest.missingExpected).toContain("rows_step.rows.0typo.text");

        // R6-1: Projection lists exceeding 16 paths must be rejected instead of silently truncated.
        const tooManyProjections = validateRecipeSpec({
          steps: [
            {
              id: "wide",
              kind: "bot_memory_read",
              project: Array.from({ length: 17 }, (_, idx) => `f${idx}`),
            },
          ],
        });
        expect(tooManyProjections.ok).toBe(false);

        // R5-2 & R6-5: All 8 changed steps (6,014 chars each) receive direct non-double-truncated previews within 12,000 chars.
        let eightValues: Record<string, string> = Object.fromEntries(
          Array.from({ length: 8 }, (_, idx) => [`s${idx + 1}`, String(idx + 1).repeat(6_000)]),
        );
        const eightExecutor: RecipeStepExecutor = {
          executeStep: (_bot, step) => Effect.succeed({ body: eightValues[step.id] ?? "" }),
        };
        const eightRecipe = yield* proposeRecipe(sql, {
          botThreadId: botA,
          name: "Eight Step Fair Budget",
          description: "Ensures all 8 changed steps receive direct previews within 12k chars.",
          spec: {
            steps: Array.from({ length: 8 }, (_, idx) => ({
              id: `s${idx + 1}`,
              kind: "bot_memory_read" as const,
              maxChars: 4_000,
            })),
          },
        });
        yield* testRecipe(sql, {
          botThreadId: botA,
          recipeId: eightRecipe.id,
          executor: eightExecutor,
        });
        yield* adoptRecipe(sql, { botThreadId: botA, recipeId: eightRecipe.id });
        const eightRun1 = yield* runRecipe(sql, {
          botThreadId: botA,
          recipeId: eightRecipe.id,
          executor: eightExecutor,
        });
        expect(Object.keys(eightRun1.delta ?? {})).toHaveLength(8);
        expect(JSON.stringify(eightRun1.delta).length).toBeLessThanOrEqual(12_000);
        // R6-5: Previews wrap original serialized data (totalChars > 6000), never double-truncated metadata.
        const firstPreview = eightRun1.delta?.["s1"] as {
          readonly totalChars?: number;
          readonly preview?: string;
        };
        expect(firstPreview?.totalChars).toBeGreaterThan(6_000);
        expect(firstPreview?.preview).not.toContain('"truncated":true');
        // Only s8 changes -> gets its full clipped output (not truncated down to 1/8th!).
        eightValues = { ...eightValues, s8: "z".repeat(3_960) };
        const eightRun2 = yield* runRecipe(sql, {
          botThreadId: botA,
          recipeId: eightRecipe.id,
          executor: eightExecutor,
        });
        expect(eightRun2.changedStepIds).toEqual(["s8"]);
        expect(JSON.stringify(eightRun2.delta)).toContain("zzzz");
        expect(JSON.stringify(eightRun2.delta).length).toBeLessThanOrEqual(12_000);
        // All 8 steps change at once -> ALL 8 present with previews AND <= 12,000 chars.
        eightValues = Object.fromEntries(
          Array.from({ length: 8 }, (_, idx) => [
            `s${idx + 1}`,
            String.fromCharCode(97 + idx).repeat(3_960),
          ]),
        );
        const eightRun3 = yield* runRecipe(sql, {
          botThreadId: botA,
          recipeId: eightRecipe.id,
          executor: eightExecutor,
        });
        expect(eightRun3.changedStepIds).toHaveLength(8);
        expect(Object.keys(eightRun3.delta ?? {})).toHaveLength(8);
        expect(JSON.stringify(eightRun3.delta).length).toBeLessThanOrEqual(12_000);
        // forceFullOutput also returns all 8 steps within 12,000 chars.
        const eightFull = yield* runRecipe(sql, {
          botThreadId: botA,
          recipeId: eightRecipe.id,
          executor: eightExecutor,
          forceFullOutput: true,
        });
        expect(Object.keys(eightFull.delta ?? {})).toHaveLength(8);
        expect(JSON.stringify(eightFull.delta).length).toBeLessThanOrEqual(12_000);

        // R4-1: Atomic INSERT OR IGNORE ... RETURNING id notifies listeners only on actual inserts.
        const avoidedNotifications: Array<ThreadId> = [];
        const unsubscribe = subscribeAvoidedWorkRecorded(sql, (tid) => {
          avoidedNotifications.push(tid);
        });
        try {
          yield* recordAvoidedWorkRow(sql, {
            id: "aw-atomic-dup-test",
            botThreadId: botA,
            kind: "heartbeat_skip",
            estimatedTokensSaved: 1000,
            createdAt: "2026-12-08T16:00:00.000Z",
          });
          yield* recordAvoidedWorkRow(sql, {
            id: "aw-atomic-dup-test",
            botThreadId: botA,
            kind: "heartbeat_skip",
            estimatedTokensSaved: 1000,
            createdAt: "2026-12-08T16:00:00.000Z",
          });
        } finally {
          unsubscribe();
        }
        expect(avoidedNotifications).toEqual([botA]);

        // Ad-hoc batch runs multiple authorized steps in 1 call.
        const batch = yield* runAdHocRecipeBatch({
          botThreadId: botA,
          steps: [
            { id: "mem", kind: "bot_memory_read", project: ["notes"] },
            { id: "alerts", kind: "project_snapshot", filterContains: "cert" },
          ],
          executor,
        });
        expect(batch.stepCount).toBe(2);
        expect(batch.results["mem"]).toEqual({ notes: ["deploy-checklist.md", "runbook.md"] });
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it("applies bounded adaptive reasoning effort only for advertised options while preserving interactive, custom, and escalated runs", () => {
    // Interactive & complex workers ALWAYS keep full configured effort.
    const interactive = resolveAdaptiveInferencePolicy({
      taskKind: "interactive",
      modelSelection: claudeSelection,
      advertisedOptions: claudeAdvertisedOptions,
    });
    expect(interactive.tier).toBe("default");
    expect(interactive.modelSelection).toEqual(claudeSelection);

    const complex = resolveAdaptiveInferencePolicy({
      taskKind: "complex_worker",
      modelSelection: codexSelection,
      advertisedOptions: codexAdvertisedOptions,
    });
    expect(complex.tier).toBe("default");

    // Never guesses options when provider/model options are unavailable or choice is unsupported.
    const unadvertised = resolveAdaptiveInferencePolicy({
      taskKind: "heartbeat",
      modelSelection: claudeSelection,
    });
    expect(unadvertised.tier).toBe("default");
    expect(unadvertised.modelSelection).toEqual(claudeSelection);

    const unsupportedChoice = resolveAdaptiveInferencePolicy({
      taskKind: "heartbeat",
      modelSelection: claudeSelection,
      advertisedOptions: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          role: "reasoning",
          options: [{ id: "high", label: "High" }],
        },
      ],
    });
    expect(unsupportedChoice.tier).toBe("default");
    expect(unsupportedChoice.modelSelection).toEqual(claudeSelection);

    // Clean heartbeat uses low effort; routine/dream use medium effort when advertised.
    const hbClaude = resolveAdaptiveInferencePolicy({
      taskKind: "heartbeat",
      modelSelection: claudeSelection,
      advertisedOptions: claudeAdvertisedOptions,
    });
    expect(hbClaude.tier).toBe("low");
    expect(hbClaude.escalated).toBe(false);
    expect(hbClaude.modelSelection.options).toEqual([{ id: "effort", value: "low" }]);

    const routineCodex = resolveAdaptiveInferencePolicy({
      taskKind: "routine",
      modelSelection: codexSelection,
      advertisedOptions: codexAdvertisedOptions,
    });
    expect(routineCodex.tier).toBe("medium");
    expect(routineCodex.modelSelection.options).toEqual([
      { id: "reasoningEffort", value: "medium" },
    ]);

    // Escalation triggers (prior failure, sensitive, unknownRisk/custom checklist, lowConfidence/Gap) restore full effort.
    const afterFailure = resolveAdaptiveInferencePolicy({
      taskKind: "heartbeat",
      modelSelection: claudeSelection,
      advertisedOptions: claudeAdvertisedOptions,
      priorFailure: true,
    });
    expect(afterFailure.escalated).toBe(true);
    expect(afterFailure.tier).toBe("default");
    expect(afterFailure.modelSelection).toEqual(claudeSelection);

    const customChecklist = resolveAdaptiveInferencePolicy({
      taskKind: "heartbeat",
      modelSelection: claudeSelection,
      advertisedOptions: claudeAdvertisedOptions,
      unknownRisk: true,
    });
    expect(customChecklist.escalated).toBe(true);
    expect(customChecklist.tier).toBe("default");

    const afterGap = resolveAdaptiveInferencePolicy({
      taskKind: "heartbeat",
      modelSelection: claudeSelection,
      advertisedOptions: claudeAdvertisedOptions,
      lowConfidence: true,
    });
    expect(afterGap.escalated).toBe(true);
    expect(afterGap.tier).toBe("default");

    const sensitive = resolveAdaptiveInferencePolicy({
      taskKind: "routine",
      modelSelection: codexSelection,
      advertisedOptions: codexAdvertisedOptions,
      highRiskOrSensitive: true,
    });
    expect(sensitive.escalated).toBe(true);
    expect(sensitive.tier).toBe("default");

    // Explicit user effort override is respected when requested.
    const explicitSelection = {
      ...claudeSelection,
      options: [{ id: "effort", value: "high" }],
    };
    const preserved = resolveAdaptiveInferencePolicy({
      taskKind: "routine",
      modelSelection: explicitSelection,
      advertisedOptions: claudeAdvertisedOptions,
      preserveExplicitEffort: true,
    });
    expect(preserved.tier).toBe("default");
    expect(preserved.modelSelection.options).toEqual([{ id: "effort", value: "high" }]);
  });

  it.effect(
    "loads LiteLLM rate table, computes cache savings, detects efficiency weaknesses, and summarizes fleet efficiency",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nuko-eff-rates-")),
        );
        try {
          // S6: Test production UsageService persisted format ({ fetchedAtMs, document }).
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(tmpDir, "usage-model-rates.json"),
              JSON.stringify({
                fetchedAtMs: 1_765_000_000_000,
                document: {
                  "anthropic/claude-opus-5-5": {
                    input_cost_per_token: 0.000015,
                    output_cost_per_token: 0.000075,
                    cache_read_input_token_cost: 0.0000015,
                    cache_creation_input_token_cost: 0.00001875,
                    input_cost_per_token_above_200k_tokens: 0.00003,
                    output_cost_per_token_above_200k_tokens: 0.0001125,
                    cache_read_input_token_cost_above_200k_tokens: 0.000003,
                    cache_creation_input_token_cost_above_200k_tokens: 0.0000375,
                  },
                },
              }),
            ),
          );
          const table = yield* loadCachedUsageRateTable(tmpDir);
          expect(table).toBeDefined();
          const priced = estimateTurnPricing({
            model: "claude-opus-5-5",
            inputTokens: 100_000,
            cachedTokens: 80_000,
            cacheCreationTokens: 10_000,
            outputTokens: 1_000,
            rateTable: table,
          });
          // Uncached 10k * 15/M = 0.15; cached 80k * 1.5/M = 0.12; write 10k * 18.75/M = 0.1875; out 1k * 75/M = 0.075 => 0.5325
          expect(priced.usdCost).toBeCloseTo(0.5325, 4);
          // Cache savings: 80k * (15 - 1.5)/M = 1.08 USD
          expect(priced.cacheSavingsUsd).toBeCloseTo(1.08, 4);

          // Multi-call turn (3 x 80k = 240k) stays on base tier (<200k/call); single 240k call hits 200k tier;
          // otherUsage (120k) does not push a 100k primary call into the 200k tier.
          const multiCallPriced = estimateTurnPricing({
            model: "claude-opus-5-5",
            inputTokens: 240_000,
            cachedTokens: 180_000,
            outputTokens: 1_000,
            modelCalls: 3,
            rateTable: table,
          });
          const singleCallLongPriced = estimateTurnPricing({
            model: "claude-opus-5-5",
            inputTokens: 240_000,
            cachedTokens: 180_000,
            outputTokens: 1_000,
            modelCalls: 1,
            rateTable: table,
          });
          expect(multiCallPriced.usdCost).toBeCloseTo(1.245, 4);
          expect(singleCallLongPriced.usdCost).toBeGreaterThan(multiCallPriced.usdCost * 1.8);
          const withOtherUsage = estimateTurnPricing({
            model: "claude-opus-5-5",
            inputTokens: 220_000,
            otherInputTokens: 120_000,
            cachedTokens: 80_000,
            outputTokens: 1_000,
            modelCalls: 1,
            rateTable: table,
          });
          // Primary 100k (20k uncached + 80k cached) at base tier + 120k otherUsage at base tier + 1k output.
          expect(withOtherUsage.usdCost).toBeCloseTo(2.295, 4);

          // S9: Trigger attribution follows routine ownership & provenance, not thread titles.
          expect(
            classifyTelemetryTriggerKind({
              isBotThread: true,
              title: "Heartbeat",
            }),
          ).toBe("user");
          expect(
            classifyTelemetryTriggerKind({
              isBotThread: true,
              title: "Morning status",
              routineKind: "heartbeat",
              scheduledTaskId: "task-morning",
            }),
          ).toBe("heartbeat");
          expect(
            classifyTelemetryTriggerKind({
              isBotThread: true,
              isCompactionFlush: true,
            }),
          ).toBe("compaction");
          expect(
            classifyTelemetryTriggerKind({
              isBotThread: true,
              isWakeNotification: true,
            }),
          ).toBe("wake");

          // S12: Mixed Claude otherUsage (subagent/compaction without cache breakdown) does not dilute primary cache hit rate.
          const normalizedMixed = normalizeTurnUsageForTelemetry({
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 50_000,
              outputTokens: 500,
              cachedInputTokens: 45_000,
              cacheCreationTokens: 1_000,
              hasSubagents: true,
              otherUsage: { inputTokens: 40_000, outputTokens: 1_500 },
            },
          });
          expect(normalizedMixed.inputTokens).toBe(90_000);
          expect(normalizedMixed.cacheEligibleInputTokens).toBe(50_000);
          expect(normalizedMixed.cachedTokens).toBe(45_000);
          expect(normalizedMixed.excludedOtherInputTokens).toBe(40_000);

          // S15: Efficiency train & holdout suites run production normalization + pricing cleanly.
          expect(runRsiSuiteEvaluation({ suite: "efficiency", split: "train" }).passed).toBe(true);
          expect(runRsiSuiteEvaluation({ suite: "efficiency", split: "holdout" }).passed).toBe(
            true,
          );

          yield* TestClock.setTime(Date.parse("2026-12-08T16:00:00.000Z"));
          const rsi = yield* RsiService.RsiService;
          const sql = yield* SqlClient.SqlClient;
          const nowIso = DateTime.formatIso(yield* DateTime.now);

          // R6-2: Turns without a cache-read counter preserve inputTokens for budget accounting,
          // report cacheEligibleInputTokens === 0, and do NOT trigger low-cache-hit-rate alerts.
          const normalizedNoCache = normalizeTurnUsageForTelemetry({
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 45_000,
              outputTokens: 400,
              hasSubagents: false,
            },
          });
          expect(normalizedNoCache.inputTokens).toBe(45_000);
          expect(normalizedNoCache.cacheEligibleInputTokens).toBe(0);

          const botNoCache = ThreadId.make("bot-no-cache-counter");
          for (let i = 0; i < 6; i += 1) {
            yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
              id: `turn-nocache-${i}`,
              botThreadId: botNoCache,
              threadId: botNoCache,
              category: "chat",
              triggerKind: "user",
              provider: "openai-1",
              model: "gpt-5",
              inputTokens: 45_000,
              outputTokens: 400,
              createdAt: nowIso,
            });
          }
          const noCacheWeaknesses = yield* listWeaknesses(sql, botNoCache, 20);
          expect(
            noCacheWeaknesses.some((w) => w.fingerprint === "telemetry:low-cache-hit-rate"),
          ).toBe(false);
          // R7-3: Missing cache counters emit undefined cacheHitRate (not 0%) across KPI, model, trigger, daily, and fleet.
          const noCacheSnap = yield* rsi.getBotSnapshot(botNoCache);
          expect(noCacheSnap.telemetry.cacheHitRate).toBeUndefined();
          expect(noCacheSnap.telemetry.byModel?.[0]?.cacheHitRate).toBeUndefined();
          expect(noCacheSnap.telemetry.byTrigger?.[0]?.cacheHitRate).toBeUndefined();
          expect(noCacheSnap.telemetry.dailyTrend?.[0]?.cacheHitRate).toBeUndefined();

          // R7-1: Legacy pre-upgrade rows with NULL cache_eligible_input_tokens and 0 cache counters
          // must NOT trigger false low-cache-hit-rate warnings on the next turn.
          const botLegacy = ThreadId.make("bot-legacy-null-cache");
          for (let i = 0; i < 6; i += 1) {
            yield* sql`
              INSERT INTO nuko_rsi_telemetry (
                id, bot_thread_id, thread_id, category, trigger_kind, model,
                input_tokens, cache_eligible_input_tokens, output_tokens, cached_tokens,
                cache_creation_tokens, reasoning_tokens, usd_cost, cache_savings_usd,
                duration_ms, tool_errors, compaction_occurred, stall_occurred,
                recall_injected_chars, recall_stale_filtered, recall_duplicates_filtered,
                outcome, created_at
              ) VALUES (
                ${`legacy-null-${i}`}, ${botLegacy}, ${botLegacy}, 'chat', 'user', 'gpt-5',
                45000, NULL, 400, 0, 0, 0, 0.05, 0, 1000, 0, 0, 0, 0, 0, 0, 'completed', ${nowIso}
              )
            `;
          }
          yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
            id: "legacy-next-turn",
            botThreadId: botLegacy,
            threadId: botLegacy,
            category: "chat",
            triggerKind: "user",
            model: "gpt-5",
            inputTokens: 45_000,
            outputTokens: 400,
            createdAt: nowIso,
          });
          const legacyWeaknesses = yield* listWeaknesses(sql, botLegacy, 20);
          expect(
            legacyWeaknesses.some((w) => w.fingerprint === "telemetry:low-cache-hit-rate"),
          ).toBe(false);
          const legacySnap = yield* rsi.getBotSnapshot(botLegacy);
          expect(legacySnap.telemetry.cacheHitRate).toBeUndefined();

          // R7-4: Uncapped recipeTotals accurately reflect > 40 adopted recipes while snapshot list stays capped at 40.
          const botManyRecipes = ThreadId.make("bot-many-recipes");
          for (let i = 0; i < 41; i += 1) {
            yield* sql`
              INSERT INTO nuko_rsi_recipes (
                id, bot_thread_id, name, description, status, current_version, spec_json,
                run_count, unchanged_count, estimated_tokens_saved, created_at, updated_at
              ) VALUES (
                ${`rcp-many-${i}`}, ${botManyRecipes}, ${`Recipe ${i}`}, 'desc', 'adopted', 1,
                '{"steps":[{"id":"s1","kind":"project_snapshot"}]}', 2, 1, 500, ${nowIso}, ${nowIso}
              )
            `;
          }
          const manySnap = yield* rsi.getBotSnapshot(botManyRecipes);
          expect(manySnap.recipes).toHaveLength(40);
          expect(manySnap.recipeTotals).toEqual({
            totalCount: 41,
            adoptedCount: 41,
            unchangedCount: 41,
          });

          // R6-4: Confirmed wake notification in a worker thread keeps category "worker" with triggerKind "wake".
          expect(
            classifyTelemetryTriggerKind({
              isBotThread: false,
              isWakeNotification: true,
            }),
          ).toBe("wake");

          // Feed 8 cold-cache routine turns + 3 compactions to trigger efficiency weakness detectors.
          for (let i = 0; i < 8; i += 1) {
            yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
              id: `turn-cold-${i}`,
              botThreadId: botA,
              threadId: botA,
              category: "routine",
              triggerKind: "routine",
              provider: "claude-1",
              model: "claude-opus-5-5",
              inputTokens: 20_000,
              cachedTokens: 4_000,
              cacheCreationTokens: 2_000,
              outputTokens: 500,
              compactionOccurred: i < 3,
              rateTable: table,
              createdAt: nowIso,
            });
          }

          const weaknessesBeforeStall = yield* listWeaknesses(sql, botA, 20);
          const lowCacheFreqBeforeStall =
            weaknessesBeforeStall.find((w) => w.fingerprint === "telemetry:low-cache-hit-rate")
              ?.frequency ?? 0;
          expect(lowCacheFreqBeforeStall).toBeGreaterThan(0);

          yield* rsi.recordAvoidedWork({
            botThreadId: botA,
            kind: "heartbeat_skip",
            estimatedTokensSaved: 18_000,
            estimatedUsdSaved: 0.04,
            detail: "Unchanged snapshot",
          });
          yield* rsi.recordStallEvent({
            botThreadId: botA,
            workerThreadId: ThreadId.make("worker-stalled-1"),
            detail: "Worker quiet 12m",
          });

          // S11: Synthetic stall event must NOT increment unrelated rolling weakness frequencies.
          const weaknessesAfterStall = yield* listWeaknesses(sql, botA, 20);
          const lowCacheFreqAfterStall =
            weaknessesAfterStall.find((w) => w.fingerprint === "telemetry:low-cache-hit-rate")
              ?.frequency ?? 0;
          expect(lowCacheFreqAfterStall).toBe(lowCacheFreqBeforeStall);

          // S13: Two evaluations with identical timestamp resolve deterministically by highest id DESC.
          yield* sql`
            INSERT INTO nuko_rsi_evaluations (
              id, bot_thread_id, suite, split, baseline_score, candidate_score,
              delta_score, passed, cases_passed, cases_total, metrics_json, summary, created_at
            ) VALUES
              ('eval-tie-1', ${botA}, 'all', 'holdout', 0.5, 0.61, 0.11, 1, 5, 5, '{}', 'tie 1', ${nowIso}),
              ('eval-tie-2', ${botA}, 'all', 'holdout', 0.5, 0.87, 0.37, 1, 5, 5, '{}', 'tie 2', ${nowIso})
          `;

          // Bot B has high cache hit rate (92%) PLUS mixed otherUsage (40k) that must NOT dilute headline,
          // byTrigger, or byModel cache hit rates.
          yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
            id: "turn-warm-b",
            botThreadId: botB,
            threadId: botB,
            category: "chat",
            triggerKind: "user",
            provider: "claude-1",
            model: "claude-opus-5-5",
            inputTokens: 140_000,
            cacheEligibleInputTokens: 100_000,
            cachedTokens: 92_000,
            outputTokens: 600,
            rateTable: table,
            createdAt: nowIso,
          });

          const snapB = yield* rsi.getBotSnapshot(botB);
          expect(snapB.telemetry.cacheHitRate).toBeCloseTo(0.92, 2);
          expect(snapB.telemetry.byTrigger?.[0]?.cacheHitRate).toBeCloseTo(0.92, 2);
          expect(snapB.telemetry.byModel?.[0]?.cacheHitRate).toBeCloseTo(0.92, 2);

          const weaknesses = yield* listWeaknesses(sql, botA, 20);
          const fingerprints = new Set(weaknesses.map((w) => w.fingerprint));
          expect(fingerprints.has("telemetry:low-cache-hit-rate")).toBe(true);
          expect(fingerprints.has("telemetry:frequent-compactions")).toBe(true);
          expect(fingerprints.has("telemetry:high-routine-spend")).toBe(true);
          expect(fingerprints.has("telemetry:worker-stalls")).toBe(true);

          const snapA = yield* rsi.getBotSnapshot(botA);
          expect(snapA.telemetry.stallCount).toBe(1);
          expect(snapA.telemetry.cacheHitRate).toBeCloseTo(0.2, 2);
          expect(snapA.telemetry.byTrigger?.length).toBeGreaterThanOrEqual(1);
          expect(snapA.telemetry.byModel?.[0]?.model).toBe("claude-opus-5-5");
          expect(snapA.telemetry.dailyTrend?.length).toBeGreaterThanOrEqual(1);
          expect(snapA.telemetry.avoidedWork?.totalEvents).toBe(1);
          expect(snapA.telemetry.avoidedWork?.estimatedTokensSaved).toBe(18_000);
          expect((snapA.telemetry.cacheSavingsUsd ?? 0) > 0).toBe(true);

          const fleet = yield* rsi.fleetOverview();
          const rowA = fleet.bots.find((b) => b.botThreadId === botA);
          const rowB = fleet.bots.find((b) => b.botThreadId === botB);
          expect(rowA?.latestEvalScore).toBeCloseTo(0.87, 2);
          expect(rowA?.avoidedWorkCount).toBe(1);
          expect(rowA?.cacheHitRate).toBeCloseTo(0.2, 2);
          expect(rowB?.cacheHitRate).toBeCloseTo(0.92, 2);
          expect((rowB?.cacheSavingsUsd ?? 0) > 1).toBe(true);
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tmpDir, { recursive: true, force: true }));
        }
      }).pipe(
        Effect.provide(
          Layer.provideMerge(RsiService.layer, NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
  );

  it.effect(
    "persists measurementMode='measured' alongside legacy estimated avoided-work rows",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        yield* recordAvoidedWorkRow(sql, {
          id: "aw-measured-1",
          botThreadId: botA,
          kind: "recipe_unchanged",
          measurementMode: "measured",
          measuredTokensSaved: 24_000,
          estimatedTokensSaved: 0,
          estimatedUsdSaved: 0.12,
          detail: "Measured skip via trailing routine average",
          createdAt: nowIso,
        });
        yield* recordAvoidedWorkRow(sql, {
          id: "aw-estimated-1",
          botThreadId: botA,
          kind: "heartbeat_skip",
          estimatedTokensSaved: 18_000,
          estimatedUsdSaved: 0.04,
          detail: "Estimated skip",
          createdAt: nowIso,
        });

        const rows = yield* sql<{
          readonly id: string;
          readonly measurement_mode: string;
          readonly measured_tokens_saved: number;
          readonly estimated_tokens_saved: number;
        }>`
          SELECT id, measurement_mode, measured_tokens_saved, estimated_tokens_saved
          FROM nuko_rsi_avoided_work
          WHERE bot_thread_id = ${botA}
          ORDER BY id ASC
        `;
        expect(rows).toEqual([
          {
            id: "aw-estimated-1",
            measurement_mode: "estimated",
            measured_tokens_saved: 0,
            estimated_tokens_saved: 18_000,
          },
          {
            id: "aw-measured-1",
            measurement_mode: "measured",
            measured_tokens_saved: 24_000,
            estimated_tokens_saved: 0,
          },
        ]);

        const summary = yield* readTelemetrySummary(sql, botA, 168);
        expect(summary.avoidedWork?.totalEvents).toBe(2);
        expect(summary.avoidedWork?.measuredTokensSaved).toBe(24_000);
        expect(summary.avoidedWork?.estimatedTokensSaved).toBe(18_000);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades a legacy nuko_rsi_avoided_work table safely under concurrent ensureRsiTables calls and backfills measurement_mode",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        // Simulate legacy DB schema before measurement_mode column existed.
        yield* sql`
          CREATE TABLE nuko_rsi_avoided_work (
            id TEXT PRIMARY KEY,
            bot_thread_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            measured_tokens_saved INTEGER NOT NULL DEFAULT 0,
            estimated_tokens_saved INTEGER NOT NULL DEFAULT 0,
            estimated_usd_saved REAL NOT NULL DEFAULT 0,
            detail TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
          )
        `;
        yield* sql`
          INSERT INTO nuko_rsi_avoided_work (
            id, bot_thread_id, kind, measured_tokens_saved, estimated_tokens_saved,
            estimated_usd_saved, detail, created_at
          ) VALUES
            ('legacy-measured', ${botA}, 'recipe_unchanged', 12000, 0, 0.05, 'legacy measured', ${nowIso}),
            ('legacy-estimated', ${botA}, 'heartbeat_skip', 0, 18000, 0.04, 'legacy estimated', ${nowIso})
        `;

        // Concurrent ensureRsiTables calls must never throw duplicate column errors.
        yield* Effect.all(
          Array.from({ length: 8 }, () => ensureRsiTables(sql)),
          { concurrency: "unbounded" },
        );

        const rows = yield* sql<{ readonly id: string; readonly measurement_mode: string }>`
          SELECT id, measurement_mode
          FROM nuko_rsi_avoided_work
          ORDER BY id ASC
        `;
        expect(rows).toEqual([
          { id: "legacy-estimated", measurement_mode: "estimated" },
          { id: "legacy-measured", measurement_mode: "measured" },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
