import {
  CommandId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  NukoRsiError,
  RsiDomain,
  RsiEvalSuite,
  RsiKnowledgeScope,
  RsiKnowledgeSourceType,
  RsiWeaknessSource,
} from "@t3tools/contracts/nuko/rsi";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { FileReadParameters } from "../fileRead/params.ts";

const decodeFileReadParams = Schema.decodeUnknownEffect(FileReadParameters);
import { catchUpRoutinePrompt } from "../catchUpRoutinePrompt.ts";
import { mcpFailure, requireBotCaller } from "../mcpHelpers.ts";
import {
  nukoGuardDreamSharedWrite,
  nukoIsDreamWakeTurn,
  nukoIsServerWakeTurn,
} from "../memory/dream.ts";
import { isIncognitoActiveForTurn } from "../memory/controlRules.ts";
import { isPromotionEligibleOrigin, resolveWriteProvenance } from "../memory/provenance.ts";
import { evaluateShadowPromotion, recordShadowComparison } from "./cognitiveCompiler.ts";
import { tokenizeForMatching } from "./knowledge.ts";
import {
  adoptRecipe,
  adoptRecipeInTx,
  isRecipeVersionShadowRejected,
  materializeRecipeSteps,
  type RecipeStepExecutor,
  type RecipeStepSpec,
  runRecipe,
  testRecipe,
  validateRecipeSpec,
} from "./recipes.ts";
import * as RsiService from "./RsiService.ts";
import {
  DEFAULT_RSI_VERIFIER_TIMEOUT_MS,
  getActiveVerifierExecutionElapsedMs,
  isVerifierActiveRunStatus,
  isVerifierTerminalFailureStatus,
  selectRsiVerifierRun,
} from "./verifier.ts";
import {
  computeCanonicalJsonHash,
  encodeRsiJson,
  ensureRsiTables,
  findPendingRoutineShadowPrediction,
  getRoutinePreCheckBinding,
  mapRoutineResultKindToShadowOutcome,
  parseRsiJsonObject,
  readRoutineDefinitionHash,
  readShadowPromotionEvaluation,
  readTelemetrySummary,
  registerRoutinePreCheckShadowWatch,
  removeRoutinePreCheckBinding,
  upsertRoutinePreCheckBinding,
  upsertRoutinePreCheckBindingInTx,
} from "./store.ts";

const RsiParameters = Schema.Struct({
  action: Schema.Literals([
    "status",
    "observe",
    "reflect",
    "propose",
    "experiment",
    "evaluate",
    "verify",
    "adopt",
    "ask_owner",
    "rollback",
  ]),
  rules: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(320))).check(Schema.isMaxLength(20)),
  ),
  domain: Schema.optional(RsiDomain),
  source: Schema.optional(RsiWeaknessSource),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  evidence: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
  severity: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }))),
  weaknessId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(96))),
  botThreadId: Schema.optional(ThreadId),
  improvementId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(96))),
  hypothesis: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
  targetArtifact: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
  changeSummary: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
  changePayloadJson: Schema.optional(Schema.String.check(Schema.isMaxLength(8_000))),
  touchedPaths: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(40))),
  workerThreadId: Schema.optional(Schema.String.check(Schema.isMaxLength(96))),
  worktreePath: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
  prUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
  commitSha: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  suite: Schema.optional(RsiEvalSuite),
  failingTestBeforeFix: Schema.optional(Schema.Boolean),
  passingTestAfterFix: Schema.optional(Schema.Boolean),
  verifierThreadId: Schema.optional(Schema.String.check(Schema.isMaxLength(96))),
  verifierModel: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  verdict: Schema.optional(Schema.Literals(["approved", "rejected"])),
  notes: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))),
});

export const NukoBotRsi = Tool.make("t3_bot_rsi", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Run your persistent recursive self-improvement (RSI) lifecycle: status (inspect backlog, telemetry, budgets, experiments), observe (record weakness/failure), reflect (synthesize weaknesses & bounded policy improvements), propose (create hypothesis), experiment (lock target & check budgets), evaluate (before/after train + holdout eval), verify (record independent cross-agent review; self-verification is refused), adopt (auto-apply safe memory/dream improvements; protected controls wait for {{owner}}), ask_owner (chief-of-staff Bot only: one card for the approved `rules` you name by title), or rollback.",
  parameters: RsiParameters,
  success: Schema.Struct({
    ok: Schema.Boolean,
    summary: Schema.String,
    dataJson: Schema.String,
  }),
})
  .annotate(Tool.Title, "Manage recursive self-improvement")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const KnowledgeParameters = Schema.Struct({
  action: Schema.Literals(["record", "search", "get", "verify", "share", "retract", "gaps"]),
  knowledgeId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(96))),
  scope: Schema.optional(RsiKnowledgeScope),
  projectId: Schema.optional(ProjectId),
  topic: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  claim: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
  evidence: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(4_000))).check(Schema.isMaxLength(12)),
  ),
  evidenceOffset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  evidenceLimit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
  evidenceCharOffset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  evidenceCharLimit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 8_000 })),
  ),
  sourceType: Schema.optional(RsiKnowledgeSourceType),
  sourceRef: Schema.optional(Schema.String.check(Schema.isMaxLength(240))),
  confidence: Schema.optional(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  freshnessDays: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 }))),
  expiresAt: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(320))),
  includeStale: Schema.optional(Schema.Boolean),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 }))),
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
});

export const NukoBotKnowledge = Tool.make("t3_bot_knowledge", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Routine runs can only use search. Manage persistent domain knowledge with provenance, confidence, freshness, and evidence: record (detects duplicates and contradictions automatically), search (respects private, project, and shared bot boundaries; compact evidence preview), get (authorized read-only full entry with paged evidence by knowledgeId), verify (refresh evidence and freshness), share (promote verified discoveries to project or shared scope without leaking private notes), retract, or gaps (find stale/contradicted topics to research).",
  parameters: KnowledgeParameters,
  success: Schema.Struct({
    ok: Schema.Boolean,
    summary: Schema.String,
    dataJson: Schema.String,
  }),
})
  .annotate(Tool.Title, "Manage persistent bot knowledge")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  // Off the Bot's list: the RSI pipeline records knowledge on its own, and recall covers a Bot's
  // lookups. A routine that opted in to its Bot's memory still searches it.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.memoryRoutineOnly);

const mapErr = (error: { readonly message: string }) => mcpFailure(error.message);

const refuseOffTheRecord = (botThreadId: ThreadId) =>
  isIncognitoActiveForTurn(botThreadId, "")
    ? mcpFailure(
        "Incognito is on for this Bot, so nothing is recorded until it ends. Tell the owner instead.",
      )
    : Effect.void;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const extractServerAttestedVerdict = (
  messages: ReadonlyArray<{
    readonly text: string;
    readonly runId?: string | null | undefined;
    readonly streaming?: boolean | undefined;
  }>,
  completedRunIds: ReadonlySet<string>,
  improvementId: string,
): {
  readonly verdict: "approved" | "rejected";
  readonly notes: string;
  readonly runId: string | null;
} | null => {
  // Require the verdict directive on its own unquoted line outside fenced code blocks.
  const linePattern = new RegExp(
    `^RSI_VERIFY_(APPROVE|REJECT):${escapeRegExp(improvementId)}(?:\\s+(.*))?$`,
    "u",
  );
  const fencePattern = /^(?:`{3,}|~{3,})/u;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg === undefined || msg.streaming === true) continue;
    if (
      completedRunIds.size > 0 &&
      (msg.runId === null || msg.runId === undefined || !completedRunIds.has(msg.runId))
    ) {
      continue;
    }
    const lines = msg.text.split(/\r?\n/u);
    let inFence = false;
    let found: {
      readonly verdict: "approved" | "rejected";
      readonly notes: string;
      readonly runId: string | null;
    } | null = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (fencePattern.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const match = linePattern.exec(line);
      if (match === null) continue;
      const verdict = match[1] === "APPROVE" ? ("approved" as const) : ("rejected" as const);
      const notes = (match[2]?.trim() || msg.text.trim()).slice(0, 1_500);
      found = { verdict, notes, runId: msg.runId ?? null };
    }
    if (found !== null) return found;
  }
  return null;
};

const nukoBotRsiAction = Effect.fn("Nuko.botRsi")(function* (input: typeof RsiParameters.Type) {
  const rsiOpt = yield* Effect.serviceOption(RsiService.RsiService);
  if (Option.isNone(rsiOpt)) return yield* mcpFailure("RSI service is unavailable on this server.");
  const rsi = rsiOpt.value;
  const { callerId } = yield* requireBotCaller("Only a Bot can use t3_bot_rsi.");

  switch (input.action) {
    case "status": {
      const snap = yield* rsi.getBotSnapshot(callerId).pipe(Effect.mapError(mapErr));
      const openWeaknesses = snap.weaknesses.filter((w) => w.status === "open");
      const activeExp = snap.improvements.filter((i) => i.stage === "experimenting");
      const awaiting = snap.improvements.filter(
        (i) => i.requiresOwnerApproval && (i.stage === "verified" || i.stage === "evaluated"),
      );
      const selectedImprovement =
        input.improvementId === undefined
          ? undefined
          : snap.improvements.find((i) => i.id === input.improvementId);
      const compactWeaknesses = openWeaknesses.slice(0, 10).map((w) => ({
        id: w.id,
        domain: w.domain,
        source: w.source,
        title: w.title,
        evidence: w.evidence.length > 240 ? `${w.evidence.slice(0, 239)}…` : w.evidence,
        severity: w.severity,
        frequency: w.frequency,
        priorityScore: w.priorityScore,
        updatedAt: w.updatedAt,
      }));
      const compactImprovements = snap.improvements.slice(0, 10).map((i) => ({
        id: i.id,
        weaknessId: i.weaknessId,
        domain: i.domain,
        title: i.title,
        targetArtifact: i.targetArtifact,
        changeSummary:
          i.changeSummary.length > 240 ? `${i.changeSummary.slice(0, 239)}…` : i.changeSummary,
        stage: i.stage,
        requiresOwnerApproval: i.requiresOwnerApproval,
        holdoutPassed: i.holdoutPassed,
        updatedAt: i.updatedAt,
      }));
      return {
        ok: true,
        summary: `RSI status: autonomous=${snap.budget.autonomousEnabled}, openWeaknesses=${openWeaknesses.length}, activeExperiments=${activeExp.length}, awaitingOwner=${awaiting.length}, 24hSpendOnAllWork=$${snap.telemetry.todayUsdCost.toFixed(3)}, dailyExperimentBudget=$${snap.budget.dailyUsdBudget.toFixed(2)}.`,
        dataJson: encodeRsiJson({
          budget: snap.budget,
          telemetry: snap.telemetry,
          openWeaknesses: compactWeaknesses,
          recentImprovements: compactImprovements,
          ...(selectedImprovement === undefined ? {} : { improvement: selectedImprovement }),
          latestEval: snap.evaluations[0] ?? null,
        }),
      };
    }
    case "observe": {
      if (input.domain === undefined || input.title === undefined || input.evidence === undefined) {
        return yield* mcpFailure("observe requires domain, title, and evidence.");
      }
      const wk = yield* rsi
        .observeWeakness({
          botThreadId: callerId,
          domain: input.domain,
          source: input.source ?? "bot_reflection",
          title: input.title,
          evidence: input.evidence,
          ...(input.severity === undefined ? {} : { severity: input.severity }),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Recorded weakness ${wk.id} (${wk.domain}, priority ${wk.priorityScore}).`,
        dataJson: encodeRsiJson(wk),
      };
    }
    case "reflect": {
      const result = yield* rsi.reflect(callerId).pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Reflected: ${result.weaknessesFound} new/updated weaknesses, ${result.proposalsCreated} bounded proposals, ${result.openPrioritized.length} prioritized open items.`,
        dataJson: encodeRsiJson(result),
      };
    }
    case "propose": {
      if (
        input.domain === undefined ||
        input.title === undefined ||
        input.hypothesis === undefined ||
        input.targetArtifact === undefined ||
        input.changeSummary === undefined
      ) {
        return yield* mcpFailure(
          "propose requires domain, title, hypothesis, targetArtifact, and changeSummary.",
        );
      }
      let changePayload: Record<string, unknown> = {};
      if (input.changePayloadJson !== undefined) {
        const parsed = parseRsiJsonObject(input.changePayloadJson);
        if (parsed === null) {
          return yield* mcpFailure("changePayloadJson must be valid JSON object.");
        }
        changePayload = parsed;
      }
      const item = yield* rsi
        .proposeImprovement({
          botThreadId: callerId,
          weaknessId: input.weaknessId ?? null,
          domain: input.domain,
          title: input.title,
          hypothesis: input.hypothesis,
          targetArtifact: input.targetArtifact,
          changeSummary: input.changeSummary,
          changePayload,
          ...(input.touchedPaths === undefined ? {} : { touchedPaths: input.touchedPaths }),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Proposed ${item.id} (${item.riskTier}, requiresOwnerApproval=${item.requiresOwnerApproval}).`,
        dataJson: encodeRsiJson(item),
      };
    }
    case "experiment": {
      if (input.improvementId === undefined) {
        return yield* mcpFailure("experiment requires improvementId.");
      }
      const item = yield* rsi
        .startExperiment({
          botThreadId: callerId,
          improvementId: input.improvementId,
          workerThreadId: input.workerThreadId ?? null,
          worktreePath: input.worktreePath ?? null,
          prUrl: input.prUrl ?? null,
          commitSha: input.commitSha ?? null,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Started experiment ${item.id} on ${item.targetArtifact}.`,
        dataJson: encodeRsiJson(item),
      };
    }
    case "evaluate": {
      if (input.improvementId !== undefined) {
        const res = yield* rsi
          .evaluateImprovement({
            botThreadId: callerId,
            improvementId: input.improvementId,
            ...(input.suite === undefined ? {} : { suite: input.suite }),
            ...(input.failingTestBeforeFix === undefined
              ? {}
              : { failingTestBeforeFix: input.failingTestBeforeFix }),
            ...(input.passingTestAfterFix === undefined
              ? {}
              : { passingTestAfterFix: input.passingTestAfterFix }),
          })
          .pipe(Effect.mapError(mapErr));
        return {
          ok: true,
          summary: `Evaluated ${res.improvement.id}: delta=${res.improvement.deltaScore}, holdoutPassed=${res.improvement.holdoutPassed}.`,
          dataJson: encodeRsiJson(res),
        };
      }
      const run = yield* rsi
        .runEval({ botThreadId: callerId, suite: input.suite ?? "all" })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: run.summary,
        dataJson: encodeRsiJson(run),
      };
    }
    case "verify": {
      if (input.improvementId === undefined) {
        return yield* mcpFailure("verify requires improvementId.");
      }
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const targetBotId = input.botThreadId ?? callerId;

      // Path A: An independent peer Bot authenticates directly as the reviewer via McpInvocationContext.
      if (targetBotId !== callerId) {
        if (input.verdict === undefined) {
          return yield* mcpFailure(
            "Peer Bot verification requires verdict ('approved' or 'rejected').",
          );
        }
        const callerShell = yield* threads
          .getThreadShell(callerId)
          .pipe(Effect.orElseSucceed(() => null));
        const item = yield* rsi
          .verifyImprovement({
            botThreadId: targetBotId,
            improvementId: input.improvementId,
            verifierThreadId: callerId,
            verifierModel: callerShell?.modelSelection.model ?? null,
            verdict: input.verdict,
            notes: input.notes ?? null,
          })
          .pipe(Effect.mapError(mapErr));
        return {
          ok: true,
          summary: `Peer verification recorded for ${item.id}: ${item.verifierVerdict} (stage=${item.stage}).`,
          dataJson: encodeRsiJson(item),
        };
      }

      // Path B: The proposing Bot points to an independent reviewer thread; the server reads the
      // reviewer thread's persisted assistant messages and extracts the verdict bound to improvementId.
      if (input.verifierThreadId === undefined) {
        return yield* mcpFailure(
          "Self-verification is forbidden. Either have an independent peer Bot call verify with botThreadId, or pass verifierThreadId of a completed independent review thread containing RSI_VERIFY_APPROVE:<id> or RSI_VERIFY_REJECT:<id>.",
        );
      }
      const verifierThreadId = ThreadId.make(input.verifierThreadId);
      if (verifierThreadId === callerId) {
        return yield* mcpFailure("verifierThreadId cannot be the proposing Bot's own thread.");
      }
      const records = yield* threads
        .getThreadRecords(verifierThreadId, ["messages", "runs"], {
          messageRoles: ["user", "assistant"],
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null || records.thread.deletedAt !== null) {
        return yield* mcpFailure(
          `Verifier thread "${verifierThreadId}" was not found on this server.`,
        );
      }
      const assignedToImprovement = records.messages.some(
        (msg) => msg.role === "user" && msg.text.includes(input.improvementId!),
      );
      if (!assignedToImprovement) {
        return yield* mcpFailure(
          `Verifier thread "${verifierThreadId}" was not assigned to review improvement "${input.improvementId}".`,
        );
      }
      const completedRunIds = new Set(
        records.runs.filter((run) => run.status === "completed").map((run) => run.id),
      );
      const assistantMessages = records.messages.filter((msg) => msg.role === "assistant");
      const attested =
        completedRunIds.size === 0
          ? null
          : extractServerAttestedVerdict(assistantMessages, completedRunIds, input.improvementId);
      if (attested === null) {
        const binding = yield* rsi
          .getVerifierBinding(callerId, input.improvementId)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          binding !== null &&
          binding.verifierThreadId !== null &&
          binding.verifierThreadId !== verifierThreadId
        ) {
          return yield* mcpFailure(
            `Verifier thread "${verifierThreadId}" does not match bound verifier thread "${binding.verifierThreadId}" for "${input.improvementId}".`,
          );
        }
        const sinceMs = binding === null ? undefined : Date.parse(binding.updatedAt);
        const targetRun = selectRsiVerifierRun({
          runs: records.runs,
          messages: records.messages,
          improvementId: input.improvementId,
          boundRunId:
            binding !== null && binding.verifierThreadId === verifierThreadId
              ? binding.verifierRunId
              : null,
          sinceMs,
          requireExplicitDirective: true,
        });
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const requestedMs =
          targetRun === null ? Number.NaN : DateTime.toEpochMillis(targetRun.requestedAt);
        const totalElapsedMs = Number.isFinite(requestedMs) ? Math.max(0, nowMs - requestedMs) : 0;
        const executionElapsedMs =
          targetRun === null ? null : getActiveVerifierExecutionElapsedMs(targetRun, nowMs);
        const isTerminalFailure =
          targetRun !== null && isVerifierTerminalFailureStatus(targetRun.status);
        const isActiveRun = targetRun !== null && isVerifierActiveRunStatus(targetRun.status);
        const isTimedOut =
          executionElapsedMs !== null && executionElapsedMs >= DEFAULT_RSI_VERIFIER_TIMEOUT_MS;
        const durationMs = executionElapsedMs ?? totalElapsedMs;
        if (isTerminalFailure || isTimedOut) {
          const outcome = isTimedOut ? ("timed_out" as const) : ("failed" as const);
          const reason = isTimedOut
            ? `Verifier thread "${verifierThreadId}" timed out after ${Math.round(durationMs / 1_000)}s without completing.`
            : `Verifier thread "${verifierThreadId}" ended with status "${targetRun!.status}" without a verdict.`;
          const recorded = yield* rsi
            .recordVerifierFailure({
              botThreadId: callerId,
              improvementId: input.improvementId,
              verifierThreadId,
              verifierModel: records.thread.modelSelection.model,
              outcome,
              reason,
              durationMs,
              ...(binding === null ? {} : { expectedApprovalRevision: binding.approvalRevision }),
              expectedVerifierThreadId: verifierThreadId,
              ...(targetRun === null ? {} : { expectedVerifierRunId: targetRun.id }),
            })
            .pipe(Effect.result);
          if (recorded._tag === "Failure") {
            return yield* mapErr(recorded.failure);
          }
          if (isTimedOut && targetRun !== null) {
            yield* threads
              .dispatch({
                type: "run.interrupt",
                commandId: CommandId.make(
                  `rsi-verifier-timeout:${input.improvementId}:${targetRun.id}`,
                ),
                threadId: verifierThreadId,
                runId: targetRun.id,
                reason,
              })
              .pipe(Effect.ignore);
          }
          return yield* mcpFailure(reason);
        }
        if (isActiveRun && targetRun !== null) {
          yield* rsi
            .attachVerifierThread({
              botThreadId: callerId,
              improvementId: input.improvementId,
              verifierThreadId,
              verifierRunId: targetRun.id,
              verifierModel: records.thread.modelSelection.model,
              ...(binding === null ? {} : { expectedApprovalRevision: binding.approvalRevision }),
            })
            .pipe(Effect.ignore);
          return yield* mcpFailure(
            `Verifier thread "${verifierThreadId}" has no completed review run yet.`,
          );
        }
        if (completedRunIds.size === 0) {
          return yield* mcpFailure(
            `Verifier thread "${verifierThreadId}" has no completed review run yet.`,
          );
        }
        return yield* mcpFailure(
          `Verifier thread "${verifierThreadId}" has no completed unquoted verdict line bound to "${input.improvementId}" (expected a standalone line: RSI_VERIFY_APPROVE:${input.improvementId} or RSI_VERIFY_REJECT:${input.improvementId}).`,
        );
      }
      const verdictRun =
        attested.runId === null ? undefined : records.runs.find((run) => run.id === attested.runId);
      const verifierRunRequestedAtIso =
        verdictRun === undefined ? undefined : DateTime.formatIso(verdictRun.requestedAt);
      const item = yield* rsi
        .verifyImprovement({
          botThreadId: callerId,
          improvementId: input.improvementId,
          verifierThreadId,
          verifierModel: records.thread.modelSelection.model,
          verdict: attested.verdict,
          notes: input.notes ?? attested.notes,
          ...(verifierRunRequestedAtIso === undefined ? {} : { verifierRunRequestedAtIso }),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Server-attested verification recorded for ${item.id}: ${item.verifierVerdict} (stage=${item.stage}).`,
        dataJson: encodeRsiJson(item),
      };
    }
    case "adopt": {
      if (input.improvementId === undefined) {
        return yield* mcpFailure("adopt requires improvementId.");
      }
      const adopted = yield* rsi
        .adoptImprovement({
          botThreadId: callerId,
          improvementId: input.improvementId,
          ownerApproved: false,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        })
        .pipe(Effect.result);
      if (adopted._tag === "Failure") {
        if (adopted.failure.message.includes("requires explicit owner approval")) {
          return yield* mcpFailure(
            `${adopted.failure.message} It waits: the chief-of-staff Bot asks about learned rules, and other changes are decided in the panel. Do not ask yourself.`,
          );
        }
        return yield* mapErr(adopted.failure);
      }
      const item = adopted.success;
      return {
        ok: true,
        summary: `Adopted ${item.id} with rollback checkpoint.`,
        dataJson: encodeRsiJson(item),
      };
    }
    case "ask_owner": {
      const { questionId, rules } = yield* rsi
        .askAboutRules(callerId, input.rules ?? [])
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Card "${questionId}" asks about ${rules} ${rules === 1 ? "rule" : "rules"}. Nuko applies the answer. Do not ask again.`,
        dataJson: encodeRsiJson({ questionId }),
      };
    }
    case "rollback": {
      if (input.improvementId === undefined) {
        return yield* mcpFailure("rollback requires improvementId.");
      }
      const rolled = yield* rsi
        .rollbackImprovement(callerId, input.improvementId, input.reason ?? "Rolled back by bot.")
        .pipe(Effect.result);
      if (rolled._tag === "Failure") {
        if (rolled.failure.message.includes("requires owner approval")) {
          const questionId = yield* rsi
            .requestRollbackApproval(callerId, input.improvementId, input.reason)
            .pipe(Effect.orElseSucceed(() => null));
          if (questionId !== null) {
            return yield* mcpFailure(
              `${rolled.failure.message} Rollback approval card "${questionId}" is waiting for owner decision.`,
            );
          }
        }
        return yield* mapErr(rolled.failure);
      }
      const item = rolled.success;
      return {
        ok: true,
        summary: `Rolled back ${item.id}.`,
        dataJson: encodeRsiJson(item),
      };
    }
  }
});

export const nukoBotKnowledgeAction = Effect.fn("Nuko.botKnowledge")(function* (
  input: typeof KnowledgeParameters.Type,
) {
  const rsiOpt = yield* Effect.serviceOption(RsiService.RsiService);
  if (Option.isNone(rsiOpt)) return yield* mcpFailure("RSI service is unavailable on this server.");
  const rsi = rsiOpt.value;
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const routineBot = thread?.routineMemoryOf;
  if (routineBot !== undefined) {
    const bots = yield* BotService.BotService;
    if (thread?.subagent || input.action !== "search" || !(yield* bots.isBot(routineBot))) {
      return yield* mcpFailure(
        "A routine can only search its Bot's knowledge.",
        "capability_denied",
      );
    }
  }
  const callerId =
    routineBot ?? (yield* requireBotCaller("Only a Bot can use t3_bot_knowledge.")).callerId;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const caller = yield* threads.getThreadShell(callerId).pipe(Effect.orElseSucceed(() => null));
  const allowedProjectIds: ReadonlyArray<ProjectId> = (caller?.botConfig?.projects ?? []).map(
    (project: { readonly projectId: ProjectId }) => project.projectId,
  );

  switch (input.action) {
    case "record": {
      if (
        input.topic === undefined ||
        input.claim === undefined ||
        input.evidence === undefined ||
        input.evidence.length === 0
      ) {
        return yield* mcpFailure("record requires topic, claim, and at least one evidence item.");
      }
      const targetScope = input.scope ?? "private";
      if (targetScope === "shared") {
        yield* nukoGuardDreamSharedWrite(callerId);
      }
      yield* refuseOffTheRecord(callerId);
      // The same write-time provenance as a memory save: a routine or externally tainted turn
      // records only private knowledge, which can never be promoted.
      const invocation = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      const provenance = resolveWriteProvenance({
        botThreadId: callerId,
        runId: Option.isSome(invocation) ? invocation.value.nukoCallerRun?.id : undefined,
        sessionKind: (yield* nukoIsDreamWakeTurn(callerId))
          ? "dream"
          : (yield* nukoIsServerWakeTurn(callerId))
            ? "routine"
            : "interactive",
        text: input.claim,
      });
      if (targetScope !== "private" && !isPromotionEligibleOrigin(provenance)) {
        return yield* mcpFailure(
          "This turn is a routine or read external untrusted content, so it can record only private knowledge.",
        );
      }
      const res = yield* rsi.knowledge
        .record({
          botThreadId: callerId,
          scope: targetScope,
          projectId: input.projectId ?? null,
          allowedProjectIds,
          topic: input.topic,
          claim: input.claim,
          evidence: input.evidence,
          sourceType: input.sourceType ?? "experience",
          sourceRef: input.sourceRef ?? null,
          confidence: input.confidence ?? 0.8,
          ...(input.freshnessDays === undefined ? {} : { freshnessDays: input.freshnessDays }),
          expiresAt: input.expiresAt ?? null,
          originClass: provenance.originClass,
          sessionKind: provenance.sessionKind,
          taintedByExternal: provenance.taintedByExternal,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Knowledge ${res.entry.id} ${res.action} (v${res.entry.version}, conf=${res.entry.effectiveConfidence}).`,
        dataJson: encodeRsiJson(res),
      };
    }
    case "get": {
      if (input.knowledgeId === undefined) {
        return yield* mcpFailure("get requires knowledgeId.");
      }
      const entry = yield* rsi.knowledge
        .get({
          botThreadId: callerId,
          allowedProjectIds,
          knowledgeId: input.knowledgeId,
        })
        .pipe(Effect.mapError(mapErr));
      const offset = input.evidenceOffset ?? 0;
      const pageLimit = input.evidenceLimit ?? 10;
      const charOffset = input.evidenceCharOffset ?? 0;
      const charBudget = input.evidenceCharLimit ?? 8_000;
      const sliceItems = entry.evidence.slice(offset, offset + pageLimit);
      const pagedEvidence: string[] = [];
      let charsUsed = 0;
      let nextEvidenceCharOffset: number | undefined;
      let itemsConsumed = 0;
      for (let idx = 0; idx < sliceItems.length; idx += 1) {
        const rawItem = sliceItems[idx]!;
        const startAt = idx === 0 ? Math.min(charOffset, rawItem.length) : 0;
        const remaining = rawItem.slice(startAt);
        const spaceLeft = charBudget - charsUsed;
        if (remaining.length <= spaceLeft) {
          pagedEvidence.push(remaining);
          charsUsed += remaining.length;
          itemsConsumed += 1;
        } else {
          if (pagedEvidence.length === 0) {
            let cut = Math.max(1, Math.min(spaceLeft, remaining.length));
            // Never split a UTF-16 surrogate pair across pages so reassembly is lossless.
            if (
              cut < remaining.length &&
              cut > 1 &&
              remaining.charCodeAt(cut - 1) >= 0xd800 &&
              remaining.charCodeAt(cut - 1) <= 0xdbff
            ) {
              cut -= 1;
            }
            const part = remaining.slice(0, cut);
            pagedEvidence.push(part);
            nextEvidenceCharOffset = startAt + part.length;
          }
          break;
        }
      }
      const nextEvidenceOffset =
        nextEvidenceCharOffset === undefined && offset + itemsConsumed < entry.evidence.length
          ? offset + itemsConsumed
          : undefined;
      return {
        ok: true,
        summary: `Knowledge ${entry.id} (${entry.scope}, v${entry.version}, ${pagedEvidence.length}/${entry.evidence.length} evidence items).`,
        dataJson: encodeRsiJson({
          ...entry,
          evidence: pagedEvidence,
          evidenceCount: entry.evidence.length,
          evidenceOffset: offset,
          ...(nextEvidenceOffset === undefined ? {} : { nextEvidenceOffset }),
          ...(nextEvidenceCharOffset === undefined
            ? {}
            : { evidenceCharOffset: charOffset, nextEvidenceCharOffset }),
        }),
      };
    }
    case "search": {
      if (input.query === undefined) {
        return yield* mcpFailure("search requires query.");
      }
      const entries = yield* rsi.knowledge
        .search({
          botThreadId: callerId,
          allowedProjectIds,
          query: input.query,
          ...(input.includeStale === undefined ? {} : { includeStale: input.includeStale }),
          limit: Math.min(input.limit ?? 10, 25),
        })
        .pipe(Effect.mapError(mapErr));
      const queryTokens = [...new Set(tokenizeForMatching(input.query))];
      const compactEntries = entries.map((entry) => {
        // Use the exact same tokenizer as scoreKnowledgeMatch (including 2-char tokens like "CI")
        // so query-matching evidence items always surface first in the preview.
        const rankedEvidence = entry.evidence
          .map((item, idx) => {
            const itemTokens = tokenizeForMatching(item);
            let matches = 0;
            for (const q of queryTokens) {
              if (
                itemTokens.some(
                  (t) =>
                    t === q ||
                    (q.length >= 4 && t.length >= 4 && (t.startsWith(q) || q.startsWith(t))),
                )
              ) {
                matches += 1;
              }
            }
            return { item, idx, matches };
          })
          .toSorted((a, b) => b.matches - a.matches || a.idx - b.idx)
          .slice(0, 3)
          .map((entryItem) => entryItem.item);
        const clippedEvidence = rankedEvidence.map((item) =>
          item.length > 180 ? `${item.slice(0, 179)}…` : item,
        );
        const evidenceTruncated =
          entry.evidence.length > rankedEvidence.length ||
          rankedEvidence.some((item) => item.length > 180);
        return {
          ...entry,
          evidence: clippedEvidence,
          evidenceCount: entry.evidence.length,
          ...(evidenceTruncated ? { evidenceTruncated: true as const } : {}),
        };
      });
      return {
        ok: true,
        summary: `Found ${entries.length} knowledge entries matching query.`,
        dataJson: encodeRsiJson(compactEntries),
      };
    }
    case "verify": {
      if (input.knowledgeId === undefined) {
        return yield* mcpFailure("verify requires knowledgeId.");
      }
      if (input.evidence !== undefined) yield* refuseOffTheRecord(callerId);
      const entry = yield* rsi.knowledge
        .verify({
          botThreadId: callerId,
          knowledgeId: input.knowledgeId,
          ...(input.confidence === undefined ? {} : { confidence: input.confidence }),
          ...(input.evidence === undefined ? {} : { addEvidence: input.evidence }),
          ...(input.freshnessDays === undefined ? {} : { freshnessDays: input.freshnessDays }),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Verified knowledge ${entry.id} (v${entry.version}, effConf=${entry.effectiveConfidence}).`,
        dataJson: encodeRsiJson(entry),
      };
    }
    case "share": {
      if (
        input.knowledgeId === undefined ||
        (input.scope !== "project" && input.scope !== "shared")
      ) {
        return yield* mcpFailure("share requires knowledgeId and scope ('project' or 'shared').");
      }
      if (input.scope === "shared") {
        yield* nukoGuardDreamSharedWrite(callerId);
      }
      const entry = yield* rsi.knowledge
        .share({
          botThreadId: callerId,
          knowledgeId: input.knowledgeId,
          targetScope: input.scope,
          projectId: input.projectId ?? null,
          allowedProjectIds,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Shared knowledge ${entry.id} to ${entry.scope} scope.`,
        dataJson: encodeRsiJson(entry),
      };
    }
    case "retract": {
      if (input.knowledgeId === undefined) {
        return yield* mcpFailure("retract requires knowledgeId.");
      }
      const entry = yield* rsi.knowledge
        .retract({
          botThreadId: callerId,
          knowledgeId: input.knowledgeId,
          reason: input.reason ?? "Retracted by bot.",
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Retracted knowledge ${entry.id}.`,
        dataJson: encodeRsiJson(entry),
      };
    }
    case "gaps": {
      const entries = yield* rsi.knowledge
        .gaps(callerId, input.limit ?? 12, allowedProjectIds)
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Identified ${entries.length} knowledge gaps (stale, contradicted, or low confidence).`,
        dataJson: encodeRsiJson(entries),
      };
    }
  }
});

const RecipeParameters = Schema.Struct({
  action: Schema.Literals([
    "list",
    "propose",
    "test",
    "adopt",
    "run",
    "batch",
    "rollback",
    "invalidate",
  ]),
  recipeId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(96))),
  name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  description: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  specJson: Schema.optional(Schema.String.check(Schema.isMaxLength(12_000))),
  targetVersion: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  forceFullOutput: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(320))),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }))),
});

export const NukoBotRecipe = Tool.make("t3_bot_recipe", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Manage and run versioned deterministic read+project+diff recipes (or run up to 8 authorized read steps in one batch call). Actions: list, propose (draft/version specJson with steps of kind bot_memory_read|knowledge_search|file_read|project_snapshot), test (dry-run), adopt, run (returns unchanged:true or only changed steps), batch, rollback, invalidate.",
  parameters: RecipeParameters,
  success: Schema.Struct({
    ok: Schema.Boolean,
    summary: Schema.String,
    dataJson: Schema.String,
  }),
})
  .annotate(Tool.Title, "Manage deterministic bot recipes")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  // Off the Bot's list: no Bot used recipes; routines cover recurring checks.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromAll);

const makeAuthorizedRecipeExecutor = (input: {
  readonly callerId: ThreadId;
  readonly allowedProjectIds: ReadonlyArray<ProjectId>;
  readonly rsi: RsiService.RsiService["Service"];
  readonly botService: BotService.BotService["Service"];
  readonly sql?: SqlClient.SqlClient | undefined;
  readonly runFileRead: (
    params: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, NukoRsiError>;
}): RecipeStepExecutor => ({
  executeStep: Effect.fn("NukoRsi.executeRecipeStep")(function* (
    botThreadId: ThreadId,
    step: RecipeStepSpec,
  ) {
    const params = step.params ?? {};
    switch (step.kind) {
      case "bot_memory_read": {
        const files = yield* input.botService
          .readFiles({ threadId: botThreadId })
          .pipe(Effect.mapError((err) => new NukoRsiError({ message: err.message })));
        const rawSections = Array.isArray(params["sections"])
          ? params["sections"].filter((s): s is string => typeof s === "string")
          : ["instructions", "noteSlugs"];
        const sectionSet = new Set(rawSections);
        const out: Record<string, unknown> = {};
        if (sectionSet.has("instructions")) out["instructions"] = files.preferences;
        if (sectionSet.has("noteSlugs")) out["noteSlugs"] = files.notes.map((n) => n.slug);
        if (sectionSet.has("notes")) out["notes"] = files.notes;
        return out;
      }
      case "knowledge_search": {
        const query =
          typeof params["query"] === "string" && params["query"].trim().length > 0
            ? params["query"].trim().slice(0, 320)
            : "";
        if (query === "") {
          return yield* new NukoRsiError({
            message: `Step "${step.id}" (knowledge_search) requires a non-empty params.query.`,
          });
        }
        const limit =
          typeof params["limit"] === "number" && Number.isFinite(params["limit"])
            ? Math.min(20, Math.max(1, Math.round(params["limit"])))
            : 8;
        const entries = yield* input.rsi.knowledge.search({
          botThreadId: input.callerId,
          allowedProjectIds: input.allowedProjectIds,
          query,
          includeStale: params["includeStale"] === true,
          limit,
        });
        return entries.map((e) => ({
          id: e.id,
          topic: e.topic,
          claim: e.claim,
          scope: e.scope,
          effectiveConfidence: e.effectiveConfidence,
          status: e.status,
        }));
      }
      case "file_read": {
        return yield* input.runFileRead(params);
      }
      case "project_snapshot": {
        if (input.sql !== undefined) {
          const sql = input.sql;
          yield* ensureRsiTables(sql).pipe(
            Effect.mapError((err) => new NukoRsiError({ message: err.message })),
          );
          const [openWeaknesses, activeExperiments, telemetry] = yield* Effect.all([
            sql<{
              readonly id: string;
              readonly title: string;
              readonly priority_score: number;
            }>`
              SELECT id, title, priority_score
              FROM nuko_rsi_weaknesses
              WHERE bot_thread_id = ${input.callerId}
                AND status = 'open'
              ORDER BY priority_score DESC, updated_at DESC, id ASC
            `,
            sql<{
              readonly id: string;
              readonly title: string;
              readonly stage: string;
            }>`
              SELECT id, title, stage
              FROM nuko_rsi_improvements
              WHERE bot_thread_id = ${input.callerId}
                AND stage IN ('experimenting', 'verified')
              ORDER BY updated_at DESC, id ASC
            `,
            readTelemetrySummary(sql, input.callerId, 168),
          ]).pipe(Effect.mapError((err) => new NukoRsiError({ message: err.message })));
          return {
            openWeaknesses: openWeaknesses.map((w) => ({
              id: w.id,
              title: w.title,
              priorityScore: w.priority_score,
            })),
            activeExperiments: activeExperiments.map((i) => ({
              id: i.id,
              title: i.title,
              stage: i.stage,
            })),
            todayUsdCost: telemetry.todayUsdCost,
            cacheHitRate: telemetry.cacheHitRate ?? 0,
          };
        }
        const snap = yield* input.rsi.getBotSnapshot(input.callerId);
        return {
          openWeaknesses: snap.weaknesses
            .filter((w) => w.status === "open")
            .map((w) => ({ id: w.id, title: w.title, priorityScore: w.priorityScore })),
          activeExperiments: snap.improvements
            .filter((i) => i.stage === "experimenting" || i.stage === "verified")
            .map((i) => ({ id: i.id, title: i.title, stage: i.stage })),
          todayUsdCost: snap.telemetry.todayUsdCost,
          cacheHitRate: snap.telemetry.cacheHitRate ?? 0,
        };
      }
    }
  }),
});

const ensureCustomRoutineOwnedByBot = Effect.fn("NukoRsi.ensureCustomRoutineOwnedByBot")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  taskId: string,
) {
  const tables = new Set(
    (yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name IN ('nuko_routines', 'nuko_morning_brief', 'nuko_voice_check')
      `).map((r) => r.name),
  );
  if (!tables.has("nuko_routines")) {
    return yield* new NukoRsiError({
      message: `Routine "${taskId}" cannot be verified because routine tables are unavailable.`,
    });
  }
  const owners = yield* sql<{ readonly bot_thread_id: string; readonly kind: string | null }>`
      SELECT bot_thread_id, kind FROM nuko_routines WHERE task_id = ${taskId} LIMIT 1
    `;
  const owner = owners[0];
  if (owner === undefined || owner.bot_thread_id !== botThreadId) {
    return yield* new NukoRsiError({
      message: `Routine "${taskId}" does not belong to this Bot.`,
    });
  }
  if (owner.kind !== null) {
    return yield* new NukoRsiError({
      message: `Built-in routine "${taskId}" (${owner.kind}) cannot be bound to a custom pre-check recipe.`,
    });
  }
  if (tables.has("nuko_morning_brief")) {
    const briefRows = yield* sql<{ readonly hit: number }>`
        SELECT 1 AS hit FROM nuko_morning_brief WHERE task_id = ${taskId} LIMIT 1
      `;
    if (briefRows.length > 0) {
      return yield* new NukoRsiError({
        message: `Morning brief routine "${taskId}" cannot be bound to a custom pre-check recipe.`,
      });
    }
  }
  if (tables.has("nuko_voice_check")) {
    const voiceRows = yield* sql<{ readonly hit: number }>`
        SELECT 1 AS hit FROM nuko_voice_check WHERE task_id = ${taskId} LIMIT 1
      `;
    if (voiceRows.length > 0) {
      return yield* new NukoRsiError({
        message: `Voice check routine "${taskId}" cannot be bound to a custom pre-check recipe.`,
      });
    }
  }
});

/**
 * Authorized activation path for binding an adopted, shadow-verified pre-check recipe to a
 * Bot's own custom routine. Verifies routine ownership, recipe adoption, parameter safety, and
 * exact (taskId, recipeVersion) shadow equivalence before persisting the binding.
 */
export const bindRoutinePreCheckForBot = Effect.fn("NukoRsi.bindRoutinePreCheckForBot")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly taskId: string;
    readonly recipeId: string;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
    readonly enabled?: boolean | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  yield* ensureCustomRoutineOwnedByBot(sql, input.botThreadId, input.taskId);

  const recipeRows = yield* sql<{
    readonly id: string;
    readonly status: string;
    readonly current_version: number;
    readonly spec_json: string;
  }>`
    SELECT id, status, current_version, spec_json
    FROM nuko_rsi_recipes
    WHERE id = ${input.recipeId} AND bot_thread_id = ${input.botThreadId}
    LIMIT 1
  `;
  const recipe = recipeRows[0];
  if (recipe === undefined) {
    return yield* new NukoRsiError({
      message: `Recipe "${input.recipeId}" not found for this Bot.`,
    });
  }
  if (recipe.status !== "adopted") {
    return yield* new NukoRsiError({
      message: `Recipe "${recipe.id}" has status "${recipe.status}"; adopt it before binding as a routine pre-check.`,
    });
  }
  const validated = validateRecipeSpec(parseRsiJsonObject(recipe.spec_json));
  if (!validated.ok) {
    return yield* new NukoRsiError({
      message: `Stored recipe spec is invalid: ${validated.reason}`,
    });
  }
  const materialized = materializeRecipeSteps(validated.spec, input.params);
  if (!materialized.ok) {
    return yield* new NukoRsiError({ message: materialized.reason });
  }
  const paramsHash = computeCanonicalJsonHash(input.params ?? {});
  const routineDefinitionHash = yield* readRoutineDefinitionHash(sql, input.taskId);
  const shadowEval = yield* readShadowPromotionEvaluation(sql, {
    botThreadId: input.botThreadId,
    recipeId: recipe.id,
    taskId: input.taskId,
    recipeVersion: recipe.current_version,
    paramsHash,
    routineDefinitionHash,
  });
  if (!shadowEval.canPromote) {
    return yield* new NukoRsiError({
      message: `Recipe "${recipe.id}" v${recipe.current_version} cannot be bound to "${input.taskId}": ${shadowEval.reason}`,
    });
  }
  return yield* upsertRoutinePreCheckBinding(sql, {
    taskId: input.taskId,
    botThreadId: input.botThreadId,
    preCheckRecipeId: recipe.id,
    params: input.params ?? {},
    routineDefinitionHash,
    enabled: input.enabled,
  });
});

/**
 * Atomically adopts a recipe and binds it as a routine pre-check inside one SQLite transaction.
 * Validates routine ownership, binding parameters, and exact
 * `(taskId, recipeId, recipeVersion, paramsHash, routineDefinitionHash)` shadow evidence before
 * committing either change so a failed bind never leaves a recipe half-adopted.
 */
export const adoptAndBindRoutinePreCheckForBot = Effect.fn(
  "NukoRsi.adoptAndBindRoutinePreCheckForBot",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly taskId: string;
    readonly recipeId: string;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
    readonly enabled?: boolean | undefined;
    readonly minConsecutiveMatches?: number | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* ensureCustomRoutineOwnedByBot(sql, input.botThreadId, input.taskId);

      const recipeRows = yield* sql<{
        readonly id: string;
        readonly spec_json: string;
      }>`
        SELECT id, spec_json
        FROM nuko_rsi_recipes
        WHERE id = ${input.recipeId} AND bot_thread_id = ${input.botThreadId}
        LIMIT 1
      `;
      const recipeRow = recipeRows[0];
      if (recipeRow === undefined) {
        return yield* new NukoRsiError({
          message: `Recipe "${input.recipeId}" not found for this Bot.`,
        });
      }
      const validated = validateRecipeSpec(parseRsiJsonObject(recipeRow.spec_json));
      if (!validated.ok) {
        return yield* new NukoRsiError({
          message: `Stored recipe spec is invalid: ${validated.reason}`,
        });
      }
      const materialized = materializeRecipeSteps(validated.spec, input.params);
      if (!materialized.ok) {
        return yield* new NukoRsiError({ message: materialized.reason });
      }

      const paramsHash = computeCanonicalJsonHash(input.params ?? {});
      const routineDefinitionHash = yield* readRoutineDefinitionHash(sql, input.taskId);
      const adopted = yield* adoptRecipeInTx(sql, {
        botThreadId: input.botThreadId,
        recipeId: input.recipeId,
        taskId: input.taskId,
        paramsHash,
        routineDefinitionHash,
        minConsecutiveMatches: input.minConsecutiveMatches,
        nowIso,
      });

      const shadowEval = yield* readShadowPromotionEvaluation(sql, {
        botThreadId: input.botThreadId,
        recipeId: adopted.summary.id,
        taskId: input.taskId,
        recipeVersion: adopted.version,
        paramsHash,
        routineDefinitionHash,
        minConsecutiveMatches: input.minConsecutiveMatches,
      });
      if (!shadowEval.canPromote) {
        return yield* new NukoRsiError({
          message: `Recipe "${adopted.summary.id}" v${adopted.version} cannot be bound to "${input.taskId}": ${shadowEval.reason}`,
        });
      }

      const binding = yield* upsertRoutinePreCheckBindingInTx(sql, {
        taskId: input.taskId,
        botThreadId: input.botThreadId,
        preCheckRecipeId: adopted.summary.id,
        params: input.params ?? {},
        routineDefinitionHash,
        enabled: input.enabled,
        nowIso,
      });
      return { recipe: adopted.summary, binding };
    }),
  );
});

export const unbindRoutinePreCheckForBot = Effect.fn("NukoRsi.unbindRoutinePreCheckForBot")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly botThreadId: ThreadId;
      readonly taskId: string;
    },
  ) {
    yield* ensureRsiTables(sql);
    const existing = yield* getRoutinePreCheckBinding(sql, input.taskId);
    if (existing !== null && existing.botThreadId !== input.botThreadId) {
      return yield* new NukoRsiError({
        message: `Pre-check binding for routine "${input.taskId}" does not belong to this Bot.`,
      });
    }
    yield* removeRoutinePreCheckBinding(sql, input.taskId);
  },
);

const ensureComparableScheduledRoutine = Effect.fn("NukoRsi.ensureComparableScheduledRoutine")(
  function* (sql: SqlClient.SqlClient, taskId: string) {
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'scheduled_tasks'
    `;
    if (tables.length === 0) return;
    const rows = yield* sql<{
      readonly schedule_json: string | null;
      readonly prompt: string | null;
    }>`
      SELECT schedule_json, prompt
      FROM scheduled_tasks
      WHERE task_id = ${taskId}
      LIMIT 1
    `;
    const task = rows[0];
    if (task === undefined) return;
    if (task.prompt === catchUpRoutinePrompt) {
      return yield* new NukoRsiError({
        message: `Catch-up routine "${taskId}" cannot use custom pre-check shadow verification.`,
      });
    }
    const schedule = task.schedule_json !== null ? parseRsiJsonObject(task.schedule_json) : null;
    if (schedule?.["type"] === "webhook" || schedule?.["type"] === "once") {
      return yield* new NukoRsiError({
        message: `Routine "${taskId}" (${String(schedule["type"])}) is not a comparable recurring scheduled routine.`,
      });
    }
  },
);

/**
 * Registers a server-owned shadow watch so future scheduled launches of `taskId` capture
 * candidate pre-check predictions server-side and compare them automatically on settlement.
 */
export const registerRoutinePreCheckShadowWatchForBot = Effect.fn(
  "NukoRsi.registerRoutinePreCheckShadowWatchForBot",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly taskId: string;
    readonly recipeId: string;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
    readonly enabled?: boolean | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  yield* ensureCustomRoutineOwnedByBot(sql, input.botThreadId, input.taskId);
  yield* ensureComparableScheduledRoutine(sql, input.taskId);

  const recipeRows = yield* sql<{
    readonly id: string;
    readonly status: string;
    readonly current_version: number;
    readonly spec_json: string;
    readonly last_outcome: string | null;
    readonly shadow_rejected_version: number | null;
  }>`
    SELECT id, status, current_version, spec_json, last_outcome, shadow_rejected_version
    FROM nuko_rsi_recipes
    WHERE id = ${input.recipeId} AND bot_thread_id = ${input.botThreadId}
    LIMIT 1
  `;
  const recipe = recipeRows[0];
  if (recipe === undefined) {
    return yield* new NukoRsiError({
      message: `Recipe "${input.recipeId}" not found for this Bot.`,
    });
  }
  if (recipe.status === "invalidated" || recipe.status === "rolled_back") {
    return yield* new NukoRsiError({
      message: `Recipe "${recipe.id}" (${recipe.status}) cannot be watched in shadow mode; propose a new version first.`,
    });
  }
  if (
    yield* isRecipeVersionShadowRejected(sql, {
      botThreadId: input.botThreadId,
      recipeId: recipe.id,
      recipeVersion: recipe.current_version,
      lastOutcome: recipe.last_outcome,
      shadowRejectedVersion: recipe.shadow_rejected_version,
    })
  ) {
    return yield* new NukoRsiError({
      message: `Recipe "${recipe.id}" v${recipe.current_version} was shadow-rejected; propose a new version first.`,
    });
  }
  const validated = validateRecipeSpec(parseRsiJsonObject(recipe.spec_json));
  if (!validated.ok) {
    return yield* new NukoRsiError({
      message: `Stored recipe spec is invalid: ${validated.reason}`,
    });
  }
  const materialized = materializeRecipeSteps(validated.spec, input.params);
  if (!materialized.ok) {
    return yield* new NukoRsiError({ message: materialized.reason });
  }
  const routineDefinitionHash = yield* readRoutineDefinitionHash(sql, input.taskId);
  return yield* registerRoutinePreCheckShadowWatch(sql, {
    taskId: input.taskId,
    recipeId: recipe.id,
    botThreadId: input.botThreadId,
    recipeVersion: recipe.current_version,
    params: input.params ?? {},
    routineDefinitionHash,
    enabled: input.enabled,
  });
});

/**
 * Server-owned shadow verification reconciliation for an existing settled routine occurrence.
 * Never trusts caller-supplied `actualOutcome` or `previousStepHashes`: looks up the actual
 * `nuko_routine_runs` row and server-captured launch prediction in
 * `nuko_rsi_routine_precheck_shadow_pending`, failing closed when either is missing or mismatched.
 */
export const verifyRoutinePreCheckShadowForBot = Effect.fn(
  "NukoRsi.verifyRoutinePreCheckShadowForBot",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly taskId: string;
    readonly occurrenceId: string;
    readonly runtimeParams?: Readonly<Record<string, unknown>> | undefined;
    readonly minConsecutiveMatches?: number | undefined;
  },
) {
  if (
    ("actualOutcome" in input &&
      (input as { readonly actualOutcome?: unknown }).actualOutcome !== undefined) ||
    ("previousStepHashes" in input &&
      (input as { readonly previousStepHashes?: unknown }).previousStepHashes !== undefined)
  ) {
    return yield* new NukoRsiError({
      message:
        "Shadow verification is server-owned and rejects caller-supplied actualOutcome or previousStepHashes.",
    });
  }
  yield* ensureRsiTables(sql);
  yield* ensureCustomRoutineOwnedByBot(sql, input.botThreadId, input.taskId);
  yield* ensureComparableScheduledRoutine(sql, input.taskId);

  const occurrenceId = input.occurrenceId.trim();
  if (occurrenceId === "") {
    return yield* new NukoRsiError({
      message: "Shadow verification requires a non-empty occurrenceId.",
    });
  }
  if (occurrenceId.endsWith(":manual") || occurrenceId.includes(":webhook:")) {
    return yield* new NukoRsiError({
      message: `Occurrence "${occurrenceId}" is not a comparable scheduled run.`,
    });
  }

  const runTable = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name = 'nuko_routine_runs'
  `;
  if (runTable.length === 0) {
    return yield* new NukoRsiError({
      message: `Occurrence "${occurrenceId}" cannot be verified because routine run records are unavailable.`,
    });
  }

  const occRows = yield* sql<{
    readonly occurrence_id: string;
    readonly task_id: string;
    readonly state: string;
    readonly result_kind: string | null;
    readonly settled_at: string | null;
  }>`
    SELECT occurrence_id, task_id, state, result_kind, settled_at
    FROM nuko_routine_runs
    WHERE occurrence_id = ${occurrenceId}
      AND task_id = ${input.taskId}
    LIMIT 1
  `;
  const occRow = occRows[0];
  if (occRow === undefined) {
    return yield* new NukoRsiError({
      message: `Occurrence "${occurrenceId}" not found for routine "${input.taskId}".`,
    });
  }
  if (occRow.state !== "settled" || occRow.result_kind === null) {
    return yield* new NukoRsiError({
      message: `Occurrence "${occurrenceId}" is not settled (state="${occRow.state}"); wait for server settlement before shadow verification.`,
    });
  }

  const serverActualOutcome = mapRoutineResultKindToShadowOutcome(occRow.result_kind);
  if (serverActualOutcome === null) {
    return yield* new NukoRsiError({
      message: `Occurrence "${occurrenceId}" has unrecognized settlement result "${occRow.result_kind}".`,
    });
  }

  const pending = yield* findPendingRoutineShadowPrediction(sql, {
    occurrenceId,
    taskId: input.taskId,
    recipeId: input.recipeId,
    botThreadId: input.botThreadId,
  });
  if (pending === null) {
    return yield* new NukoRsiError({
      message: `No server-captured launch prediction exists for occurrence "${occurrenceId}" and recipe "${input.recipeId}". Register a shadow watch before the scheduled run launches.`,
    });
  }

  if (input.runtimeParams !== undefined) {
    const requestedParamsHash = computeCanonicalJsonHash(input.runtimeParams);
    if (requestedParamsHash !== pending.paramsHash) {
      return yield* new NukoRsiError({
        message: `Requested runtime parameters do not match the server-captured shadow launch prediction for occurrence "${occurrenceId}".`,
      });
    }
  }

  const currentRoutineDefinitionHash = yield* readRoutineDefinitionHash(sql, input.taskId);
  if (pending.routineDefinitionHash !== currentRoutineDefinitionHash) {
    return yield* new NukoRsiError({
      message: `Routine "${input.taskId}" definition changed since occurrence "${occurrenceId}" launched; re-verify under the current routine definition.`,
    });
  }

  const nowIso = occRow.settled_at ?? DateTime.formatIso(yield* DateTime.now);
  const recorded = yield* recordShadowComparison(sql, {
    botThreadId: input.botThreadId,
    recipeId: pending.recipeId,
    recipeVersion: pending.recipeVersion,
    taskId: input.taskId,
    occurrenceId,
    paramsHash: pending.paramsHash,
    routineDefinitionHash: pending.routineDefinitionHash,
    predictedDecision: pending.predictedDecision,
    actualOutcome: serverActualOutcome,
    snapshotHash: pending.snapshotHash,
    detail: pending.detail,
    minConsecutiveMatches: input.minConsecutiveMatches,
    createdAt: nowIso,
  });

  if (pending.settledAt === null) {
    yield* sql`
      UPDATE nuko_rsi_routine_precheck_shadow_pending
      SET settled_at = ${nowIso}
      WHERE occurrence_id = ${occurrenceId}
        AND recipe_id = ${pending.recipeId}
        AND settled_at IS NULL
    `;
  }

  return {
    predictedDecision: pending.predictedDecision,
    actualOutcome: serverActualOutcome,
    snapshotHash: pending.snapshotHash,
    run: recorded.run,
    evaluation: recorded.evaluation,
  };
});

const parseOptionalRuntimeParams = (
  specJson: string | undefined,
):
  | {
      readonly ok: true;
      readonly params: Readonly<Record<string, unknown>> | undefined;
      readonly raw: Readonly<Record<string, unknown>> | undefined;
    }
  | { readonly ok: false; readonly reason: string } => {
  if (specJson === undefined) return { ok: true, params: undefined, raw: undefined };
  const parsed = parseRsiJsonObject(specJson);
  if (parsed === null) {
    return { ok: false, reason: "specJson must be a valid JSON object." };
  }
  const nested = parsed["params"];
  if (nested !== undefined) {
    if (nested === null || typeof nested !== "object" || Array.isArray(nested)) {
      return { ok: false, reason: 'specJson "params" field must be a JSON object.' };
    }
    return {
      ok: true,
      params: nested as Readonly<Record<string, unknown>>,
      raw: parsed,
    };
  }
  return { ok: true, params: parsed, raw: parsed };
};

const nukoBotRecipeAction = Effect.fn("NukoRsi.botRecipeTool")(function* (
  input: typeof RecipeParameters.Type,
) {
  const {
    callerId,
    bots: botService,
    scope,
  } = yield* requireBotCaller("Only a Bot can use t3_bot_recipe.");
  const rsiOpt = yield* Effect.serviceOption(RsiService.RsiService);
  if (Option.isNone(rsiOpt)) {
    return yield* mcpFailure("RSI service is not available on this server.");
  }
  const rsi = rsiOpt.value;
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const caller = yield* threads.getThreadShell(callerId).pipe(Effect.orElseSucceed(() => null));
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const allowedProjectIds: ReadonlyArray<ProjectId> = [
    ...(caller?.projectId != null ? [caller.projectId] : []),
    ...(caller?.botConfig?.projects ?? []).map(
      (project: { readonly projectId: ProjectId }) => project.projectId,
    ),
  ];

  const executor = makeAuthorizedRecipeExecutor({
    callerId,
    allowedProjectIds,
    rsi,
    botService,
    sql: Option.getOrUndefined(sqlOpt),
    runFileRead: (params) => {
      if (Option.isNone(serverConfigOpt)) {
        return Effect.fail(
          new NukoRsiError({
            message: "file_read recipe step is unavailable in this environment.",
          }),
        );
      }
      return decodeFileReadParams(params).pipe(
        Effect.mapError(
          (err) =>
            new NukoRsiError({
              message: `Invalid file_read recipe parameters: ${String(err)}`,
            }),
        ),
        Effect.flatMap((decoded) =>
          Effect.promise(() => import("../fileRead/tool.ts")).pipe(
            Effect.flatMap(({ nukoBotFileRead }) =>
              nukoBotFileRead(decoded).pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                Effect.provideService(BotService.BotService, botService),
                Effect.provideService(ServerConfig.ServerConfig, serverConfigOpt.value),
                Effect.mapError((err) => new NukoRsiError({ message: err.message })),
              ),
            ),
          ),
        ),
      );
    },
  });

  switch (input.action) {
    case "list": {
      if (input.recipeId !== undefined && input.specJson !== undefined && Option.isSome(sqlOpt)) {
        const parsed = parseRsiJsonObject(input.specJson);
        if (parsed !== null && parsed["shadowStatus"] === true) {
          const taskId = typeof parsed["taskId"] === "string" ? parsed["taskId"] : undefined;
          const rawParams = parsed["params"];
          const params =
            rawParams !== null && typeof rawParams === "object" && !Array.isArray(rawParams)
              ? (rawParams as Readonly<Record<string, unknown>>)
              : undefined;
          const evaluation = yield* evaluateShadowPromotion(sqlOpt.value, {
            botThreadId: callerId,
            recipeId: input.recipeId,
            taskId,
            params,
          }).pipe(Effect.mapError(mapErr));
          return {
            ok: true,
            summary: evaluation.reason,
            dataJson: encodeRsiJson(evaluation),
          };
        }
      }
      const recipes = yield* rsi.recipes
        .list(callerId, input.limit ?? 20)
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Found ${recipes.length} deterministic recipe(s).`,
        dataJson: encodeRsiJson(recipes),
      };
    }
    case "propose": {
      if (
        input.name === undefined ||
        input.description === undefined ||
        input.specJson === undefined
      ) {
        return yield* mcpFailure("propose requires name, description, and specJson.");
      }
      const parsed = parseRsiJsonObject(input.specJson);
      if (parsed === null) {
        return yield* mcpFailure("specJson must be a valid JSON object.");
      }
      const recipe = yield* rsi.recipes
        .propose({
          botThreadId: callerId,
          recipeId: input.recipeId,
          name: input.name,
          description: input.description,
          spec: parsed,
          reason: input.reason,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Saved recipe ${recipe.id} v${recipe.version} (${recipe.status}) with ${recipe.stepCount} step(s).`,
        dataJson: encodeRsiJson(recipe),
      };
    }
    case "test": {
      if (input.recipeId === undefined) return yield* mcpFailure("test requires recipeId.");
      const parsedParams = parseOptionalRuntimeParams(input.specJson);
      if (!parsedParams.ok) return yield* mcpFailure(parsedParams.reason);
      if (parsedParams.raw?.["shadowWatch"] === true && Option.isSome(sqlOpt)) {
        const taskId =
          typeof parsedParams.raw["taskId"] === "string" ? parsedParams.raw["taskId"].trim() : "";
        if (taskId === "") {
          return yield* mcpFailure("shadowWatch requires taskId.");
        }
        const watch = yield* registerRoutinePreCheckShadowWatchForBot(sqlOpt.value, {
          botThreadId: callerId,
          taskId,
          recipeId: input.recipeId,
          params: parsedParams.raw["params"] !== undefined ? parsedParams.params : {},
          enabled: parsedParams.raw["enabled"] !== false,
        }).pipe(Effect.mapError(mapErr));
        return {
          ok: true,
          summary: `Registered shadow watch for recipe ${watch.recipeId} v${watch.recipeVersion} on routine ${watch.taskId}.`,
          dataJson: encodeRsiJson(watch),
        };
      }
      if (parsedParams.raw?.["shadowVerify"] === true && Option.isSome(sqlOpt)) {
        if (
          parsedParams.raw["actualOutcome"] !== undefined ||
          parsedParams.raw["previousStepHashes"] !== undefined
        ) {
          return yield* mcpFailure(
            "shadowVerify is server-owned and rejects caller-supplied actualOutcome or previousStepHashes.",
          );
        }
        const taskId =
          typeof parsedParams.raw["taskId"] === "string" ? parsedParams.raw["taskId"].trim() : "";
        const occurrenceId =
          typeof parsedParams.raw["occurrenceId"] === "string"
            ? parsedParams.raw["occurrenceId"].trim()
            : "";
        if (taskId === "" || occurrenceId === "") {
          return yield* mcpFailure("shadowVerify requires taskId and occurrenceId.");
        }
        const shadowRes = yield* verifyRoutinePreCheckShadowForBot(sqlOpt.value, {
          botThreadId: callerId,
          recipeId: input.recipeId,
          taskId,
          occurrenceId,
          runtimeParams: parsedParams.raw["params"] !== undefined ? parsedParams.params : undefined,
        }).pipe(Effect.mapError(mapErr));
        return {
          ok: shadowRes.evaluation.state !== "rejected",
          summary: shadowRes.evaluation.reason,
          dataJson: encodeRsiJson(shadowRes),
        };
      }
      const result =
        parsedParams.params !== undefined && Option.isSome(sqlOpt)
          ? yield* testRecipe(sqlOpt.value, {
              botThreadId: callerId,
              recipeId: input.recipeId,
              executor,
              runtimeParams: parsedParams.params,
            }).pipe(Effect.mapError(mapErr))
          : yield* rsi.recipes
              .test({ botThreadId: callerId, recipeId: input.recipeId, executor })
              .pipe(Effect.mapError(mapErr));
      return {
        ok: result.passed,
        summary: result.superseded
          ? `Recipe ${result.recipeId} v${result.version} dry-run was superseded by v${result.currentVersion} (${result.status}); re-test current revision before adopting.`
          : "shadowRejected" in result && result.shadowRejected
            ? `Recipe ${result.recipeId} v${result.version} was shadow-rejected and cannot be cleared by re-testing; propose a new version.`
            : result.passed
              ? `Recipe ${result.recipeId} v${result.version} dry-run passed (${result.outputChars} chars, ${result.durationMs}ms).`
              : `Recipe ${result.recipeId} v${result.version} dry-run failed: missing ${result.missingExpected.join(", ")}.`,
        dataJson: encodeRsiJson(result),
      };
    }
    case "adopt": {
      if (input.recipeId === undefined) return yield* mcpFailure("adopt requires recipeId.");
      const parsedOptions = parseOptionalRuntimeParams(input.specJson);
      if (!parsedOptions.ok) return yield* mcpFailure(parsedOptions.reason);
      const taskId =
        typeof parsedOptions.raw?.["taskId"] === "string" &&
        parsedOptions.raw["taskId"].trim().length > 0
          ? parsedOptions.raw["taskId"].trim()
          : undefined;
      const shouldBind =
        parsedOptions.raw?.["bindPreCheck"] === true || parsedOptions.raw?.["bind"] === true;
      if (shouldBind) {
        if (taskId === undefined || Option.isNone(sqlOpt)) {
          return yield* mcpFailure("Binding a pre-check recipe requires taskId and SQLite access.");
        }
        const { recipe, binding } = yield* adoptAndBindRoutinePreCheckForBot(sqlOpt.value, {
          botThreadId: callerId,
          taskId,
          recipeId: input.recipeId,
          params: parsedOptions.raw?.["params"] !== undefined ? parsedOptions.params : {},
        }).pipe(Effect.mapError(mapErr));
        return {
          ok: true,
          summary: `Adopted recipe ${recipe.id} v${recipe.version} and bound pre-check to routine ${binding.taskId}.`,
          dataJson: encodeRsiJson({ recipe, binding }),
        };
      }
      const recipe =
        taskId !== undefined && Option.isSome(sqlOpt)
          ? yield* adoptRecipe(sqlOpt.value, {
              botThreadId: callerId,
              recipeId: input.recipeId,
              taskId,
              params:
                parsedOptions.raw?.["params"] !== undefined ? parsedOptions.params : undefined,
            }).pipe(Effect.mapError(mapErr))
          : yield* rsi.recipes
              .adopt({ botThreadId: callerId, recipeId: input.recipeId })
              .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Adopted recipe ${recipe.id} v${recipe.version}.`,
        dataJson: encodeRsiJson(recipe),
      };
    }
    case "run": {
      if (input.recipeId === undefined) return yield* mcpFailure("run requires recipeId.");
      const parsedParams = parseOptionalRuntimeParams(input.specJson);
      if (!parsedParams.ok) return yield* mcpFailure(parsedParams.reason);
      const result =
        parsedParams.params !== undefined && Option.isSome(sqlOpt)
          ? yield* runRecipe(sqlOpt.value, {
              botThreadId: callerId,
              recipeId: input.recipeId,
              executor,
              forceFullOutput: input.forceFullOutput,
              runtimeParams: parsedParams.params,
            }).pipe(Effect.mapError(mapErr))
          : yield* rsi.recipes
              .run({
                botThreadId: callerId,
                recipeId: input.recipeId,
                executor,
                forceFullOutput: input.forceFullOutput,
              })
              .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: result.summary,
        dataJson: encodeRsiJson(result),
      };
    }
    case "batch": {
      if (input.specJson === undefined) {
        return yield* mcpFailure('batch requires specJson (e.g. {"steps":[...]}).');
      }
      const parsed = parseRsiJsonObject(input.specJson);
      if (parsed === null || !Array.isArray(parsed["steps"])) {
        return yield* mcpFailure('batch specJson must be a JSON object with a "steps" array.');
      }
      const result = yield* rsi.recipes
        .batch({ botThreadId: callerId, steps: parsed["steps"], executor })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Executed ${result.stepCount} authorized read step(s) in 1 round trip (${result.outputChars} chars, ${result.durationMs}ms).`,
        dataJson: encodeRsiJson(result),
      };
    }
    case "rollback": {
      if (input.recipeId === undefined) return yield* mcpFailure("rollback requires recipeId.");
      const recipe = yield* rsi.recipes
        .rollback({
          botThreadId: callerId,
          recipeId: input.recipeId,
          targetVersion: input.targetVersion,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Rolled back recipe ${recipe.id} to v${recipe.version}.`,
        dataJson: encodeRsiJson(recipe),
      };
    }
    case "invalidate": {
      if (input.recipeId === undefined) return yield* mcpFailure("invalidate requires recipeId.");
      const recipe = yield* rsi.recipes
        .invalidate({ botThreadId: callerId, recipeId: input.recipeId, reason: input.reason })
        .pipe(Effect.mapError(mapErr));
      return {
        ok: true,
        summary: `Invalidated recipe ${recipe.id}.`,
        dataJson: encodeRsiJson(recipe),
      };
    }
  }
});

export const nukoBotRsiHandler = McpToolAccess.actsAsCaller(nukoBotRsiAction);
export const nukoBotKnowledgeHandler = McpToolAccess.actsAsCaller(nukoBotKnowledgeAction);
export const nukoBotRecipeHandler = McpToolAccess.actsAsCaller(nukoBotRecipeAction);
