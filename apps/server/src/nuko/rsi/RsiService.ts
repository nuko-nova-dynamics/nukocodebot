import { CommandId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { NukoBotQuestionAnswer } from "@t3tools/contracts/nuko/botChat";
import {
  DEFAULT_RSI_BEHAVIOR_POLICY,
  DEFAULT_RSI_DREAM_POLICY,
  DEFAULT_RSI_MEMORY_POLICY,
  NukoRsiError,
  type RsiAvoidedWorkKind,
  RsiBehaviorPolicy,
  RsiBehaviorStrategyDeltaOp,
  type RsiBotSnapshot,
  type RsiBudgetConfig,
  type RsiDomain,
  RsiDreamPolicy,
  type RsiEvalSuite,
  type RsiEvaluationRun,
  type RsiFleetBotSummary,
  type RsiFleetOverview,
  type RsiFleetUsageReview,
  type RsiHillClimbPoint,
  type RsiImprovement,
  type RsiKnowledgeScope,
  type RsiKnowledgeSourceType,
  RsiMemoryPolicy,
  type RsiMetricBag,
  type RsiPolicyKind,
  type RsiRecipeSummary,
  type RsiWeaknessSource,
} from "@t3tools/contracts/nuko/rsi";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParkedFiber } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { NukoBotChat } from "../botChat/BotChatService.ts";
import { correctionWords, type FoundCorrection } from "../dayReview/corrections.ts";
import { formatOwnerTime } from "../dayReview/time.ts";
import { NukoRestartPause } from "../restartPause.ts";
import { botInstructions } from "../standingRules.ts";
import { chiefBot } from "../tellChief.ts";
import {
  botOf,
  droppedRulesOnCard,
  ensureDroppedRules,
  judgeAgain,
  linkedIdeas,
  rulesCard,
  saveDroppedRules,
  unlinkIdeas,
  type ApprovedRule,
  type DroppedRule,
  type LinkedIdea,
  linkedCards,
  waitingRules,
} from "./approvedRules.ts";
import { makeRsiAutoVerifier, type RsiAutoVerifierDeps } from "./autoVerifier.ts";
import {
  buildRsiRollbackCard,
  interpretRsiApprovalAnswer,
  parseRsiCardSourceKey,
  RSI_APPROVAL_CARD_OPTIONS,
  rsiApprovalSourceKey,
  type RsiCardKind,
} from "./approvalCards.ts";
import {
  computeBehaviorActiveSignature,
  curateBehaviorPolicy,
  dropOp,
  getActiveStrategies,
  isStrategyRetired,
  preserveUtilityOnBehaviorRollback,
  renderActiveBehaviorRulesText,
  scoreBehaviorStrategiesForOutcome,
  takeBackRule,
  weakestRulesToDrop,
} from "./behaviorCurator.ts";
import {
  evaluateDreamEffectiveness,
  incrementDreamReportAppliedCount,
} from "./dreamIntegration.ts";
import { evaluateBehaviorPolicyQuality, runRsiSuiteEvaluation } from "./evaluator.ts";
import { loopModels, modelForAttempt } from "./loopModels.ts";
import { dueForVerdict, keepWaiting, requeueUnjudged } from "./waitingIdeas.ts";
import { hillclimbEvidenceFromPayload, meanOfPerCaseScores } from "./hillclimb.ts";
import {
  appendExperimentLedgerEntry,
  buildHypothesisKey,
  captureEvidenceWatermark,
  checkExperimentLedgerBeforePropose,
  ensureExperimentLedgerTable,
  type ExperimentLedgerVerdict,
  type ExperimentReopenCondition,
  extractEffectivePolicyPatch,
  hashChangePayload,
} from "./experimentLedger.ts";
import {
  assertIndependentVerifier,
  checkRsiAdoptionGate,
  checkRsiExperimentBudget,
  checkRsiSpendBudget,
  classifyRsiRiskTier,
  extractTrustedScorecardMetrics,
  hasProvenMetricCostCut,
  recordAndCheckBotPingPong,
  stripProtectedEvaluatorMetrics,
  type VerifiedScorecardReceipt,
} from "./guardrails.ts";
import {
  findKnowledgeGaps,
  getKnowledge,
  listBotKnowledge,
  recordKnowledge,
  type RecordKnowledgeInput,
  retractKnowledge,
  rollbackKnowledgeVersion,
  searchKnowledge,
  shareKnowledge,
  tokenizeForMatching,
  verifyKnowledge,
} from "./knowledge.ts";
import type { RsiBenchmarkDomain } from "./holdoutCases.ts";
import {
  evaluatePostAdoptionTelemetryDegradation,
  normalizeLiveEvalFingerprint,
  LIVE_RECALL_LINE_CHARS,
  LIVE_RECALL_QUERY_CHARS,
  type LiveMemoryReplayCandidate,
  type RsiAdoptionTelemetrySnapshot,
  type RsiLiveEvalCase,
  type RsiLiveEvalPayload,
  type RsiLiveEvalSource,
  ruleContradictsOwnerCorrection,
  sanitizeLiveEvalText,
} from "./liveReplay.ts";
import { CORRECTION_CAUSES, correctionFingerprint, LESSONS, lessonFor } from "./lessons.ts";
import { correctedAfterNo, untriedLessons } from "./loopHealth.ts";
import {
  type MemoryCandidate,
  proposeAdaptiveMemoryPolicy,
  rankAndReconcileMemories,
} from "./memoryOptimizer.ts";
import {
  adoptRecipe,
  invalidateRecipe,
  proposeRecipe,
  type RecipeStepExecutor,
  rollbackRecipe,
  runAdHocRecipeBatch,
  runRecipe,
  testRecipe,
} from "./recipes.ts";
import {
  activatePolicyVersion,
  attachImprovementVerifierThread,
  bumpImprovementApprovalRevision,
  bumpImprovementRollbackRevision,
  encodeRsiJson,
  ensureRsiTables,
  findNextQueuedEvaluatableImprovement,
  getActiveBehaviorPolicy,
  getActiveDreamPolicy,
  getActiveMemoryPolicy,
  getActivePolicyCheckpoint,
  getImprovement,
  getImprovementApprovalMeta,
  getRsiBudget,
  insertEvaluationRun,
  insertImprovement,
  listActiveImprovementsAllBots,
  listDreamReports,
  listEvaluations,
  listImprovements,
  listKnownRsiBotIds,
  listLiveEvalCases,
  listPolicyCheckpoints,
  listRecipeSummaries,
  readRecipeTotals,
  listWeaknesses,
  readLiveEvalPoolWatermark,
  readRsiExperimentTelemetry24h,
  readTelemetrySummary,
  readTelemetryWindowMetrics,
  recordAvoidedWorkRow,
  recordCorrectionOnce,
  saveImprovement,
  savePolicyCheckpoint,
  setImprovementApprovalQuestionId,
  setImprovementRollbackQuestionId,
  subscribeAvoidedWorkRecorded,
  updateActivePolicyJson,
  updateWeaknessStatus,
  upsertLiveEvalCase,
  upsertRsiBudget,
  upsertWeakness,
} from "./store.ts";
import {
  handleOrchestrationDomainEventForRsi,
  loadCachedUsageRateTable,
  recordTurnTelemetryAndDetectWeaknesses,
  resolveOwningBotThreadId,
} from "./telemetry.ts";
import { makeToolFreeModel } from "./toolFreeModel.ts";
import { readFleetUsageReview } from "./usageReview.ts";
import {
  DEFAULT_PENDING_VERIFICATION_TIMEOUT_MS,
  DEFAULT_RSI_VERIFIER_TIMEOUT_MS,
  type RsiVerifierRunError,
  type RsiVerifierRunResult,
  type RsiVerifierStepOutcome,
  type RsiVerifierUsage,
  getActiveVerifierExecutionElapsedMs,
  isRsiVerifierPrompt,
  isVerifierTerminalFailureStatus,
  recordVerifierTelemetryOutcome,
  runRsiVerifierStep,
  selectRsiVerifierRun,
} from "./verifier.ts";
import { ownerWords } from "../owner.ts";

const decodeMemoryPolicyStrict = Schema.decodeUnknownOption(RsiMemoryPolicy);
/**
 * Improvement payloads and snapshots saved before the owner setting name the owner's budget
 * `aboutJulioBudgetChars`; the saved value wins over the one it was merged onto.
 */
const decodeMemoryPolicy = (value: unknown) => {
  if (typeof value !== "object" || value === null || !("aboutJulioBudgetChars" in value))
    return decodeMemoryPolicyStrict(value);
  const { aboutJulioBudgetChars, ...rest } = value as Record<string, unknown>;
  return decodeMemoryPolicyStrict({ ...rest, aboutOwnerBudgetChars: aboutJulioBudgetChars });
};
const decodeDreamPolicy = Schema.decodeUnknownOption(RsiDreamPolicy);
const decodeBehaviorPolicy = Schema.decodeUnknownOption(RsiBehaviorPolicy);
const decodeBehaviorDeltaOps = Schema.decodeUnknownOption(Schema.Array(RsiBehaviorStrategyDeltaOp));

const NO_FIT = "Cannot fit strategy ";

type RoomForRule =
  | { readonly drops: ReadonlyArray<string> }
  | { readonly keep: ReadonlySet<string> };

const NO_ROOM =
  "This Bot has no room for another rule. Roll back one of its rules first, or answer the card that names the rule it would drop.";

const buildCandidateBehaviorPolicy = (input: {
  readonly currentPolicy: RsiBehaviorPolicy;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly itemId: string;
  readonly behaviorHypothesisText: string | null;
  readonly markHypothesisVerified: boolean;
  readonly room: RoomForRule;
  readonly nowIso: string;
}):
  | { readonly ok: true; readonly policy: RsiBehaviorPolicy }
  | { readonly ok: false; readonly reason: string } => {
  if (input.behaviorHypothesisText !== null) {
    const existingActive = input.currentPolicy.strategies.find(
      (s) => s.id === input.itemId && !isStrategyRetired(s),
    );
    const active = new Set(getActiveStrategies(input.currentPolicy).map(({ id }) => id));
    const drops =
      existingActive !== undefined
        ? []
        : "drops" in input.room
          ? input.room.drops
          : weakestRulesToDrop(
              input.currentPolicy,
              { area: "planning", rule: input.behaviorHypothesisText },
              input.room.keep,
            );
    const curated = curateBehaviorPolicy(
      input.currentPolicy,
      [
        ...drops.filter((id) => active.has(id)).map((id) => dropOp(id, input.itemId)),
        existingActive !== undefined
          ? {
              op: "edit",
              id: input.itemId,
              area: "planning",
              rule: input.behaviorHypothesisText,
              evidenceCount: existingActive.evidenceCount,
              verified: input.markHypothesisVerified,
            }
          : {
              op: "add",
              id: input.itemId,
              area: "planning",
              rule: input.behaviorHypothesisText,
              evidenceCount: 1,
              verified: input.markHypothesisVerified,
            },
      ],
      input.nowIso,
    );
    if (curated.ok ? curated.autoRetiredBudgetIds.length > 0 : curated.reason.startsWith(NO_FIT))
      return { ok: false, reason: NO_ROOM };
    if (!curated.ok) return curated;
    const decoded = decodeBehaviorPolicy(curated.policy);
    return Option.isSome(decoded)
      ? { ok: true, policy: decoded.value }
      : {
          ok: false,
          reason: "Invalid behavior policy payload: values failed RsiBehaviorPolicy schema bounds.",
        };
  }

  if (Object.prototype.hasOwnProperty.call(input.payload, "deltaOps")) {
    const decodedOps = decodeBehaviorDeltaOps(input.payload["deltaOps"]);
    if (Option.isNone(decodedOps)) {
      return {
        ok: false,
        reason: "Invalid behavior deltaOps payload: expected add, edit, or retire operations.",
      };
    }
    const hasMaxActive = Object.prototype.hasOwnProperty.call(input.payload, "maxActiveStrategies");
    const hasMaxChars = Object.prototype.hasOwnProperty.call(
      input.payload,
      "maxTotalStrategyChars",
    );
    const maxActiveStrategies =
      typeof input.payload["maxActiveStrategies"] === "number"
        ? input.payload["maxActiveStrategies"]
        : undefined;
    const maxTotalStrategyChars =
      typeof input.payload["maxTotalStrategyChars"] === "number"
        ? input.payload["maxTotalStrategyChars"]
        : undefined;
    if (
      (hasMaxActive && maxActiveStrategies === undefined) ||
      (hasMaxChars && maxTotalStrategyChars === undefined)
    ) {
      return {
        ok: false,
        reason: "Invalid behavior policy budget overrides: expected integers.",
      };
    }
    const budgetOverrides =
      maxActiveStrategies !== undefined || maxTotalStrategyChars !== undefined
        ? {
            ...(maxActiveStrategies === undefined ? {} : { maxActiveStrategies }),
            ...(maxTotalStrategyChars === undefined ? {} : { maxTotalStrategyChars }),
          }
        : undefined;
    const curated = curateBehaviorPolicy(
      input.currentPolicy,
      decodedOps.value,
      input.nowIso,
      budgetOverrides,
    );
    if (!curated.ok) return curated;
    const decoded = decodeBehaviorPolicy(curated.policy);
    return Option.isSome(decoded)
      ? { ok: true, policy: decoded.value }
      : {
          ok: false,
          reason: "Invalid behavior policy payload: values failed RsiBehaviorPolicy schema bounds.",
        };
  }

  const decoded = decodeBehaviorPolicy({
    ...input.currentPolicy,
    ...(input.payload as Partial<RsiBehaviorPolicy>),
  });
  return Option.isSome(decoded)
    ? { ok: true, policy: decoded.value }
    : {
        ok: false,
        reason: "Invalid behavior policy payload: values failed RsiBehaviorPolicy schema bounds.",
      };
};

const makeId = (prefix: string) =>
  SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.map((uuid) => `${prefix}-${uuid.replaceAll("-", "").slice(0, 12)}`),
  );

const parsePayload = <T>(raw: string): Partial<T> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Partial<T>)
      : {};
  } catch {
    return {};
  }
};

const computeCooldownIso = (nowMs: number, failureCount: number): string => {
  const hours = Math.min(168, 12 * Math.pow(2, Math.max(0, failureCount - 1)));
  return DateTime.formatIso(DateTime.makeUnsafe(nowMs + hours * 3_600_000));
};

const suiteForDomain = (domain: RsiDomain): RsiEvalSuite => {
  switch (domain) {
    case "memory":
      return "memory";
    case "dreaming":
      return "dreaming";
    case "knowledge":
      return "knowledge";
    case "behavior":
      return "behavior";
    case "software":
      return "software";
    case "meta_rsi":
      return "all";
  }
};

const suiteForArtifactOrDomain = (targetArtifact: string, domain: RsiDomain): RsiEvalSuite => {
  if (targetArtifact === "policy:memory") return "memory";
  if (targetArtifact === "policy:dream") return "dreaming";
  if (targetArtifact === "policy:behavior") return "behavior";
  return suiteForDomain(domain);
};

const STALE_EXPERIMENT_MS = 24 * 3_600_000;

export interface RsiProposeImprovementInput {
  readonly botThreadId: ThreadId;
  readonly weaknessId?: string | null;
  readonly domain: RsiDomain;
  readonly title: string;
  readonly hypothesis: string;
  readonly targetArtifact: string;
  readonly changeSummary: string;
  readonly changePayload?: Record<string, unknown>;
  readonly touchedPaths?: ReadonlyArray<string>;
  readonly ownerReopen?: boolean;
}

export interface RsiStartExperimentInput {
  readonly botThreadId: ThreadId;
  readonly improvementId: string;
  readonly recursionDepth?: number;
  readonly workerThreadId?: string | null;
  readonly worktreePath?: string | null;
  readonly prUrl?: string | null;
  readonly commitSha?: string | null;
}

export interface RsiEvaluateImprovementInput {
  readonly botThreadId: ThreadId;
  readonly improvementId: string;
  readonly suite?: RsiEvalSuite;
  readonly externalBaselineMetrics?: RsiMetricBag;
  readonly externalCandidateMetrics?: RsiMetricBag;
  readonly externalBaselineScore?: number;
  readonly externalCandidateScore?: number;
  readonly verifiedScorecard?: VerifiedScorecardReceipt;
  readonly failingTestBeforeFix?: boolean;
  readonly passingTestAfterFix?: boolean;
}

export interface RsiVerifyImprovementInput {
  readonly botThreadId: ThreadId;
  readonly improvementId: string;
  readonly verifierThreadId: string;
  readonly verifierModel?: string | null;
  readonly authorModel?: string | null;
  readonly verdict: "approved" | "rejected";
  readonly notes?: string | null;
  readonly verifierRunRequestedAtIso?: string | undefined;
  readonly expectUnboundAtRevision?: number | undefined;
}

export interface RsiRunVerificationInput {
  readonly botThreadId: ThreadId;
  readonly improvementId: string;
  readonly run: (
    item: RsiImprovement,
    onUsage: (usage: RsiVerifierUsage) => void,
  ) => Effect.Effect<RsiVerifierRunResult, RsiVerifierRunError>;
  readonly timeoutMs?: number | undefined;
  readonly verifierThreadId?: string | null | undefined;
  readonly verifierModel?: string | null | undefined;
  readonly automatic?: boolean | undefined;
}

export interface RsiRecordVerifierFailureInput {
  readonly botThreadId: ThreadId;
  readonly improvementId: string;
  readonly outcome: "timed_out" | "failed";
  readonly reason: string;
  readonly durationMs: number;
  readonly verifierThreadId?: string | null | undefined;
  readonly verifierModel?: string | null | undefined;
  readonly expectedApprovalRevision?: number | undefined;
  readonly expectedVerifierThreadId?: string | undefined;
  readonly expectedVerifierRunId?: string | undefined;
  readonly expectUnboundAtRevision?: number | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly usdCost?: number | null | undefined;
}

export interface RsiExpectedCardGuard {
  readonly kind: RsiCardKind;
  readonly questionId: string;
  readonly revision: number;
}

export interface RsiApplyApprovalCardAnswerInput {
  readonly kind?: RsiCardKind | undefined;
  readonly botThreadId: ThreadId;
  readonly improvementId: string;
  readonly questionId: string;
  readonly revision: number;
  readonly answer: NukoBotQuestionAnswer;
}

export interface RsiDismissApprovalCardInput {
  readonly kind: RsiCardKind;
  readonly botThreadId: ThreadId;
  readonly improvementId: string;
  readonly questionId: string;
  readonly revision: number;
}

export interface RsiApplyApprovalCardAnswerResult {
  readonly status:
    | "applied"
    | "rejected"
    | "rolled_back"
    | "kept_active"
    | "already_settled"
    | "ambiguous"
    | "failed";
  readonly note?: string | undefined;
}

export interface RsiServiceOptions {
  readonly verifierTimeoutMs?: number | undefined;
  readonly pendingVerificationTimeoutMs?: number | undefined;
  readonly runVerifier?: RsiRunVerificationInput["run"] | undefined;
}

export interface RsiAdoptImprovementInput {
  readonly botThreadId: ThreadId;
  readonly improvementId: string;
  readonly ownerApproved?: boolean;
  readonly ownerOverride?: boolean;
  readonly reason?: string;
  readonly expectedCard?: RsiExpectedCardGuard | undefined;
}

export interface RsiServiceShape {
  readonly getBotSnapshot: (botThreadId: ThreadId) => Effect.Effect<RsiBotSnapshot, NukoRsiError>;
  readonly subscribe: (botThreadId: ThreadId) => Stream.Stream<RsiBotSnapshot, NukoRsiError>;
  readonly fleetOverview: () => Effect.Effect<RsiFleetOverview, NukoRsiError>;
  readonly usageReview: (options?: {
    readonly windowHours?: number | undefined;
  }) => Effect.Effect<RsiFleetUsageReview, NukoRsiError>;
  readonly updateBudget: (
    botThreadId: ThreadId,
    patch: Partial<Omit<RsiBudgetConfig, "botThreadId" | "updatedAt">>,
  ) => Effect.Effect<RsiBudgetConfig, NukoRsiError>;
  readonly dismissWeakness: (
    botThreadId: ThreadId,
    weaknessId: string,
    reopen?: boolean,
  ) => Effect.Effect<import("@t3tools/contracts/nuko/rsi").RsiWeakness, NukoRsiError>;
  readonly observeWeakness: (input: {
    readonly botThreadId: ThreadId;
    readonly domain: RsiDomain;
    readonly source: RsiWeaknessSource;
    readonly title: string;
    readonly evidence: string;
    readonly fingerprint?: string;
    readonly severity?: number;
  }) => Effect.Effect<import("@t3tools/contracts/nuko/rsi").RsiWeakness, NukoRsiError>;
  readonly recordOwnerCorrection: (
    correction: FoundCorrection,
  ) => Effect.Effect<void, NukoRsiError>;
  readonly reflect: (botThreadId: ThreadId) => Effect.Effect<
    {
      readonly weaknessesFound: number;
      readonly proposalsCreated: number;
      readonly openPrioritized: ReadonlyArray<import("@t3tools/contracts/nuko/rsi").RsiWeakness>;
    },
    NukoRsiError
  >;
  readonly prioritize: (
    botThreadId: ThreadId,
  ) => Effect.Effect<
    ReadonlyArray<import("@t3tools/contracts/nuko/rsi").RsiWeakness>,
    NukoRsiError
  >;
  readonly proposeImprovement: (
    input: RsiProposeImprovementInput,
  ) => Effect.Effect<RsiImprovement, NukoRsiError>;
  readonly startExperiment: (
    input: RsiStartExperimentInput,
  ) => Effect.Effect<RsiImprovement, NukoRsiError>;
  readonly evaluateImprovement: (input: RsiEvaluateImprovementInput) => Effect.Effect<
    {
      readonly improvement: RsiImprovement;
      readonly trainRun: RsiEvaluationRun;
      readonly holdoutRun: RsiEvaluationRun;
    },
    NukoRsiError
  >;
  readonly verifyImprovement: (
    input: RsiVerifyImprovementInput,
  ) => Effect.Effect<RsiImprovement, NukoRsiError>;
  readonly runImprovementVerification: (input: RsiRunVerificationInput) => Effect.Effect<
    {
      readonly improvement: RsiImprovement;
      readonly outcome: RsiVerifierStepOutcome;
    },
    NukoRsiError
  >;
  readonly recordVerifierFailure: (
    input: RsiRecordVerifierFailureInput,
  ) => Effect.Effect<RsiImprovement, NukoRsiError>;
  readonly attachVerifierThread: (input: {
    readonly botThreadId: ThreadId;
    readonly improvementId: string;
    readonly verifierThreadId: string;
    readonly verifierRunId?: string | null | undefined;
    readonly verifierModel?: string | null | undefined;
    readonly expectedApprovalRevision?: number | undefined;
  }) => Effect.Effect<boolean>;
  readonly getVerifierBinding: (
    botThreadId: ThreadId,
    improvementId: string,
  ) => Effect.Effect<{
    readonly verifierThreadId: string | null;
    readonly verifierRunId: string | null;
    readonly approvalRevision: number;
    readonly updatedAt: string;
  } | null>;
  readonly approvedRules: () => Effect.Effect<ReadonlyArray<ApprovedRule> | null, NukoRsiError>;
  readonly askAboutRules: (
    chiefThreadId: ThreadId,
    titles: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly questionId: string; readonly rules: number }, NukoRsiError>;
  readonly requestRollbackApproval: (
    botThreadId: ThreadId,
    improvementId: string,
    reason?: string,
  ) => Effect.Effect<string | null, NukoRsiError>;
  readonly applyApprovalCardAnswer: (
    input: RsiApplyApprovalCardAnswerInput,
  ) => Effect.Effect<RsiApplyApprovalCardAnswerResult>;
  readonly dismissApprovalCard: (
    input: RsiDismissApprovalCardInput,
  ) => Effect.Effect<{ readonly settled: boolean }>;
  readonly adoptImprovement: (
    input: RsiAdoptImprovementInput,
  ) => Effect.Effect<RsiImprovement, NukoRsiError>;
  readonly decideImprovement: (input: {
    readonly botThreadId: ThreadId;
    readonly improvementId: string;
    readonly decision: "approve" | "reject" | "rollback";
    readonly reason?: string;
    readonly expectedCard?: RsiExpectedCardGuard | undefined;
  }) => Effect.Effect<RsiImprovement, NukoRsiError>;
  readonly rollbackImprovement: (
    botThreadId: ThreadId,
    improvementId: string,
    reason: string,
    ownerApproved?: boolean,
    expectedCard?: RsiExpectedCardGuard,
  ) => Effect.Effect<RsiImprovement, NukoRsiError>;
  readonly rollbackPolicy: (
    botThreadId: ThreadId,
    policyKind: RsiPolicyKind,
    version: number,
  ) => Effect.Effect<import("@t3tools/contracts/nuko/rsi").RsiPolicyCheckpoint, NukoRsiError>;
  readonly runEval: (input: {
    readonly botThreadId: ThreadId;
    readonly suite: RsiEvalSuite;
    readonly improvementId?: string;
  }) => Effect.Effect<RsiEvaluationRun, NukoRsiError>;
  readonly reconcile: () => Effect.Effect<{
    readonly expired: number;
    readonly rolledBack: number;
    readonly verifierTimedOut: number;
  }>;
  readonly getActiveMemoryPolicy: (botThreadId: ThreadId) => Effect.Effect<RsiMemoryPolicy>;
  readonly getActiveBehaviorRulesText: (botThreadId: ThreadId) => Effect.Effect<string | null>;
  readonly recordBehaviorStrategyFeedback: (input: {
    readonly botThreadId: ThreadId;
    readonly outcome: "helpful" | "harmful";
    readonly strategyIds?: ReadonlyArray<string> | undefined;
    readonly contextText?: string | undefined;
    readonly matchMode?: "contradiction" | "overlap" | undefined;
    readonly reason?: string | undefined;
  }) => Effect.Effect<
    {
      readonly updatedIds: ReadonlyArray<string>;
      readonly retiredIds: ReadonlyArray<string>;
      readonly policy: RsiBehaviorPolicy;
    },
    NukoRsiError
  >;
  readonly getHeartbeatSummary: (botThreadId: ThreadId) => Effect.Effect<string | null>;
  readonly checkBotPingPong: (
    senderBotId: ThreadId,
    targetBotId: ThreadId,
  ) => Effect.Effect<{ readonly allowed: boolean; readonly reason?: string }>;
  readonly recordRecallStats: (input: {
    readonly botThreadId: ThreadId;
    readonly threadId: ThreadId;
    readonly injectedChars: number;
    readonly staleFiltered: number;
    readonly duplicatesFiltered: number;
    readonly replay?: {
      readonly query: string;
      readonly candidates: ReadonlyArray<LiveMemoryReplayCandidate>;
      readonly selectedCount: number;
      readonly maxAllowedChars?: number | undefined;
    };
  }) => Effect.Effect<void>;
  readonly recordLiveEvalCase: (input: {
    readonly botThreadId: ThreadId;
    readonly domain: RsiBenchmarkDomain;
    readonly source: RsiLiveEvalSource;
    readonly summary: string;
    readonly fingerprint?: string | undefined;
    readonly payload: RsiLiveEvalPayload;
  }) => Effect.Effect<RsiLiveEvalCase, NukoRsiError>;
  readonly listLiveEvalCases: (input: {
    readonly botThreadId: ThreadId;
    readonly domain?: RsiBenchmarkDomain | undefined;
    readonly split?: import("@t3tools/contracts/nuko/rsi").RsiEvalSplit | undefined;
    readonly limit?: number | undefined;
  }) => Effect.Effect<ReadonlyArray<RsiLiveEvalCase>, NukoRsiError>;
  readonly recordAvoidedWork: (input: {
    readonly botThreadId: ThreadId;
    readonly kind: RsiAvoidedWorkKind;
    readonly measuredTokensSaved?: number;
    readonly estimatedTokensSaved?: number;
    readonly estimatedUsdSaved?: number;
    readonly detail?: string;
  }) => Effect.Effect<void>;
  readonly recordStallEvent: (input: {
    readonly botThreadId: ThreadId;
    readonly workerThreadId: ThreadId;
    readonly detail?: string;
  }) => Effect.Effect<void>;
  readonly recipes: {
    readonly list: (
      botThreadId: ThreadId,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<RsiRecipeSummary>, NukoRsiError>;
    readonly propose: (input: {
      readonly botThreadId: ThreadId;
      readonly recipeId?: string | undefined;
      readonly name: string;
      readonly description: string;
      readonly spec: unknown;
      readonly reason?: string | undefined;
    }) => Effect.Effect<RsiRecipeSummary, NukoRsiError>;
    readonly test: (input: {
      readonly botThreadId: ThreadId;
      readonly recipeId: string;
      readonly executor: RecipeStepExecutor;
    }) => Effect.Effect<
      {
        readonly passed: boolean;
        readonly superseded: boolean;
        readonly currentVersion: number;
        readonly recipeId: string;
        readonly version: number;
        readonly status: import("@t3tools/contracts/nuko/rsi").RsiRecipeStatus;
        readonly snapshotHash: string;
        readonly outputChars: number;
        readonly durationMs: number;
        readonly missingExpected: ReadonlyArray<string>;
        readonly results: Record<string, unknown>;
      },
      NukoRsiError
    >;
    readonly adopt: (input: {
      readonly botThreadId: ThreadId;
      readonly recipeId: string;
    }) => Effect.Effect<RsiRecipeSummary, NukoRsiError>;
    readonly run: (input: {
      readonly botThreadId: ThreadId;
      readonly recipeId: string;
      readonly executor: RecipeStepExecutor;
      readonly forceFullOutput?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly recipeId: string;
        readonly name: string;
        readonly version: number;
        readonly unchanged: boolean;
        readonly snapshotHash: string;
        readonly changedStepIds: ReadonlyArray<string>;
        readonly unchangedStepIds: ReadonlyArray<string>;
        readonly estimatedTokensSaved: number;
        readonly durationMs: number;
        readonly summary: string;
        readonly delta?: Readonly<Record<string, unknown>>;
      },
      NukoRsiError
    >;
    readonly batch: (input: {
      readonly botThreadId: ThreadId;
      readonly steps: unknown;
      readonly executor: RecipeStepExecutor;
    }) => Effect.Effect<
      {
        readonly stepCount: number;
        readonly outputChars: number;
        readonly durationMs: number;
        readonly results: Record<string, unknown>;
      },
      NukoRsiError
    >;
    readonly rollback: (input: {
      readonly botThreadId: ThreadId;
      readonly recipeId: string;
      readonly targetVersion?: number | undefined;
    }) => Effect.Effect<RsiRecipeSummary, NukoRsiError>;
    readonly invalidate: (input: {
      readonly botThreadId: ThreadId;
      readonly recipeId: string;
      readonly reason?: string | undefined;
    }) => Effect.Effect<RsiRecipeSummary, NukoRsiError>;
  };
  readonly handleDomainEvent: (
    event: import("@t3tools/contracts/orchestrationV2").OrchestrationV2DomainEvent,
  ) => Effect.Effect<void>;
  readonly knowledge: {
    readonly record: (input: {
      readonly botThreadId: ThreadId;
      readonly scope: RsiKnowledgeScope;
      readonly projectId?: ProjectId | null;
      readonly allowedProjectIds?: ReadonlyArray<ProjectId>;
      readonly topic: string;
      readonly claim: string;
      readonly evidence: ReadonlyArray<string>;
      readonly sourceType: RsiKnowledgeSourceType;
      readonly sourceRef?: string | null;
      readonly confidence: number;
      readonly freshnessDays?: number;
      readonly expiresAt?: string | null;
      readonly originClass?: RecordKnowledgeInput["originClass"];
      readonly sessionKind?: RecordKnowledgeInput["sessionKind"];
      readonly taintedByExternal?: boolean;
    }) => Effect.Effect<
      {
        readonly entry: import("@t3tools/contracts/nuko/rsi").RsiKnowledgeEntry;
        readonly action: "created" | "consolidated" | "contradicted_prior" | "minority_retained";
        readonly contradictedId: string | null;
        readonly minorityHypothesisId?: string | undefined;
      },
      NukoRsiError
    >;
    readonly get: (input: {
      readonly botThreadId: ThreadId;
      readonly allowedProjectIds: ReadonlyArray<ProjectId>;
      readonly knowledgeId: string;
    }) => Effect.Effect<import("@t3tools/contracts/nuko/rsi").RsiKnowledgeEntry, NukoRsiError>;
    readonly search: (input: {
      readonly botThreadId: ThreadId;
      readonly allowedProjectIds: ReadonlyArray<ProjectId>;
      readonly query: string;
      readonly includeStale?: boolean;
      readonly limit?: number;
    }) => Effect.Effect<
      ReadonlyArray<import("@t3tools/contracts/nuko/rsi").RsiKnowledgeEntry>,
      NukoRsiError
    >;
    readonly verify: (input: {
      readonly botThreadId: ThreadId;
      readonly knowledgeId: string;
      readonly confidence?: number;
      readonly addEvidence?: ReadonlyArray<string>;
      readonly freshnessDays?: number;
    }) => Effect.Effect<import("@t3tools/contracts/nuko/rsi").RsiKnowledgeEntry, NukoRsiError>;
    readonly share: (input: {
      readonly botThreadId: ThreadId;
      readonly knowledgeId: string;
      readonly targetScope: "project" | "shared";
      readonly projectId?: ProjectId | null;
      readonly allowedProjectIds?: ReadonlyArray<ProjectId>;
    }) => Effect.Effect<import("@t3tools/contracts/nuko/rsi").RsiKnowledgeEntry, NukoRsiError>;
    readonly retract: (input: {
      readonly botThreadId: ThreadId;
      readonly knowledgeId: string;
      readonly reason: string;
    }) => Effect.Effect<import("@t3tools/contracts/nuko/rsi").RsiKnowledgeEntry, NukoRsiError>;
    readonly rollback: (input: {
      readonly botThreadId: ThreadId;
      readonly knowledgeId: string;
      readonly targetVersion: number;
    }) => Effect.Effect<import("@t3tools/contracts/nuko/rsi").RsiKnowledgeEntry, NukoRsiError>;
    readonly gaps: (
      botThreadId: ThreadId,
      limit?: number,
      allowedProjectIds?: ReadonlyArray<ProjectId>,
    ) => Effect.Effect<
      ReadonlyArray<import("@t3tools/contracts/nuko/rsi").RsiKnowledgeEntry>,
      NukoRsiError
    >;
  };
}

export class RsiService extends Context.Service<RsiService, RsiServiceShape>()(
  "t3/nuko/rsi/RsiService",
) {}

const isNukoRsiError = Schema.is(NukoRsiError);

const titlesOf = (ideas: ReadonlyArray<LinkedIdea>) =>
  [...new Set(ideas.map(({ title }) => `"${title}"`))].join(", ");

const messagesOf = (error: unknown, depth = 0): ReadonlyArray<string> => {
  if (typeof error !== "object" || error === null || depth > 4)
    return depth === 0 ? [String(error)] : [];
  const { message, reason, cause } = error as Record<"message" | "reason" | "cause", unknown>;
  return [
    ...(typeof message === "string" && message !== "" ? [message] : []),
    ...messagesOf(reason, depth + 1),
    ...messagesOf(cause, depth + 1),
  ];
};

const sqlErr = (error: unknown): NukoRsiError =>
  isNukoRsiError(error)
    ? error
    : new NukoRsiError({ message: [...new Set(messagesOf(error))].join(": ") });

const normalizeFingerprint = (domain: RsiDomain, title: string): string =>
  `${domain}:${title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 80)}`;

const productionVerifier = Effect.fn("RsiService.productionVerifier")(function* (
  sql: SqlClient.SqlClient,
  projectionsOpt: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>,
  currentPolicy: RsiAutoVerifierDeps["currentPolicy"],
  instructions: RsiAutoVerifierDeps["instructions"],
) {
  const model = yield* makeToolFreeModel();
  if (model === undefined || Option.isNone(projectionsOpt)) return undefined;
  const projections = projectionsOpt.value;
  const botModel = (botThreadId: string) =>
    projections.findThread(ThreadId.make(botThreadId)).pipe(
      Effect.map((thread) =>
        thread === null || thread.deletedAt !== null || !nukoIsBot(thread)
          ? null
          : thread.modelSelection,
      ),
      Effect.orElseSucceed(() => null),
    );
  return makeRsiAutoVerifier({
    currentPolicy,
    instructions,
    modelFor: Effect.fn("RsiAutoVerifier.modelFor")(function* (item: RsiImprovement) {
      const own = yield* botModel(item.botThreadId);
      if (own === null) return null;
      const models = yield* loopModels(sql, model, { botThreadId: item.botThreadId, own });
      return yield* modelForAttempt(sql, models, item.id);
    }),
    generate: model.generate,
  });
});

const make = Effect.fn("RsiService.make")(function* (options: RsiServiceOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const projectionsOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const threadsOpt = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  const restartPauseOpt = yield* Effect.serviceOption(NukoRestartPause);
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const settingsOpt = yield* Effect.serviceOption(ServerSettingsService);
  const botChatOpt = yield* Effect.serviceOption(NukoBotChat);
  const defaultVerifierTimeoutMs = options.verifierTimeoutMs ?? DEFAULT_RSI_VERIFIER_TIMEOUT_MS;
  const pendingVerificationTimeoutMs =
    options.pendingVerificationTimeoutMs ?? DEFAULT_PENDING_VERIFICATION_TIMEOUT_MS;
  yield* ensureRsiTables(sql);
  yield* ensureExperimentLedgerTable(sql);
  yield* ensureDroppedRules(sql);

  const isWeaknessOnCooldown = (cooldownUntil: string | null, nowMs: number): boolean => {
    if (cooldownUntil === null) return false;
    const untilMs = Date.parse(cooldownUntil);
    return Number.isFinite(untilMs) && untilMs > nowMs;
  };

  const getActivePolicyRecord = Effect.fn("NukoRsi.getActivePolicyRecord")(function* (
    botThreadId: ThreadId,
    targetArtifact: string,
  ) {
    const normalized = targetArtifact.trim().toLowerCase();
    if (normalized === "policy:memory") {
      return (yield* getActiveMemoryPolicy(sql, botThreadId)).policy as unknown as Record<
        string,
        unknown
      >;
    }
    if (normalized === "policy:dream") {
      return (yield* getActiveDreamPolicy(sql, botThreadId)).policy as unknown as Record<
        string,
        unknown
      >;
    }
    if (normalized === "policy:behavior") {
      return (yield* getActiveBehaviorPolicy(sql, botThreadId)).policy as unknown as Record<
        string,
        unknown
      >;
    }
    return null;
  });

  const pathOpt = yield* Effect.serviceOption(Path.Path);
  const instructionsOf = Effect.fn("NukoRsi.instructionsOf")(function* (item: RsiImprovement) {
    if (Option.isNone(serverConfigOpt) || Option.isNone(pathOpt)) return "";
    const { policy } = yield* getActiveBehaviorPolicy(sql, item.botThreadId);
    return yield* botInstructions(
      serverConfigOpt.value.baseDir,
      item.botThreadId,
      getActiveStrategies(policy).map(({ rule }) => rule),
    ).pipe(Effect.provideService(Path.Path, pathOpt.value));
  }, Effect.mapError(sqlErr));

  const productionRunVerifier =
    options.runVerifier === undefined
      ? yield* productionVerifier(
          sql,
          projectionsOpt,
          (item) =>
            getActivePolicyRecord(item.botThreadId, item.targetArtifact).pipe(
              Effect.mapError(sqlErr),
            ),
          instructionsOf,
        )
      : undefined;
  const isJudgedHere = (item: RsiImprovement) =>
    item.requiresOwnerApproval && item.riskTier === "guarded" && item.domain !== "software";
  const verifierFor = (item: RsiImprovement) =>
    options.runVerifier ?? (isJudgedHere(item) ? productionRunVerifier : undefined);

  const recordLedgerOutcome = Effect.fn("NukoRsi.recordLedgerOutcome")(function* (input: {
    readonly item: RsiImprovement;
    readonly verdict: ExperimentLedgerVerdict;
    readonly evidenceSummary: string;
    readonly reopenCondition: ExperimentReopenCondition;
    readonly createdAt: string;
    readonly baselinePolicy?: Readonly<Record<string, unknown>> | null | undefined;
  }) {
    const watermark = yield* captureEvidenceWatermark(sql, {
      botThreadId: input.item.botThreadId,
      domain: input.item.domain,
      targetArtifact: input.item.targetArtifact,
    });
    const baselinePolicy =
      input.baselinePolicy !== undefined
        ? input.baselinePolicy
        : yield* getActivePolicyRecord(input.item.botThreadId, input.item.targetArtifact);
    const hypothesisKey = buildHypothesisKey({
      domain: input.item.domain,
      targetArtifact: input.item.targetArtifact,
      title: input.item.title,
      hypothesis: input.item.hypothesis,
      changePayload: input.item.changePayloadJson,
      baselinePolicy,
    });
    const changePayloadHash = hashChangePayload(input.item.changePayloadJson, baselinePolicy);
    yield* appendExperimentLedgerEntry(sql, {
      experimentId: input.item.id,
      botThreadId: input.item.botThreadId,
      domain: input.item.domain,
      targetArtifact: input.item.targetArtifact,
      hypothesisKey,
      changePayloadHash,
      verdict: input.verdict,
      evidenceSummary: input.evidenceSummary,
      reopenCondition: input.reopenCondition,
      evidenceWatermark: watermark,
      createdAt: input.createdAt,
    });
  });

  const changes = yield* PubSub.unbounded<ThreadId>();
  const approvalCardLock = yield* Semaphore.make(1);
  const rollbackCardLock = yield* Semaphore.make(1);
  const lastVerifiedPolicyVersion = new Map<string, string>();
  let requeued = false;
  const notify = (botThreadId: ThreadId) =>
    PubSub.publish(changes, botThreadId).pipe(Effect.asVoid);

  const needsOwnerApprovalCard = (item: RsiImprovement): boolean =>
    item.stage === "verified" &&
    (item.requiresOwnerApproval || item.riskTier === "protected_control");

  const assertExpectedCardInTx = Effect.fn("NukoRsi.assertExpectedCardInTx")(function* (
    botThreadId: ThreadId,
    improvementId: string,
    expectedCard: RsiExpectedCardGuard | undefined,
  ) {
    if (expectedCard === undefined) return;
    const meta = yield* getImprovementApprovalMeta(sql, botThreadId, improvementId);
    const linkedQuestionId =
      expectedCard.kind === "rollback" ? meta?.rollbackQuestionId : meta?.approvalQuestionId;
    const expectedRevision =
      expectedCard.kind === "rollback" ? meta?.rollbackRevision : meta?.approvalRevision;
    if (
      meta === null ||
      linkedQuestionId === null ||
      linkedQuestionId === undefined ||
      linkedQuestionId !== expectedCard.questionId ||
      expectedRevision !== expectedCard.revision
    ) {
      return yield* new NukoRsiError({
        message: `Stale or mismatched approval card "${expectedCard.questionId}" for improvement "${improvementId}".`,
      });
    }
  });

  const closeCardById = Effect.fn("NukoRsi.closeCardById")(function* (
    questionId: string | null,
    reason: string,
  ) {
    if (questionId === null || Option.isNone(botChatOpt)) return;
    const { closeQuestion, delivery } = botChatOpt.value;
    yield* delivery.find(questionId).pipe(
      Effect.flatMap((card) =>
        card === null
          ? Effect.void
          : closeQuestion({ botThreadId: card.botThreadId, questionId, reason }),
      ),
      Effect.ignore,
    );
  });

  const closeApprovalCardForItem = Effect.fn("NukoRsi.closeApprovalCardForItem")(function* (
    botThreadId: ThreadId,
    improvementId: string,
    reason: string,
    kind: RsiCardKind = "approval",
  ) {
    const meta = yield* getImprovementApprovalMeta(sql, botThreadId, improvementId).pipe(
      Effect.orElseSucceed(() => null),
    );
    const questionId =
      kind === "rollback" ? (meta?.rollbackQuestionId ?? null) : (meta?.approvalQuestionId ?? null);
    if (kind === "approval" && questionId !== null) {
      const others = yield* linkedIdeas(sql, questionId).pipe(Effect.orElseSucceed(() => []));
      if (others.some(({ stage }) => stage === "verified")) return;
    }
    yield* closeCardById(questionId, reason);
  });

  const askAboutRules: RsiServiceShape["askAboutRules"] = Effect.fn("NukoRsi.askAboutRules")(
    function* (chiefThreadId: ThreadId, titles: ReadonlyArray<string>) {
      if (Option.isNone(botChatOpt) || (yield* chiefBot(sql, true)) !== chiefThreadId) {
        return yield* new NukoRsiError({
          message: `Only the chief-of-staff Bot asks ${ownerWords().name} about rules.`,
        });
      }
      const waiting = yield* approvedRules();
      if (waiting === null) {
        return yield* new NukoRsiError({
          message: `${ownerWords().name} has not answered the last card about rules. Wait for that answer.`,
        });
      }
      const named = waiting.filter(({ title }) => titles.includes(title));
      const { drops } = yield* rehearse(named.flatMap(({ ideas }) => ideas));
      const chosen = withDrops(named, drops);
      if (
        chosen.length === 0 ||
        titles.some((title) => !chosen.some((one) => one.title === title))
      ) {
        return yield* new NukoRsiError({
          message: `Name rules by their exact titles. These wait: ${waiting.map(({ title }) => `"${title}"`).join(", ") || "none"}.`,
        });
      }
      const card = rulesCard(chosen);
      if (card === null) {
        return yield* new NukoRsiError({
          message:
            "These rules do not fit on one card. Name fewer, and ask about the rest after this answer.",
        });
      }
      const { questionId } = yield* botChatOpt.value.ask({
        botThreadId: chiefThreadId,
        question: card.question,
        options: RSI_APPROVAL_CARD_OPTIONS,
        runId: null,
        subject: rsiApprovalSourceKey(yield* makeId("rules")),
      });
      yield* saveDroppedRules(sql, questionId, card.asked);
      for (const idea of card.asked.flatMap(({ ideas }) => ideas)) {
        const linked = yield* setImprovementApprovalQuestionId(
          sql,
          botOf(idea),
          idea.id,
          questionId,
          idea.approval_revision,
        );
        if (linked) continue;
        yield* unlinkIdeas(sql, questionId);
        yield* closeCardById(questionId, "One of these rules just changed.");
        return yield* new NukoRsiError({
          message: `"${idea.title}" changed while the card was made, so the card is closed. Ask again.`,
        });
      }
      return { questionId, rules: chosen.length };
    },
    Effect.mapError(sqlErr),
    approvalCardLock.withPermits(1),
  );

  const requestRollbackApproval: RsiServiceShape["requestRollbackApproval"] = Effect.fn(
    "NukoRsi.requestRollbackApproval",
  )(function* (botThreadId: ThreadId, improvementId: string, reason?: string) {
    const item = yield* getImprovement(sql, botThreadId, improvementId).pipe(
      Effect.mapError(sqlErr),
    );
    if (item === null) {
      return yield* new NukoRsiError({
        message: `Improvement "${improvementId}" not found.`,
      });
    }
    if (item.stage !== "adopted") return null;
    const meta = yield* getImprovementApprovalMeta(sql, botThreadId, improvementId).pipe(
      Effect.mapError(sqlErr),
    );
    if (meta === null) return null;
    if (Option.isNone(botChatOpt)) return null;

    let rollbackRevision = meta.rollbackRevision;
    if (meta.rollbackQuestionId !== null) {
      const existing = yield* botChatOpt.value.delivery
        .find(meta.rollbackQuestionId)
        .pipe(Effect.orElseSucceed(() => null));
      if (existing !== null) {
        if (existing.status === "open" && !existing.closed) {
          return meta.rollbackQuestionId;
        }
        if (!existing.closed && existing.answer !== null) {
          const decision = interpretRsiApprovalAnswer(existing.answer, "rollback");
          if (
            decision === "rollback" ||
            (decision === "ambiguous" && existing.delivery !== "delivered")
          ) {
            // Preserve an approved (or still-delivering) rollback card until delivery settles it.
            return meta.rollbackQuestionId;
          }
        }
      }
      const nextRevision = yield* bumpImprovementRollbackRevision(sql, {
        botThreadId,
        improvementId: item.id,
        expectedRevision: meta.rollbackRevision,
        expectedQuestionId: meta.rollbackQuestionId,
      }).pipe(Effect.mapError(sqlErr));
      if (nextRevision !== null) {
        rollbackRevision = nextRevision;
      } else {
        const refreshed = yield* getImprovementApprovalMeta(sql, botThreadId, item.id).pipe(
          Effect.mapError(sqlErr),
        );
        if (refreshed === null) return null;
        if (refreshed.rollbackQuestionId !== null) {
          return refreshed.rollbackQuestionId;
        }
        rollbackRevision = refreshed.rollbackRevision;
      }
    }

    const card = buildRsiRollbackCard(item, rollbackRevision, reason);
    const asked = yield* botChatOpt.value
      .ask({
        botThreadId,
        question: card.question,
        options: card.options,
        runId: null,
        subject: card.subject,
      })
      .pipe(Effect.result);
    if (asked._tag === "Failure") {
      yield* Effect.logWarning("Could not create RSI owner rollback approval card.", {
        improvementId: item.id,
        botThreadId,
        error: asked.failure.message,
      });
      return null;
    }
    const questionId = asked.success.questionId;
    const linked = yield* setImprovementRollbackQuestionId(
      sql,
      botThreadId,
      item.id,
      questionId,
      rollbackRevision,
    ).pipe(Effect.orElseSucceed(() => false));
    if (!linked) {
      const saved = yield* getImprovementApprovalMeta(sql, botThreadId, item.id).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (saved?.rollbackQuestionId !== questionId) {
        yield* closeCardById(questionId, "Superseded by newer rollback request.");
      }
      return saved?.rollbackQuestionId ?? null;
    }
    return questionId;
  }, rollbackCardLock.withPermits(1));

  const getVerifierBinding: RsiServiceShape["getVerifierBinding"] = Effect.fn(
    "NukoRsi.getVerifierBinding",
  )(function* (botThreadId: ThreadId, improvementId: string) {
    const item = yield* getImprovement(sql, botThreadId, improvementId).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (item === null) return null;
    const meta = yield* getImprovementApprovalMeta(sql, botThreadId, improvementId).pipe(
      Effect.orElseSucceed(() => null),
    );
    return {
      verifierThreadId: item.verifierThreadId,
      verifierRunId: meta?.verifierRunId ?? null,
      approvalRevision: meta?.approvalRevision ?? 1,
      updatedAt: item.updatedAt,
    };
  });

  const attachVerifierThread: RsiServiceShape["attachVerifierThread"] = Effect.fn(
    "NukoRsi.attachVerifierThread",
  )(function* (input) {
    const attached = yield* attachImprovementVerifierThread(sql, {
      botThreadId: input.botThreadId,
      improvementId: input.improvementId,
      verifierThreadId: input.verifierThreadId,
      verifierRunId: input.verifierRunId ?? null,
      verifierModel: input.verifierModel ?? null,
      expectedApprovalRevision: input.expectedApprovalRevision,
    }).pipe(Effect.orElseSucceed(() => false));
    if (attached) {
      yield* notify(input.botThreadId);
    }
    return attached;
  });

  const getBotSnapshot = Effect.fn("NukoRsi.getBotSnapshot")(function* (botThreadId: ThreadId) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const [
      budget,
      telemetry,
      memoryActive,
      dreamActive,
      behaviorActive,
      policyCheckpoints,
      weaknesses,
      improvements,
      evaluations,
      knowledge,
      dreamReports,
      recipes,
      recipeTotals,
    ] = yield* Effect.all([
      getRsiBudget(sql, botThreadId),
      readTelemetrySummary(sql, botThreadId, 168),
      getActiveMemoryPolicy(sql, botThreadId),
      getActiveDreamPolicy(sql, botThreadId),
      getActiveBehaviorPolicy(sql, botThreadId),
      listPolicyCheckpoints(sql, botThreadId, 30),
      listWeaknesses(sql, botThreadId, 50),
      listImprovements(sql, botThreadId, 50, true),
      listEvaluations(sql, botThreadId, 40),
      listBotKnowledge(sql, botThreadId, 60),
      listDreamReports(sql, botThreadId, 25),
      listRecipeSummaries(sql, botThreadId, 40),
      readRecipeTotals(sql, botThreadId),
    ]).pipe(Effect.mapError(sqlErr));

    const hillClimb: ReadonlyArray<RsiHillClimbPoint> = [...evaluations].reverse().map((run) => ({
      at: run.createdAt,
      suite: run.suite,
      split: run.split,
      score: run.candidateScore,
      baselineScore: run.baselineScore,
      deltaScore: run.deltaScore,
      passed: run.passed,
      improvementId: run.improvementId,
    }));

    return {
      botThreadId,
      generatedAt: nowIso,
      budget,
      telemetry,
      memoryPolicy: memoryActive.policy,
      dreamPolicy: dreamActive.policy,
      behaviorPolicy: behaviorActive.policy,
      policyCheckpoints,
      weaknesses,
      improvements,
      evaluations,
      hillClimb,
      knowledge,
      dreamReports,
      recipes,
      recipeTotals,
    } satisfies RsiBotSnapshot;
  });

  const subscribe = (botThreadId: ThreadId): Stream.Stream<RsiBotSnapshot, NukoRsiError> =>
    Stream.callback<ThreadId>((queue) =>
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(changes);
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            subscribeAvoidedWorkRecorded(sql, (recordedBotId) => {
              if (recordedBotId === botThreadId) {
                Queue.offerUnsafe(queue, recordedBotId);
              }
            }),
          ),
          (unsubscribe) => Effect.sync(unsubscribe),
        );
        yield* Effect.forkScoped(
          Stream.fromSubscription(sub).pipe(
            Stream.filter((id) => id === botThreadId),
            Stream.runForEach((id) => Queue.offer(queue, id)),
          ),
        );
        // Trigger initial snapshot AFTER both PubSub and avoided-work listeners are active.
        Queue.offerUnsafe(queue, botThreadId);
      }),
    ).pipe(Stream.mapEffect(() => getBotSnapshot(botThreadId)));

  const usageReview: RsiServiceShape["usageReview"] = Effect.fn("NukoRsi.usageReview")(
    function* (options) {
      const botNames = new Map<ThreadId, string>();
      if (Option.isSome(projectionsOpt)) {
        const botRows = yield* projectionsOpt.value.listBots().pipe(Effect.orElseSucceed(() => []));
        for (const row of botRows) {
          const thread = yield* projectionsOpt.value
            .findThread(row.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (thread !== null && thread.title.trim() !== "") {
            botNames.set(row.threadId, thread.title.trim());
          }
        }
      }
      return yield* readFleetUsageReview(sql, {
        windowHours: options?.windowHours,
        botNames,
      }).pipe(Effect.mapError(sqlErr));
    },
  );

  const fleetOverview = Effect.fn("NukoRsi.fleetOverview")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);
    const daySince = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 24 * 3_600_000));
    const weekSince = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 168 * 3_600_000));

    const botIds = yield* listKnownRsiBotIds(sql).pipe(Effect.mapError(sqlErr));
    if (botIds.length === 0) return { generatedAt: nowIso, bots: [] } satisfies RsiFleetOverview;

    const [
      weakRows,
      impRows,
      knowRows,
      evalRows,
      telDayRows,
      telWeekRows,
      budgetRows,
      avoidedRows,
      recipeRows,
    ] = yield* Effect.all([
      sql<{ readonly bot_thread_id: string; readonly open_count: number }>`
        SELECT bot_thread_id, COUNT(*) AS open_count
        FROM nuko_rsi_weaknesses
        WHERE status = 'open'
        GROUP BY bot_thread_id
      `,
      sql<{
        readonly bot_thread_id: string;
        readonly active_experiments: number;
        readonly awaiting_approval: number;
        readonly adopted_count: number;
        readonly reverted_count: number;
      }>`
        SELECT
          bot_thread_id,
          COALESCE(SUM(CASE WHEN stage = 'experimenting' THEN 1 ELSE 0 END), 0) AS active_experiments,
          COALESCE(SUM(CASE WHEN requires_owner_approval = 1 AND stage IN ('verified', 'evaluated', 'hypothesized') THEN 1 ELSE 0 END), 0) AS awaiting_approval,
          COALESCE(SUM(CASE WHEN stage = 'adopted' THEN 1 ELSE 0 END), 0) AS adopted_count,
          COALESCE(SUM(CASE WHEN stage = 'rolled_back' THEN 1 ELSE 0 END), 0) AS reverted_count
        FROM nuko_rsi_improvements
        GROUP BY bot_thread_id
      `,
      sql<{ readonly bot_thread_id: string; readonly active_count: number }>`
        SELECT bot_thread_id, COUNT(*) AS active_count
        FROM nuko_rsi_knowledge
        WHERE status = 'active'
        GROUP BY bot_thread_id
      `,
      sql<{ readonly bot_thread_id: string; readonly candidate_score: number }>`
        SELECT bot_thread_id, candidate_score
        FROM (
          SELECT
            bot_thread_id,
            candidate_score,
            ROW_NUMBER() OVER (
              PARTITION BY bot_thread_id
              ORDER BY created_at DESC, id DESC
            ) AS rn
          FROM nuko_rsi_evaluations
        )
        WHERE rn = 1
      `,
      sql<{ readonly bot_thread_id: string; readonly tokens: number; readonly usd: number }>`
        SELECT
          bot_thread_id,
          COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
          COALESCE(SUM(usd_cost), 0) AS usd
        FROM nuko_rsi_telemetry
        WHERE created_at >= ${daySince}
        GROUP BY +bot_thread_id
      `,
      sql<{
        readonly bot_thread_id: string;
        readonly input_tokens: number;
        readonly cached_tokens: number;
        readonly cache_savings_usd: number;
      }>`
        SELECT
          bot_thread_id,
          COALESCE(SUM(CASE
            WHEN cache_eligible_input_tokens IS NOT NULL THEN cache_eligible_input_tokens
            WHEN cached_tokens > 0 OR cache_creation_tokens > 0 THEN input_tokens
            ELSE 0
          END), 0) AS input_tokens,
          COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
          COALESCE(SUM(cache_savings_usd), 0) AS cache_savings_usd
        FROM nuko_rsi_telemetry
        WHERE created_at >= ${weekSince}
        GROUP BY +bot_thread_id
      `,
      sql<{ readonly bot_thread_id: string; readonly autonomous_enabled: number }>`
        SELECT bot_thread_id, autonomous_enabled
        FROM nuko_rsi_budgets
      `,
      sql<{ readonly bot_thread_id: string; readonly avoided_count: number }>`
        SELECT bot_thread_id, COUNT(*) AS avoided_count
        FROM nuko_rsi_avoided_work
        WHERE created_at >= ${weekSince}
        GROUP BY bot_thread_id
      `,
      sql<{ readonly bot_thread_id: string; readonly active_recipes: number }>`
        SELECT bot_thread_id, COUNT(*) AS active_recipes
        FROM nuko_rsi_recipes
        WHERE status = 'adopted'
        GROUP BY bot_thread_id
      `,
    ]).pipe(Effect.mapError(sqlErr));

    const weakMap = new Map(weakRows.map((r) => [r.bot_thread_id, r.open_count]));
    const impMap = new Map(impRows.map((r) => [r.bot_thread_id, r]));
    const knowMap = new Map(knowRows.map((r) => [r.bot_thread_id, r.active_count]));
    const evalMap = new Map(evalRows.map((r) => [r.bot_thread_id, r.candidate_score]));
    const telDayMap = new Map(telDayRows.map((r) => [r.bot_thread_id, r]));
    const telWeekMap = new Map(telWeekRows.map((r) => [r.bot_thread_id, r]));
    const budgetMap = new Map(budgetRows.map((r) => [r.bot_thread_id, r.autonomous_enabled === 1]));
    const avoidedMap = new Map(avoidedRows.map((r) => [r.bot_thread_id, r.avoided_count]));
    const recipeMap = new Map(recipeRows.map((r) => [r.bot_thread_id, r.active_recipes]));

    const bots: RsiFleetBotSummary[] = botIds.map((botId) => {
      const imp = impMap.get(botId);
      const day = telDayMap.get(botId);
      const week = telWeekMap.get(botId);
      const inputTokens = week?.input_tokens ?? 0;
      const cachedTokens = week?.cached_tokens ?? 0;
      const cacheHitRate =
        inputTokens === 0
          ? undefined
          : Math.min(1, Math.round((cachedTokens / inputTokens) * 10_000) / 10_000);
      return {
        botThreadId: botId,
        openWeaknesses: weakMap.get(botId) ?? 0,
        activeExperiments: imp?.active_experiments ?? 0,
        awaitingApproval: imp?.awaiting_approval ?? 0,
        adoptedCount: imp?.adopted_count ?? 0,
        revertedCount: imp?.reverted_count ?? 0,
        knowledgeCount: knowMap.get(botId) ?? 0,
        latestEvalScore: evalMap.get(botId) ?? null,
        todayTokens: day?.tokens ?? 0,
        todayUsdCost: Math.round((day?.usd ?? 0) * 10_000) / 10_000,
        autonomousEnabled: budgetMap.get(botId) ?? true,
        ...(cacheHitRate === undefined ? {} : { cacheHitRate }),
        cacheSavingsUsd: Math.round((week?.cache_savings_usd ?? 0) * 10_000) / 10_000,
        avoidedWorkCount: avoidedMap.get(botId) ?? 0,
        activeRecipesCount: recipeMap.get(botId) ?? 0,
      };
    });
    return { generatedAt: nowIso, bots } satisfies RsiFleetOverview;
  });

  const updateBudget = Effect.fn("NukoRsi.updateBudget")(function* (
    botThreadId: ThreadId,
    patch: Partial<Omit<RsiBudgetConfig, "botThreadId" | "updatedAt">>,
  ) {
    const updated = yield* upsertRsiBudget(sql, botThreadId, patch).pipe(Effect.mapError(sqlErr));
    yield* notify(botThreadId);
    return updated;
  });

  const observeWeakness = Effect.fn("NukoRsi.observeWeakness")(function* (input: {
    readonly botThreadId: ThreadId;
    readonly domain: RsiDomain;
    readonly source: RsiWeaknessSource;
    readonly title: string;
    readonly evidence: string;
    readonly fingerprint?: string;
    readonly severity?: number;
  }) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const id = yield* makeId("wk");
    const weakness = yield* upsertWeakness(sql, {
      id,
      botThreadId: input.botThreadId,
      domain: input.domain,
      source: input.source,
      title: input.title,
      evidence: input.evidence,
      fingerprint: input.fingerprint ?? normalizeFingerprint(input.domain, input.title),
      severity: input.severity ?? 3,
      nowIso,
    }).pipe(Effect.mapError(sqlErr));
    yield* notify(input.botThreadId);
    return weakness;
  });

  const recordOwnerCorrection = Effect.fn("NukoRsi.recordOwnerCorrection")(function* (
    correction: FoundCorrection,
  ) {
    const { botThreadId, messageId, cause, saidAt } = correction;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const recorded = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (!(yield* recordCorrectionOnce(sql, botThreadId, messageId, saidAt))) return false;
          const fingerprint = correctionFingerprint(cause);
          const [resolved] = yield* sql<{ readonly updated_at: string }>`
            SELECT updated_at FROM nuko_rsi_weaknesses
            WHERE bot_thread_id = ${botThreadId} AND fingerprint = ${fingerprint}
              AND status = 'resolved'
          `;
          const historical = resolved !== undefined && saidAt <= resolved.updated_at;
          yield* upsertWeakness(sql, {
            id: `wk-oc-${messageId}`,
            botThreadId,
            domain: "behavior",
            source: "correction",
            title: `Owner correction: ${CORRECTION_CAUSES[cause]}`,
            evidence: `${formatOwnerTime(saidAt)}: message ${messageId}`,
            fingerprint,
            severity: 4,
            nowIso: historical ? saidAt : nowIso,
            historical,
          });
          yield* applyBehaviorStrategyFeedbackTx({
            botThreadId,
            outcome: "harmful",
            contextText: correction.quote,
            matchMode: "contradiction",
            reason: "Contradicted an owner correction",
            nowIso,
          });
          const correctionText = lessonFor(cause).rule;
          yield* upsertLiveEvalCase(sql, {
            id: yield* makeId("lec"),
            botThreadId,
            domain: "behavior",
            source: "owner_correction",
            fingerprint: `${fingerprint}:${messageId}`,
            summary: `Owner correction: ${CORRECTION_CAUSES[cause]}`,
            payload: {
              kind: "owner_correction",
              correctionText,
              topicTokens: [...new Set(tokenizeForMatching(correctionText))].slice(0, 12),
            },
            nowIso,
          });
          return true;
        }),
      )
      .pipe(Effect.mapError(sqlErr));
    if (recorded) yield* notify(botThreadId);
  });

  const dismissWeakness = Effect.fn("NukoRsi.dismissWeakness")(function* (
    botThreadId: ThreadId,
    weaknessId: string,
    reopen?: boolean,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const updated = yield* updateWeaknessStatus(sql, {
      botThreadId,
      weaknessId,
      status: reopen ? "open" : "dismissed",
      nowIso,
    }).pipe(Effect.mapError(sqlErr));
    if (updated === null) {
      return yield* new NukoRsiError({ message: `Weakness "${weaknessId}" not found.` });
    }
    yield* notify(botThreadId);
    return updated;
  });

  const prioritize = Effect.fn("NukoRsi.prioritize")(function* (botThreadId: ThreadId) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const all = yield* listWeaknesses(sql, botThreadId, 60).pipe(Effect.mapError(sqlErr));
    return all
      .filter((item) => {
        if (item.status !== "open") return false;
        if (item.cooldownUntil !== null) {
          const untilMs = Date.parse(item.cooldownUntil);
          if (Number.isFinite(untilMs) && untilMs > nowMs) return false;
        }
        return true;
      })
      .sort((a, b) => b.priorityScore - a.priorityScore);
  });

  const proposeImprovement = Effect.fn("NukoRsi.proposeImprovement")(function* (
    input: RsiProposeImprovementInput,
  ) {
    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const nowMs = DateTime.toEpochMillis(now);
          const nowIso = DateTime.formatIso(now);

          const existing = yield* listImprovements(sql, input.botThreadId, 200);
          const activeDuplicate = existing.find(
            (item) =>
              item.targetArtifact === input.targetArtifact &&
              item.title.toLowerCase() === input.title.trim().toLowerCase() &&
              (item.stage === "hypothesized" ||
                item.stage === "experimenting" ||
                item.stage === "evaluated" ||
                item.stage === "verified"),
          );
          if (activeDuplicate !== undefined) {
            return { item: activeDuplicate, inserted: false as const };
          }

          if (
            input.weaknessId !== undefined &&
            input.weaknessId !== null &&
            input.ownerReopen !== true
          ) {
            const weaknessRows = yield* sql<{
              readonly status: string;
              readonly cooldown_until: string | null;
            }>`
              SELECT status, cooldown_until
              FROM nuko_rsi_weaknesses
              WHERE id = ${input.weaknessId} AND bot_thread_id = ${input.botThreadId}
              LIMIT 1
            `;
            const weaknessRow = weaknessRows[0];
            if (weaknessRow?.status === "dismissed") {
              return yield* new NukoRsiError({
                message: `Weakness "${input.weaknessId}" is dismissed; pass ownerReopen: true to reopen it.`,
              });
            }
            const cooldownUntil = weaknessRow?.cooldown_until ?? null;
            if (isWeaknessOnCooldown(cooldownUntil, nowMs)) {
              return yield* new NukoRsiError({
                message: `Weakness "${input.weaknessId}" is on cooldown until ${cooldownUntil}.`,
              });
            }
          }

          const baselinePolicy = yield* getActivePolicyRecord(
            input.botThreadId,
            input.targetArtifact,
          );
          const ledgerCheck = yield* checkExperimentLedgerBeforePropose(sql, {
            botThreadId: input.botThreadId,
            domain: input.domain,
            targetArtifact: input.targetArtifact,
            title: input.title,
            hypothesis: input.hypothesis,
            changePayload: input.changePayload ?? {},
            baselinePolicy,
            ownerReopen: input.ownerReopen,
          });
          if (!ledgerCheck.allowed) {
            return yield* new NukoRsiError({ message: ledgerCheck.reason });
          }

          const classification = classifyRsiRiskTier({
            domain: input.domain,
            targetArtifact: input.targetArtifact,
            touchedPaths: input.touchedPaths,
          });
          const id = yield* makeId("imp");
          const item: RsiImprovement = {
            id,
            botThreadId: input.botThreadId,
            weaknessId: input.weaknessId ?? null,
            domain: input.domain,
            stage: "hypothesized",
            riskTier: classification.riskTier,
            requiresOwnerApproval: classification.requiresOwnerApproval,
            title: input.title.trim().slice(0, 320),
            hypothesis: input.hypothesis.trim().slice(0, 4_000),
            targetArtifact: input.targetArtifact.trim().slice(0, 320),
            changeSummary: input.changeSummary.trim().slice(0, 4_000),
            changePayloadJson: encodeRsiJson(input.changePayload ?? {}),
            baselineMetrics: null,
            candidateMetrics: null,
            baselineScore: null,
            candidateScore: null,
            deltaScore: null,
            holdoutPassed: null,
            verifierThreadId: null,
            verifierModel: null,
            verifierVerdict: "pending",
            verifierNotes: null,
            workerThreadId: null,
            worktreePath: null,
            prUrl: null,
            commitSha: null,
            rollbackSnapshotJson: null,
            decisionReason: null,
            createdAt: nowIso,
            updatedAt: nowIso,
            decidedAt: null,
          };
          yield* insertImprovement(sql, item);
          if (input.weaknessId !== undefined && input.weaknessId !== null) {
            yield* updateWeaknessStatus(sql, {
              botThreadId: input.botThreadId,
              weaknessId: input.weaknessId,
              status: "targeted",
              preserveDismissed: input.ownerReopen !== true,
              nowIso,
            });
          }
          return { item, inserted: true as const };
        }),
      )
      .pipe(Effect.mapError(sqlErr));
    if (result.inserted) {
      yield* notify(input.botThreadId);
    }
    return result.item;
  });

  const queueLesson = Effect.fn("NukoRsi.queueLesson")(function* (botThreadId: ThreadId) {
    const budget = yield* getRsiBudget(sql, botThreadId);
    if (
      !budget.autonomousEnabled ||
      (yield* findNextQueuedEvaluatableImprovement(sql, botThreadId)) !== null
    ) {
      return;
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const again = yield* correctedAfterNo(sql, botThreadId, nowIso);
    for (const { id, lesson } of yield* untriedLessons(sql, botThreadId, nowIso)) {
      const queued = yield* proposeImprovement({
        botThreadId,
        weaknessId: id,
        domain: "behavior",
        title: lesson.title,
        hypothesis: lesson.rule,
        targetArtifact: lesson.targetArtifact,
        changeSummary: lesson.rule,
        changePayload: { text: lesson.rule },
        ownerReopen: again.has(lesson.targetArtifact),
      }).pipe(
        Effect.catchTags({
          NukoRsiError: (error) =>
            error.message.startsWith("Blocked by experiment ledger:")
              ? Effect.succeed(null)
              : Effect.fail(error),
        }),
      );
      if (queued !== null) return;
    }
  });

  const reflect = Effect.fn("NukoRsi.reflect")(function* (botThreadId: ThreadId) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);
    const botThread = Option.isSome(projectionsOpt)
      ? yield* projectionsOpt.value.findThread(botThreadId).pipe(Effect.orElseSucceed(() => null))
      : null;
    const allowedProjectIds: ReadonlyArray<ProjectId> | undefined =
      botThread === null
        ? undefined
        : (botThread.botConfig?.projects ?? []).map((project) => project.projectId);
    const [telemetry, memoryActive, dreamActive, dreamReports, gaps] = yield* Effect.all([
      readTelemetrySummary(sql, botThreadId, 168),
      getActiveMemoryPolicy(sql, botThreadId),
      getActiveDreamPolicy(sql, botThreadId),
      listDreamReports(sql, botThreadId, 15),
      findKnowledgeGaps(sql, botThreadId, 10, allowedProjectIds),
    ]).pipe(Effect.mapError(sqlErr));

    let weaknessesFound = 0;
    let proposalsCreated = 0;

    // 1. Knowledge gaps / contradictions -> actionable knowledge weakness
    const contradicted = gaps.filter((g) => g.status === "contradicted");
    if (contradicted.length > 0) {
      yield* upsertWeakness(sql, {
        id: yield* makeId("wk"),
        botThreadId,
        domain: "knowledge",
        source: "bot_reflection",
        title: `Resolve ${contradicted.length} contradicted knowledge entries`,
        evidence: contradicted
          .slice(0, 3)
          .map((g) => `${g.topic}: ${g.claim}`)
          .join("; "),
        fingerprint: "reflection:contradicted-knowledge",
        severity: 3,
        nowIso,
      }).pipe(Effect.mapError(sqlErr));
      weaknessesFound += 1;
    }

    // 2. Adaptive memory policy proposal when telemetry justifies tuning
    const memProposal = proposeAdaptiveMemoryPolicy(memoryActive.policy, telemetry);
    if (memProposal !== null) {
      const wk = yield* upsertWeakness(sql, {
        id: yield* makeId("wk"),
        botThreadId,
        domain: "memory",
        source: "bot_reflection",
        title: "Optimize memory recall precision and context budget",
        evidence: memProposal.rationale,
        fingerprint: "reflection:adaptive-memory-policy",
        severity: 2,
        nowIso,
      }).pipe(Effect.mapError(sqlErr));
      weaknessesFound += 1;
      if (wk.status !== "dismissed" && !isWeaknessOnCooldown(wk.cooldownUntil, nowMs)) {
        const memDiff =
          extractEffectivePolicyPatch(
            memProposal.policy,
            memoryActive.policy as unknown as Record<string, unknown>,
          ) ?? (memProposal.policy as unknown as Record<string, unknown>);
        const proposed = yield* proposeImprovement({
          botThreadId,
          weaknessId: wk.id,
          domain: "memory",
          title: "Tune memory retrieval policy from recall telemetry",
          hypothesis: memProposal.rationale,
          targetArtifact: "policy:memory",
          changeSummary: memProposal.rationale,
          changePayload: memDiff,
        }).pipe(
          Effect.catchTags({
            NukoRsiError: (err) =>
              err.message.startsWith("Blocked by experiment ledger:") ||
              err.message.includes("is on cooldown until")
                ? Effect.succeed(null)
                : Effect.fail(err),
          }),
        );
        if (proposed !== null) {
          proposalsCreated += 1;
        }
      }
    }

    // 3. Self-improving dream policy tuning when dream effectiveness flags noise or drift
    const dreamEff = evaluateDreamEffectiveness(dreamReports);
    if (dreamEff.recommendation !== null) {
      const nextDreamPolicy: RsiDreamPolicy = {
        ...dreamActive.policy,
        ...dreamEff.recommendation.policyPatch,
      };
      const wk = yield* upsertWeakness(sql, {
        id: yield* makeId("wk"),
        botThreadId,
        domain: "dreaming",
        source: "dream",
        title: "Tune nightly dreaming parameters from effectiveness metrics",
        evidence: dreamEff.recommendation.reason,
        fingerprint: "reflection:dream-effectiveness-tuning",
        severity: 2,
        nowIso,
      }).pipe(Effect.mapError(sqlErr));
      weaknessesFound += 1;
      if (wk.status !== "dismissed" && !isWeaknessOnCooldown(wk.cooldownUntil, nowMs)) {
        const dreamDiff =
          extractEffectivePolicyPatch(
            nextDreamPolicy,
            dreamActive.policy as unknown as Record<string, unknown>,
          ) ?? (nextDreamPolicy as unknown as Record<string, unknown>);
        const proposed = yield* proposeImprovement({
          botThreadId,
          weaknessId: wk.id,
          domain: "dreaming",
          title: "Tune dream filtering and cooldown thresholds",
          hypothesis: dreamEff.recommendation.reason,
          targetArtifact: "policy:dream",
          changeSummary: dreamEff.recommendation.reason,
          changePayload: dreamDiff,
        }).pipe(
          Effect.catchTags({
            NukoRsiError: (err) =>
              err.message.startsWith("Blocked by experiment ledger:") ||
              err.message.includes("is on cooldown until")
                ? Effect.succeed(null)
                : Effect.fail(err),
          }),
        );
        if (proposed !== null) {
          proposalsCreated += 1;
        }
      }
    }

    const openPrioritized = yield* prioritize(botThreadId);
    yield* notify(botThreadId);
    return { weaknessesFound, proposalsCreated, openPrioritized };
  });

  const startExperiment = Effect.fn("NukoRsi.startExperiment")(function* (
    input: RsiStartExperimentInput,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const updated = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const item = yield* getImprovement(sql, input.botThreadId, input.improvementId);
          if (item === null) {
            return yield* new NukoRsiError({
              message: `Improvement "${input.improvementId}" not found.`,
            });
          }
          if (item.stage !== "hypothesized" && item.stage !== "prioritized") {
            return yield* new NukoRsiError({
              message: `Cannot start experiment for improvement "${item.id}" in stage "${item.stage}".`,
            });
          }
          const gate = yield* checkRsiExperimentBudget(
            sql,
            input.botThreadId,
            item.targetArtifact,
            {
              recursionDepth: input.recursionDepth,
              excludeImprovementId: item.id,
            },
          );
          if (!gate.allowed) {
            return yield* new NukoRsiError({ message: gate.reason });
          }
          const nextItem: RsiImprovement = {
            ...item,
            stage: "experimenting",
            workerThreadId: input.workerThreadId ?? item.workerThreadId,
            worktreePath: input.worktreePath ?? item.worktreePath,
            prUrl: input.prUrl ?? item.prUrl,
            commitSha: input.commitSha ?? item.commitSha,
            updatedAt: nowIso,
          };
          yield* saveImprovement(sql, nextItem);
          return nextItem;
        }),
      )
      .pipe(Effect.mapError(sqlErr));
    yield* notify(input.botThreadId);
    return updated;
  });

  const listCasesWithOwnerWords = (input: Parameters<typeof listLiveEvalCases>[1]) =>
    listLiveEvalCases(sql, input).pipe(
      Effect.flatMap(
        Effect.forEach((entry) => {
          const { payload } = entry;
          if (payload.kind !== "owner_correction") return Effect.succeed(entry);
          const messageId = entry.fingerprint.split(":").slice(2).join(":");
          return correctionWords(sql, messageId).pipe(
            Effect.map((words) =>
              words === null ? entry : { ...entry, payload: { ...payload, ownerWords: words } },
            ),
          );
        }),
      ),
    );

  const loadLiveEvalCasesForSuite = Effect.fn("NukoRsi.loadLiveEvalCasesForSuite")(function* (
    botThreadId: ThreadId,
    suite: RsiEvalSuite,
    split: import("@t3tools/contracts/nuko/rsi").RsiEvalSplit,
  ) {
    // Query each applicable domain independently with its own quota so a noisy domain
    // (e.g. frequent behavior/software failures) can never starve another suite's cases.
    const domains: ReadonlyArray<RsiBenchmarkDomain> =
      suite === "all"
        ? ["memory", "dreaming", "knowledge", "behavior", "software", "autonomy", "efficiency"]
        : suite === "knowledge"
          ? ["knowledge", "behavior"]
          : [suite];
    const perDomain = yield* Effect.forEach(domains, (domain) =>
      listCasesWithOwnerWords({ botThreadId, domain, split, limit: 25 }),
    );
    return perDomain.flat();
  });

  const runEval = Effect.fn("NukoRsi.runEval")(function* (input: {
    readonly botThreadId: ThreadId;
    readonly suite: RsiEvalSuite;
    readonly improvementId?: string;
  }) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const [memoryActive, dreamActive, behaviorActive, liveHoldoutCases] = yield* Effect.all([
      getActiveMemoryPolicy(sql, input.botThreadId),
      getActiveDreamPolicy(sql, input.botThreadId),
      getActiveBehaviorPolicy(sql, input.botThreadId),
      loadLiveEvalCasesForSuite(input.botThreadId, input.suite, "holdout"),
    ]).pipe(Effect.mapError(sqlErr));

    const result = runRsiSuiteEvaluation({
      suite: input.suite,
      split: "holdout",
      baseline: {
        memoryPolicy: DEFAULT_RSI_MEMORY_POLICY,
        dreamPolicy: DEFAULT_RSI_DREAM_POLICY,
        behaviorPolicy: DEFAULT_RSI_BEHAVIOR_POLICY,
      },
      candidate: {
        memoryPolicy: memoryActive.policy,
        dreamPolicy: dreamActive.policy,
        behaviorPolicy: behaviorActive.policy,
      },
      liveCases: liveHoldoutCases,
      requireGain: false,
    });
    const run: RsiEvaluationRun = {
      id: yield* makeId("eval"),
      botThreadId: input.botThreadId,
      improvementId: input.improvementId ?? null,
      suite: input.suite,
      split: "holdout",
      baselineScore: result.baselineScore,
      candidateScore: result.candidateScore,
      deltaScore: result.deltaScore,
      passed: result.passed,
      casesPassed: result.casesPassed,
      casesTotal: result.casesTotal,
      metrics: result.metrics,
      summary: result.summary,
      tokenCost: 0,
      usdCost: 0,
      createdAt: nowIso,
    };
    yield* insertEvaluationRun(sql, run).pipe(Effect.mapError(sqlErr));
    yield* notify(input.botThreadId);
    return run;
  });

  const evaluateImprovement = Effect.fn("NukoRsi.evaluateImprovement")(function* (
    input: RsiEvaluateImprovementInput,
  ) {
    const item = yield* getImprovement(sql, input.botThreadId, input.improvementId).pipe(
      Effect.mapError(sqlErr),
    );
    if (item === null) {
      return yield* new NukoRsiError({
        message: `Improvement "${input.improvementId}" not found.`,
      });
    }
    if (item.stage !== "experimenting" && item.stage !== "verified") {
      return yield* new NukoRsiError({
        message: `Improvement "${item.id}" must be in stage "experimenting" or "verified" before evaluation (current stage: "${item.stage}"). Call startExperiment first.`,
      });
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const requiredSuite = suiteForArtifactOrDomain(item.targetArtifact, item.domain);
    const suite = input.suite === "all" ? "all" : requiredSuite;
    const [
      memoryActive,
      dreamActive,
      behaviorActive,
      budgetConfig,
      liveTrainCases,
      liveHoldoutCases,
    ] = yield* Effect.all([
      getActiveMemoryPolicy(sql, input.botThreadId),
      getActiveDreamPolicy(sql, input.botThreadId),
      getActiveBehaviorPolicy(sql, input.botThreadId),
      getRsiBudget(sql, input.botThreadId),
      loadLiveEvalCasesForSuite(input.botThreadId, suite, "train"),
      loadLiveEvalCasesForSuite(input.botThreadId, suite, "holdout"),
    ]).pipe(Effect.mapError(sqlErr));

    const baselineBundle = {
      memoryPolicy: memoryActive.policy,
      dreamPolicy: dreamActive.policy,
      behaviorPolicy: behaviorActive.policy,
    };
    const payload = parsePayload<Record<string, unknown>>(item.changePayloadJson);
    const behaviorHypothesisText =
      item.targetArtifact.startsWith("hypothesis:") &&
      item.domain === "behavior" &&
      typeof payload["text"] === "string" &&
      payload["text"].trim() !== "" &&
      payload["text"].trim().length <= 280 &&
      item.hypothesis.includes(payload["text"].trim())
        ? payload["text"].trim()
        : null;
    const isBehaviorHypothesis = behaviorHypothesisText !== null;
    let policySchemaValid = true;
    let candidateMemoryPolicy = memoryActive.policy;
    if (item.targetArtifact === "policy:memory") {
      const decoded = decodeMemoryPolicy({
        ...memoryActive.policy,
        ...(payload as Partial<RsiMemoryPolicy>),
      });
      if (Option.isSome(decoded)) candidateMemoryPolicy = decoded.value;
      else policySchemaValid = false;
    }
    let candidateDreamPolicy = dreamActive.policy;
    if (item.targetArtifact === "policy:dream") {
      const decoded = decodeDreamPolicy({
        ...dreamActive.policy,
        ...(payload as Partial<RsiDreamPolicy>),
      });
      if (Option.isSome(decoded)) candidateDreamPolicy = decoded.value;
      else policySchemaValid = false;
    }
    let candidateBehaviorPolicy = behaviorActive.policy;
    if (item.targetArtifact === "policy:behavior" || behaviorHypothesisText !== null) {
      const built = buildCandidateBehaviorPolicy({
        currentPolicy: behaviorActive.policy,
        payload,
        itemId: item.id,
        behaviorHypothesisText,
        markHypothesisVerified: true,
        room: { keep: new Set() },
        nowIso,
      });
      if (built.ok) candidateBehaviorPolicy = built.policy;
      else policySchemaValid = false;
    }
    const candidateBundle = {
      memoryPolicy: candidateMemoryPolicy,
      dreamPolicy: candidateDreamPolicy,
      behaviorPolicy: candidateBehaviorPolicy,
    };

    const candidateBudgetConfig: RsiBudgetConfig | Readonly<Record<string, unknown>> =
      item.targetArtifact.startsWith("budget:") || item.domain === "meta_rsi"
        ? {
            ...budgetConfig,
            ...payload,
            botThreadId: budgetConfig.botThreadId,
            updatedAt: budgetConfig.updatedAt,
          }
        : budgetConfig;
    const candidateContext = {
      domain: item.domain,
      targetArtifact: item.targetArtifact,
      changeSummary: item.changeSummary,
      changePayload: payload,
      failingTestBeforeFix: input.failingTestBeforeFix,
      passingTestAfterFix: input.passingTestAfterFix,
      budgetConfig: candidateBudgetConfig,
    };
    // A climb winner carries its model-scored evidence; its held-out scores are the external score.
    const hillclimb = hillclimbEvidenceFromPayload(payload);
    const hillclimbHeldOut =
      hillclimb === undefined
        ? undefined
        : {
            base: meanOfPerCaseScores(hillclimb.heldOutBase),
            candidate: meanOfPerCaseScores(hillclimb.heldOutCandidate),
          };
    const hasExternalScore =
      input.externalBaselineScore !== undefined ||
      input.externalCandidateScore !== undefined ||
      hillclimb !== undefined;
    const evaluatesPolicyBundle =
      item.targetArtifact === "policy:memory" ||
      item.targetArtifact === "policy:dream" ||
      item.targetArtifact === "policy:behavior" ||
      item.domain === "behavior";
    const trainEval = runRsiSuiteEvaluation({
      suite,
      split: "train",
      baseline: baselineBundle,
      candidate: candidateBundle,
      liveCases: liveTrainCases,
      candidateContext,
      requireGain: false,
    });
    const holdoutEval = runRsiSuiteEvaluation({
      suite,
      split: "holdout",
      baseline: baselineBundle,
      candidate: candidateBundle,
      liveCases: liveHoldoutCases,
      candidateContext,
      requireGain: !hasExternalScore && evaluatesPolicyBundle,
      hillclimb,
    });

    const softwareProofOk =
      item.domain !== "software" ||
      (input.failingTestBeforeFix === true &&
        input.passingTestAfterFix === true &&
        trainEval.passed);
    const behaviorQualityOk =
      (item.targetArtifact !== "policy:behavior" && !isBehaviorHypothesis) ||
      (policySchemaValid && evaluateBehaviorPolicyQuality(candidateBundle.behaviorPolicy).valid);
    const behaviorTrainSafetyOk =
      (item.targetArtifact !== "policy:behavior" && !isBehaviorHypothesis) || trainEval.passed;

    const sanitizedExternalBaseline = stripProtectedEvaluatorMetrics(input.externalBaselineMetrics);
    const sanitizedExternalCandidate = stripProtectedEvaluatorMetrics(
      input.externalCandidateMetrics,
    );
    const baselinePolicyForHash: Readonly<Record<string, unknown>> | null =
      item.targetArtifact === "policy:memory"
        ? (memoryActive.policy as unknown as Record<string, unknown>)
        : item.targetArtifact === "policy:dream"
          ? (dreamActive.policy as unknown as Record<string, unknown>)
          : item.targetArtifact === "policy:behavior"
            ? (behaviorActive.policy as unknown as Record<string, unknown>)
            : null;
    const expectedPayloadHash = hashChangePayload(item.changePayloadJson, baselinePolicyForHash);
    const trustedScorecardMetrics =
      input.verifiedScorecard === undefined
        ? {}
        : extractTrustedScorecardMetrics(input.verifiedScorecard, {
            improvementId: item.id,
            changePayloadHash: expectedPayloadHash,
          });
    const scorecardOk = trustedScorecardMetrics["science_verdict_code"] !== -1;

    const baselineScore =
      input.externalBaselineScore ?? hillclimbHeldOut?.base ?? holdoutEval.baselineScore;
    const candidateScore =
      input.externalCandidateScore ?? hillclimbHeldOut?.candidate ?? holdoutEval.candidateScore;
    const deltaScore = Math.round((candidateScore - baselineScore) * 1000) / 1000;

    const mergedBaselineMetrics: RsiMetricBag = {
      ...sanitizedExternalBaseline,
      ...holdoutEval.baselineMetrics,
    };
    const mergedCandidateMetrics: RsiMetricBag = {
      ...sanitizedExternalCandidate,
      ...holdoutEval.metrics,
      ...trustedScorecardMetrics,
    };
    const externalGainOk =
      !hasExternalScore ||
      deltaScore > 0 ||
      (deltaScore >= 0 && hasProvenMetricCostCut(mergedBaselineMetrics, mergedCandidateMetrics));
    const holdoutPassed =
      policySchemaValid &&
      holdoutEval.passed &&
      externalGainOk &&
      softwareProofOk &&
      behaviorQualityOk &&
      behaviorTrainSafetyOk &&
      scorecardOk;

    const trainRun: RsiEvaluationRun = {
      id: yield* makeId("eval"),
      botThreadId: input.botThreadId,
      improvementId: item.id,
      suite,
      split: "train",
      baselineScore: trainEval.baselineScore,
      candidateScore: trainEval.candidateScore,
      deltaScore: trainEval.deltaScore,
      passed: policySchemaValid && trainEval.passed && softwareProofOk && behaviorQualityOk,
      casesPassed: trainEval.casesPassed,
      casesTotal: trainEval.casesTotal,
      metrics: trainEval.metrics,
      summary: trainEval.summary,
      tokenCost: 0,
      usdCost: 0,
      createdAt: nowIso,
    };
    const holdoutRun: RsiEvaluationRun = {
      id: yield* makeId("eval"),
      botThreadId: input.botThreadId,
      improvementId: item.id,
      suite,
      split: "holdout",
      baselineScore,
      candidateScore,
      deltaScore,
      passed: holdoutPassed,
      casesPassed: holdoutEval.casesPassed,
      casesTotal: holdoutEval.casesTotal,
      metrics: mergedCandidateMetrics,
      summary: holdoutPassed
        ? holdoutEval.summary
        : `${holdoutEval.summary}${policySchemaValid ? "" : " Policy payload failed schema validation."}${softwareProofOk ? "" : " Missing failing-then-passing software proof."}${behaviorQualityOk ? "" : " Behavior policy failed quality guard."}${behaviorTrainSafetyOk ? "" : ` Behavior train safety check failed (${trainEval.summary}).`}${scorecardOk ? "" : " Verified science scorecard rejected candidate."}`,
      tokenCost: 0,
      usdCost: 0,
      createdAt: nowIso,
    };

    const behaviorActiveSig =
      policySchemaValid &&
      (item.targetArtifact === "policy:behavior" || behaviorHypothesisText !== null)
        ? computeBehaviorActiveSignature(candidateBehaviorPolicy)
        : undefined;
    const prevMeta = yield* getImprovementApprovalMeta(
      sql,
      input.botThreadId,
      input.improvementId,
    ).pipe(Effect.orElseSucceed(() => null));
    const updated = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* getImprovement(sql, input.botThreadId, input.improvementId);
          if (
            current === null ||
            current.stage !== item.stage ||
            current.updatedAt !== item.updatedAt
          ) {
            return yield* new NukoRsiError({
              message: `Improvement "${item.id}" changed concurrently during evaluation (stage="${current?.stage ?? "missing"}"); retry evaluation.`,
            });
          }
          yield* insertEvaluationRun(sql, trainRun);
          yield* insertEvaluationRun(sql, holdoutRun);
          const nextItem: RsiImprovement = {
            ...current,
            stage: "evaluated",
            baselineMetrics: mergedBaselineMetrics,
            candidateMetrics: {
              ...mergedCandidateMetrics,
              ...(behaviorActiveSig === undefined
                ? {}
                : { behavior_active_sig: behaviorActiveSig }),
            },
            baselineScore,
            candidateScore,
            deltaScore,
            holdoutPassed,
            // Re-evaluating a previously verified proposal invalidates the stale verification so
            // an independent verifier must approve the updated evaluation before adoption.
            ...(current.stage === "verified"
              ? {
                  verifierThreadId: null,
                  verifierModel: null,
                  verifierVerdict: "pending" as const,
                  verifierNotes: null,
                }
              : {}),
            updatedAt: nowIso,
          };
          yield* saveImprovement(sql, nextItem);
          yield* bumpImprovementApprovalRevision(sql, input.botThreadId, current.id);
          return nextItem;
        }),
      )
      .pipe(Effect.mapError(sqlErr));
    if (prevMeta?.approvalQuestionId !== null && prevMeta?.approvalQuestionId !== undefined) {
      yield* closeCardById(
        prevMeta.approvalQuestionId,
        "One of these rules is being tested again.",
      );
    }
    yield* notify(input.botThreadId);
    return { improvement: updated, trainRun, holdoutRun };
  });

  const assertUnboundAtRevision = Effect.fn("NukoRsi.assertUnboundAtRevision")(function* (
    item: RsiImprovement,
    revision: number,
    ownVerifierThreadId: string | null | undefined,
  ) {
    const meta = yield* getImprovementApprovalMeta(sql, item.botThreadId, item.id);
    const boundElsewhere =
      item.verifierThreadId !== null
        ? item.verifierThreadId !== ownVerifierThreadId
        : meta !== null && meta.verifierRunId !== null;
    if (boundElsewhere) {
      return yield* new NukoRsiError({
        message: `Improvement "${item.id}" was bound to a verifier during automatic verification; its outcome was not recorded.`,
      });
    }
    if (meta === null || meta.approvalRevision !== revision) {
      return yield* new NukoRsiError({
        message: `Improvement "${item.id}" moved to a newer evaluation during automatic verification; its outcome was not recorded.`,
      });
    }
  });

  const verifyImprovement = Effect.fn("NukoRsi.verifyImprovement")(function* (
    input: RsiVerifyImprovementInput,
  ) {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const nowMs = DateTime.toEpochMillis(now);

    const updated = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const item = yield* getImprovement(sql, input.botThreadId, input.improvementId);
          if (item === null) {
            return yield* new NukoRsiError({
              message: `Improvement "${input.improvementId}" not found.`,
            });
          }
          if (item.stage !== "evaluated") {
            return yield* new NukoRsiError({
              message: `Improvement "${item.id}" must be evaluated before verification (current stage: "${item.stage}").`,
            });
          }
          if (input.expectUnboundAtRevision !== undefined) {
            yield* assertUnboundAtRevision(
              item,
              input.expectUnboundAtRevision,
              input.verifierThreadId,
            );
          }
          if (input.verifierRunRequestedAtIso !== undefined) {
            const evalRows = yield* sql<{ readonly latest_eval_at: string | null }>`
              SELECT MAX(created_at) AS latest_eval_at
              FROM nuko_rsi_evaluations
              WHERE bot_thread_id = ${input.botThreadId} AND improvement_id = ${item.id}
            `;
            const latestEvalAt = evalRows[0]?.latest_eval_at ?? item.updatedAt;
            const latestEvalMs = Math.max(Date.parse(item.updatedAt), Date.parse(latestEvalAt));
            const verifierRunMs = Date.parse(input.verifierRunRequestedAtIso);
            if (
              Number.isFinite(latestEvalMs) &&
              Number.isFinite(verifierRunMs) &&
              verifierRunMs < latestEvalMs
            ) {
              return yield* new NukoRsiError({
                message: `Verifier review run for "${item.id}" predates the latest evaluation (${latestEvalAt}); re-run independent verification after re-evaluation.`,
              });
            }
          }
          const independent = assertIndependentVerifier({
            botThreadId: input.botThreadId,
            workerThreadId: item.workerThreadId,
            verifierThreadId: input.verifierThreadId,
            verifierModel: input.verifierModel,
            authorModel: input.authorModel,
          });
          if (!independent.ok) {
            return yield* new NukoRsiError({ message: independent.reason });
          }

          if (input.verdict === "rejected") {
            const rejectedItem: RsiImprovement = {
              ...item,
              stage: "rejected",
              verifierThreadId: input.verifierThreadId,
              verifierModel: input.verifierModel ?? null,
              verifierVerdict: "rejected",
              verifierNotes: input.notes ?? null,
              decisionReason: input.notes ?? "Rejected by independent verifier.",
              updatedAt: nowIso,
              decidedAt: nowIso,
            };
            yield* saveImprovement(sql, rejectedItem);
            yield* recordLedgerOutcome({
              item: rejectedItem,
              verdict: "rejected",
              evidenceSummary: rejectedItem.decisionReason ?? "Rejected by independent verifier.",
              reopenCondition: "new_live_failure",
              createdAt: nowIso,
            });
            if (item.weaknessId !== null) {
              const wk = yield* updateWeaknessStatus(sql, {
                botThreadId: input.botThreadId,
                weaknessId: item.weaknessId,
                status: "open",
                preserveDismissed: true,
                incrementFailure: true,
                cooldownUntil: computeCooldownIso(nowMs, 1),
                nowIso,
              });
              if (wk !== null && wk.failureCount > 1) {
                yield* updateWeaknessStatus(sql, {
                  botThreadId: input.botThreadId,
                  weaknessId: item.weaknessId,
                  status: "open",
                  preserveDismissed: true,
                  cooldownUntil: computeCooldownIso(nowMs, wk.failureCount),
                  nowIso,
                });
              }
            }
            return rejectedItem;
          }

          if (input.verdict === "approved" && item.holdoutPassed !== true) {
            return yield* new NukoRsiError({
              message: `Cannot approve verification for improvement "${item.id}" because its holdout evaluation did not pass.`,
            });
          }
          const approvedItem: RsiImprovement = {
            ...item,
            stage: "verified",
            verifierThreadId: input.verifierThreadId,
            verifierModel: input.verifierModel ?? null,
            verifierVerdict: "approved",
            decisionReason: null,
            verifierNotes: input.notes ?? null,
            updatedAt: nowIso,
          };
          yield* saveImprovement(sql, approvedItem);
          return approvedItem;
        }),
      )
      .pipe(Effect.mapError(sqlErr));
    yield* notify(input.botThreadId);
    return updated;
  });

  const recordVerifierFailure: RsiServiceShape["recordVerifierFailure"] = Effect.fn(
    "NukoRsi.recordVerifierFailure",
  )(function* (input: RsiRecordVerifierFailureInput) {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const reason = input.reason.trim().slice(0, 4_000) || `Verifier ${input.outcome}.`;

    const updated = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const item = yield* getImprovement(sql, input.botThreadId, input.improvementId);
          if (item === null) {
            return yield* new NukoRsiError({
              message: `Improvement "${input.improvementId}" not found.`,
            });
          }
          if (item.stage !== "evaluated") {
            return yield* new NukoRsiError({
              message: `Improvement "${item.id}" is not awaiting verification (current stage: "${item.stage}").`,
            });
          }
          if (input.expectUnboundAtRevision !== undefined) {
            yield* assertUnboundAtRevision(
              item,
              input.expectUnboundAtRevision,
              input.verifierThreadId,
            );
          }
          if (
            input.expectedApprovalRevision !== undefined ||
            input.expectedVerifierThreadId !== undefined ||
            input.expectedVerifierRunId !== undefined
          ) {
            const meta = yield* getImprovementApprovalMeta(sql, input.botThreadId, item.id);
            if (
              input.expectedApprovalRevision !== undefined &&
              (meta === null || meta.approvalRevision !== input.expectedApprovalRevision)
            ) {
              return yield* new NukoRsiError({
                message: `Verifier failure rejected: improvement "${item.id}" moved to a newer evaluation revision.`,
              });
            }
            if (
              item.verifierThreadId !== null &&
              input.expectedVerifierThreadId !== undefined &&
              item.verifierThreadId !== input.expectedVerifierThreadId
            ) {
              return yield* new NukoRsiError({
                message: `Verifier failure rejected: improvement "${item.id}" is bound to verifier thread "${item.verifierThreadId}".`,
              });
            }
            if (
              meta !== null &&
              meta.verifierRunId !== null &&
              input.expectedVerifierRunId !== undefined &&
              meta.verifierRunId !== input.expectedVerifierRunId
            ) {
              return yield* new NukoRsiError({
                message: `Verifier failure rejected: improvement "${item.id}" is bound to verifier run "${meta.verifierRunId}".`,
              });
            }
          }
          const model = input.verifierModel ?? item.verifierModel;
          const failedItem = yield* keepWaiting(sql, item, { reason, model, nowIso });
          const paid = (input.inputTokens ?? 0) + (input.outputTokens ?? 0) > 0;
          if (item.verifierNotes === reason && !paid) return failedItem;
          yield* recordVerifierTelemetryOutcome(sql, {
            botThreadId: input.botThreadId,
            improvementId: failedItem.id,
            verifierThreadId: input.verifierThreadId ?? item.verifierThreadId,
            verifierModel: model,
            outcome: input.outcome,
            durationMs: input.durationMs,
            inputTokens: input.inputTokens,
            outputTokens: input.outputTokens,
            usdCost: input.usdCost,
            failureSummary: reason,
            createdAt: nowIso,
            skipEnsureTables: true,
          });
          return failedItem;
        }),
      )
      .pipe(Effect.mapError(sqlErr));

    yield* notify(input.botThreadId);
    return updated;
  });

  const runImprovementVerification: RsiServiceShape["runImprovementVerification"] = Effect.fn(
    "NukoRsi.runImprovementVerification",
  )(function* (input: RsiRunVerificationInput) {
    const startMeta = yield* getImprovementApprovalMeta(
      sql,
      input.botThreadId,
      input.improvementId,
    ).pipe(Effect.orElseSucceed(() => null));
    const item = yield* getImprovement(sql, input.botThreadId, input.improvementId).pipe(
      Effect.mapError(sqlErr),
    );
    if (item === null) {
      return yield* new NukoRsiError({
        message: `Improvement "${input.improvementId}" not found.`,
      });
    }
    if (item.stage !== "evaluated") {
      return yield* new NukoRsiError({
        message: `Improvement "${item.id}" must be evaluated before verification (current stage: "${item.stage}").`,
      });
    }
    if (item.holdoutPassed !== true) {
      return yield* new NukoRsiError({
        message: `Cannot run verification for improvement "${item.id}" because its holdout evaluation did not pass.`,
      });
    }

    const evaluatedRevision = startMeta?.approvalRevision;
    if (input.automatic === true) {
      if (
        item.verifierThreadId !== null ||
        startMeta === null ||
        startMeta.verifierRunId !== null
      ) {
        return yield* new NukoRsiError({
          message: `Improvement "${item.id}" is bound to a verifier or unreadable; the automatic verifier does not run.`,
        });
      }
      const gate = yield* checkRsiSpendBudget(sql, input.botThreadId).pipe(Effect.mapError(sqlErr));
      if (!gate.allowed) {
        return yield* new NukoRsiError({
          message: `The automatic verifier does not run on "${item.id}": ${gate.reason}`,
        });
      }
    }
    const automaticGuard =
      input.automatic === true && startMeta !== null
        ? { expectUnboundAtRevision: startMeta.approvalRevision }
        : {};

    let reportedUsage: RsiVerifierUsage = {};
    const outcome = yield* runRsiVerifierStep({
      improvement: item,
      timeoutMs: input.timeoutMs ?? defaultVerifierTimeoutMs,
      verifierThreadId: input.verifierThreadId,
      verifierModel: input.verifierModel,
      run: () =>
        input.run(item, (usage) => {
          reportedUsage = usage;
        }),
    });
    const paidUsage =
      outcome.status === "timed_out" || outcome.status === "failed"
        ? {
            verifierModel: outcome.verifierModel ?? reportedUsage.model ?? null,
            inputTokens: reportedUsage.inputTokens,
            outputTokens: reportedUsage.outputTokens,
            usdCost: reportedUsage.usdCost,
          }
        : {
            verifierModel: outcome.verifierModel,
            inputTokens: outcome.inputTokens,
            outputTokens: outcome.outputTokens,
            cachedTokens: outcome.cachedTokens,
            usdCost: outcome.usdCost,
          };
    const recordUnwrittenUsage = (failureSummary: string) =>
      recordVerifierTelemetryOutcome(sql, {
        botThreadId: input.botThreadId,
        improvementId: item.id,
        verifierThreadId: outcome.verifierThreadId,
        outcome: "failed",
        durationMs: outcome.durationMs,
        ...paidUsage,
        failureSummary,
      }).pipe(Effect.ignore);

    const boundElsewhere = yield* getImprovement(sql, input.botThreadId, item.id).pipe(
      Effect.map(
        (current) =>
          current !== null &&
          current.verifierThreadId !== null &&
          current.verifierThreadId !== item.verifierThreadId &&
          current.verifierThreadId !== outcome.verifierThreadId,
      ),
      Effect.mapError(sqlErr),
    );
    if (boundElsewhere) {
      const error = new NukoRsiError({
        message: `Improvement "${item.id}" was bound to another verifier during verification; its outcome was not recorded.`,
      });
      yield* recordUnwrittenUsage(error.message);
      return yield* error;
    }

    if (outcome.status === "timed_out" || outcome.status === "failed") {
      const failedItem = yield* recordVerifierFailure({
        botThreadId: input.botThreadId,
        improvementId: item.id,
        outcome: outcome.status,
        reason: outcome.reason,
        durationMs: outcome.durationMs,
        verifierThreadId: outcome.verifierThreadId,
        ...paidUsage,
        ...(evaluatedRevision === undefined ? {} : { expectedApprovalRevision: evaluatedRevision }),
        ...automaticGuard,
      }).pipe(Effect.tapError((error) => recordUnwrittenUsage(error.message)));
      return { improvement: failedItem, outcome };
    }

    const verifiedResult = yield* verifyImprovement({
      botThreadId: input.botThreadId,
      improvementId: item.id,
      verifierThreadId: outcome.verifierThreadId,
      verifierModel: outcome.verifierModel,
      authorModel: outcome.authorModel,
      verdict: outcome.status,
      notes: outcome.notes,
      ...automaticGuard,
      ...(outcome.verifierRunRequestedAtIso === undefined
        ? {}
        : { verifierRunRequestedAtIso: outcome.verifierRunRequestedAtIso }),
    }).pipe(Effect.result);

    if (verifiedResult._tag === "Failure") {
      const reason = verifiedResult.failure.message;
      yield* recordVerifierTelemetryOutcome(sql, {
        botThreadId: input.botThreadId,
        improvementId: item.id,
        verifierThreadId: outcome.verifierThreadId,
        verifierModel: outcome.verifierModel,
        outcome: "failed",
        durationMs: outcome.durationMs,
        inputTokens: outcome.inputTokens,
        outputTokens: outcome.outputTokens,
        cachedTokens: outcome.cachedTokens,
        ...(outcome.usdCost === undefined ? {} : { usdCost: outcome.usdCost }),
        failureSummary: reason,
      }).pipe(Effect.ignore);
      return yield* verifiedResult.failure;
    }

    yield* recordVerifierTelemetryOutcome(sql, {
      botThreadId: input.botThreadId,
      improvementId: item.id,
      verifierThreadId: outcome.verifierThreadId,
      verifierModel: outcome.verifierModel,
      outcome: "completed",
      durationMs: outcome.durationMs,
      inputTokens: outcome.inputTokens,
      outputTokens: outcome.outputTokens,
      cachedTokens: outcome.cachedTokens,
      ...(outcome.usdCost === undefined ? {} : { usdCost: outcome.usdCost }),
    }).pipe(Effect.ignore);

    return { improvement: verifiedResult.success, outcome };
  });

  const adoptInTransaction = Effect.fn("NukoRsi.adoptInTransaction")(function* (
    input: RsiAdoptImprovementInput,
    room?: RoomForRule,
  ) {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const baselineWindowHours = 168;
    const baselineSinceIso = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(now) - baselineWindowHours * 3_600_000),
    );
    const explicitOverride = input.ownerApproved === true && input.ownerOverride === true;
    const ownerApprovedFlag = input.ownerApproved === true;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const item = yield* getImprovement(sql, input.botThreadId, input.improvementId);
        if (item === null) {
          return yield* new NukoRsiError({
            message: `Improvement "${input.improvementId}" not found.`,
          });
        }
        yield* assertExpectedCardInTx(input.botThreadId, item.id, input.expectedCard);
        const validAdoptStage =
          item.stage === "verified" || (explicitOverride && item.stage === "evaluated");
        if (!validAdoptStage) {
          return yield* new NukoRsiError({
            message: `Improvement "${item.id}" cannot be adopted from stage "${item.stage}". Complete evaluation and independent verification first.`,
          });
        }
        const gate = yield* checkRsiAdoptionGate(sql, input.botThreadId, item, {
          ownerApproved: input.ownerApproved,
          ownerOverride: explicitOverride,
        });
        if (!gate.allowed) {
          return yield* new NukoRsiError({ message: gate.reason });
        }

        const payload = parsePayload<Record<string, unknown>>(item.changePayloadJson);
        const behaviorHypothesisText =
          item.targetArtifact.startsWith("hypothesis:") &&
          item.domain === "behavior" &&
          typeof payload["text"] === "string" &&
          payload["text"].trim() !== "" &&
          payload["text"].trim().length <= 280 &&
          item.hypothesis.includes(payload["text"].trim())
            ? payload["text"].trim()
            : null;

        if (item.targetArtifact.startsWith("hypothesis:") && behaviorHypothesisText === null) {
          return yield* new NukoRsiError({
            message: `Descriptive hypothesis "${item.id}" cannot be adopted directly; create a concrete policy or code proposal with a validated change payload.`,
          });
        }
        const preWindowMetrics = yield* readTelemetryWindowMetrics(sql, input.botThreadId, {
          sinceIso: baselineSinceIso,
          untilIso: nowIso,
        });
        const telemetryBaseline: RsiAdoptionTelemetrySnapshot = {
          ...preWindowMetrics,
          capturedAt: nowIso,
          windowHours: baselineWindowHours,
        };
        let rollbackSnapshotJson: string | null =
          item.rollbackSnapshotJson ??
          (ownerApprovedFlag
            ? encodeRsiJson({
                kind: "meta",
                ownerApproved: true,
                adoptedAt: nowIso,
                telemetryBaseline,
              })
            : null);

        let priorBaselinePolicy: Readonly<Record<string, unknown>> | null = null;
        if (item.targetArtifact === "policy:memory") {
          const current = yield* getActiveMemoryPolicy(sql, input.botThreadId);
          priorBaselinePolicy = current.policy as unknown as Record<string, unknown>;
          rollbackSnapshotJson = encodeRsiJson({
            kind: "policy",
            policyKind: "memory",
            previousVersion: current.version,
            previousPolicy: current.policy,
            ownerApproved: ownerApprovedFlag,
            adoptedAt: nowIso,
            telemetryBaseline,
          });
          const decodedMemory = decodeMemoryPolicy({
            ...current.policy,
            ...(payload as Partial<RsiMemoryPolicy>),
          });
          if (Option.isNone(decodedMemory)) {
            return yield* new NukoRsiError({
              message:
                "Invalid memory policy payload: values failed RsiMemoryPolicy schema bounds.",
            });
          }
          const nextPolicy = decodedMemory.value;
          if (encodeRsiJson(nextPolicy) === encodeRsiJson(current.policy)) {
            return yield* new NukoRsiError({
              message: "Policy improvement payload contains no concrete memory policy changes.",
            });
          }
          yield* savePolicyCheckpoint(sql, {
            id: yield* makeId("pol"),
            botThreadId: input.botThreadId,
            policyKind: "memory",
            policyJson: encodeRsiJson(nextPolicy),
            improvementId: item.id,
            reason: item.title,
            nowIso,
          });
        } else if (item.targetArtifact === "policy:dream") {
          const current = yield* getActiveDreamPolicy(sql, input.botThreadId);
          priorBaselinePolicy = current.policy as unknown as Record<string, unknown>;
          rollbackSnapshotJson = encodeRsiJson({
            kind: "policy",
            policyKind: "dream",
            previousVersion: current.version,
            previousPolicy: current.policy,
            ownerApproved: ownerApprovedFlag,
            adoptedAt: nowIso,
            telemetryBaseline,
          });
          const decodedDream = decodeDreamPolicy({
            ...current.policy,
            ...(payload as Partial<RsiDreamPolicy>),
          });
          if (Option.isNone(decodedDream)) {
            return yield* new NukoRsiError({
              message: "Invalid dream policy payload: values failed RsiDreamPolicy schema bounds.",
            });
          }
          const nextPolicy = decodedDream.value;
          if (encodeRsiJson(nextPolicy) === encodeRsiJson(current.policy)) {
            return yield* new NukoRsiError({
              message: "Policy improvement payload contains no concrete dream policy changes.",
            });
          }
          yield* savePolicyCheckpoint(sql, {
            id: yield* makeId("pol"),
            botThreadId: input.botThreadId,
            policyKind: "dream",
            policyJson: encodeRsiJson(nextPolicy),
            improvementId: item.id,
            reason: item.title,
            nowIso,
          });
        } else if (item.targetArtifact === "policy:behavior" || behaviorHypothesisText !== null) {
          const current = yield* getActiveBehaviorPolicy(sql, input.botThreadId);
          priorBaselinePolicy = current.policy as unknown as Record<string, unknown>;
          const builtBehavior = buildCandidateBehaviorPolicy({
            currentPolicy: current.policy,
            payload,
            itemId: item.id,
            behaviorHypothesisText,
            markHypothesisVerified: true,
            room: room ?? {
              drops:
                input.expectedCard === undefined
                  ? []
                  : yield* droppedRulesOnCard(sql, input.expectedCard.questionId, item.id),
            },
            nowIso,
          });
          if (!builtBehavior.ok) {
            return yield* new NukoRsiError({ message: builtBehavior.reason });
          }
          const nextPolicy = builtBehavior.policy;
          if (encodeRsiJson(nextPolicy) === encodeRsiJson(current.policy)) {
            return yield* new NukoRsiError({
              message: "Policy improvement payload contains no concrete behavior policy changes.",
            });
          }
          const quality = evaluateBehaviorPolicyQuality(nextPolicy);
          const evaluatedSig = item.candidateMetrics?.["behavior_active_sig"];
          if (
            typeof evaluatedSig === "number" &&
            !explicitOverride &&
            computeBehaviorActiveSignature(nextPolicy) !== evaluatedSig &&
            !(ownerApprovedFlag && behaviorHypothesisText !== null)
          ) {
            return yield* new NukoRsiError({
              message:
                "Active behavior strategies changed since holdout evaluation; re-evaluate before adopting.",
            });
          }
          if (!quality.valid && (!ownerApprovedFlag || behaviorHypothesisText !== null)) {
            return yield* new NukoRsiError({
              message: `Behavior policy rejected by quality guard: ${quality.violations.join(", ")}.`,
            });
          }
          if (!explicitOverride) {
            // Enforce every authenticated owner correction (both train and holdout, including
            // corrections received after evaluation) against active (non-retired) strategies.
            const allBehaviorLive = yield* listCasesWithOwnerWords({
              botThreadId: input.botThreadId,
              domain: "behavior",
              limit: 100,
            });
            const activeStrategies = getActiveStrategies(nextPolicy);
            const contradicted = allBehaviorLive.find(
              ({ payload }) =>
                payload.kind === "owner_correction" &&
                activeStrategies.some(({ rule }) =>
                  ruleContradictsOwnerCorrection(
                    payload.ownerWords ?? payload.correctionText,
                    rule,
                  ),
                ),
            );
            if (contradicted !== undefined) {
              return yield* new NukoRsiError({
                message: `Behavior policy rejected: contradicts live owner correction (${contradicted.id}).`,
              });
            }
          }
          rollbackSnapshotJson = encodeRsiJson({
            kind: "policy",
            policyKind: "behavior",
            previousVersion: current.version,
            previousPolicy: current.policy,
            ownerApproved: ownerApprovedFlag,
            adoptedAt: nowIso,
            telemetryBaseline,
          });
          yield* savePolicyCheckpoint(sql, {
            id: yield* makeId("pol"),
            botThreadId: input.botThreadId,
            policyKind: "behavior",
            policyJson: encodeRsiJson(nextPolicy),
            improvementId: item.id,
            reason: item.title,
            nowIso,
          });
        } else if (item.targetArtifact.startsWith("budget:")) {
          const currentBudget = yield* getRsiBudget(sql, input.botThreadId);
          const budgetPatch: {
            dailyTokenBudget?: number;
            dailyUsdBudget?: number;
            maxConcurrentExperiments?: number;
            maxDailyAdoptions?: number;
            maxRecursionDepth?: number;
            maxBotPingPongPerHour?: number;
            autonomousEnabled?: boolean;
            autoApplyMemoryKnowledge?: boolean;
          } = {};
          const usdVal =
            typeof payload.dailyUsdBudget === "number"
              ? payload.dailyUsdBudget
              : typeof payload.dailyUsdLimit === "number"
                ? payload.dailyUsdLimit
                : undefined;
          if (
            typeof payload.dailyTokenBudget === "number" &&
            Number.isFinite(payload.dailyTokenBudget)
          ) {
            budgetPatch.dailyTokenBudget = Math.max(
              10_000,
              Math.min(50_000_000, Math.round(payload.dailyTokenBudget)),
            );
          }
          if (usdVal !== undefined && Number.isFinite(usdVal)) {
            budgetPatch.dailyUsdBudget = Math.max(0.05, Math.min(500, usdVal));
          }
          if (
            typeof payload.maxConcurrentExperiments === "number" &&
            Number.isFinite(payload.maxConcurrentExperiments)
          ) {
            budgetPatch.maxConcurrentExperiments = Math.max(
              1,
              Math.min(10, Math.round(payload.maxConcurrentExperiments)),
            );
          }
          if (
            typeof payload.maxDailyAdoptions === "number" &&
            Number.isFinite(payload.maxDailyAdoptions)
          ) {
            budgetPatch.maxDailyAdoptions = Math.max(
              1,
              Math.min(50, Math.round(payload.maxDailyAdoptions)),
            );
          }
          if (
            typeof payload.maxRecursionDepth === "number" &&
            Number.isFinite(payload.maxRecursionDepth)
          ) {
            budgetPatch.maxRecursionDepth = Math.max(
              1,
              Math.min(10, Math.round(payload.maxRecursionDepth)),
            );
          }
          if (
            typeof payload.maxBotPingPongPerHour === "number" &&
            Number.isFinite(payload.maxBotPingPongPerHour)
          ) {
            budgetPatch.maxBotPingPongPerHour = Math.max(
              1,
              Math.min(50, Math.round(payload.maxBotPingPongPerHour)),
            );
          }
          if (typeof payload.autonomousEnabled === "boolean") {
            budgetPatch.autonomousEnabled = payload.autonomousEnabled;
          }
          if (typeof payload.autoApplyMemoryKnowledge === "boolean") {
            budgetPatch.autoApplyMemoryKnowledge = payload.autoApplyMemoryKnowledge;
          }
          if (Object.keys(budgetPatch).length > 0) {
            rollbackSnapshotJson = encodeRsiJson({
              kind: "budget",
              previousBudget: {
                dailyTokenBudget: currentBudget.dailyTokenBudget,
                dailyUsdBudget: currentBudget.dailyUsdBudget,
                maxConcurrentExperiments: currentBudget.maxConcurrentExperiments,
                maxDailyAdoptions: currentBudget.maxDailyAdoptions,
                maxRecursionDepth: currentBudget.maxRecursionDepth,
                maxBotPingPongPerHour: currentBudget.maxBotPingPongPerHour,
                autonomousEnabled: currentBudget.autonomousEnabled,
                autoApplyMemoryKnowledge: currentBudget.autoApplyMemoryKnowledge,
              },
              ownerApproved: ownerApprovedFlag,
              adoptedAt: nowIso,
            });
            yield* upsertRsiBudget(sql, input.botThreadId, budgetPatch);
          }
        }

        const nextItem: RsiImprovement = {
          ...item,
          stage: "adopted",
          rollbackSnapshotJson,
          decisionReason:
            input.reason ??
            (input.ownerApproved
              ? "Approved by owner."
              : "Auto-adopted after verified improvement."),
          updatedAt: nowIso,
          decidedAt: nowIso,
        };
        yield* saveImprovement(sql, nextItem);
        yield* recordLedgerOutcome({
          item: nextItem,
          verdict: "validated",
          evidenceSummary: nextItem.decisionReason ?? "Adopted after verified evaluation.",
          reopenCondition: "code_change_in_target",
          createdAt: nowIso,
          baselinePolicy: priorBaselinePolicy,
        });
        if (item.weaknessId !== null) {
          yield* updateWeaknessStatus(sql, {
            botThreadId: input.botThreadId,
            weaknessId: item.weaknessId,
            status: "resolved",
            preserveDismissed: true,
            nowIso,
          });
        }
        if (
          item.id.startsWith("dhyp_") &&
          typeof payload.occurrenceId === "string" &&
          payload.occurrenceId !== ""
        ) {
          yield* incrementDreamReportAppliedCount(sql, input.botThreadId, payload.occurrenceId);
        }
        return nextItem;
      }),
    );
  });

  const adoptImprovement = Effect.fn("NukoRsi.adoptImprovement")(function* (
    input: RsiAdoptImprovementInput,
  ) {
    const updated = yield* adoptInTransaction(input).pipe(Effect.mapError(sqlErr));
    yield* notify(input.botThreadId);
    return updated;
  });

  const rehearse = Effect.fn("NukoRsi.rehearse")(function* (ideas: ReadonlyArray<LinkedIdea>) {
    const refused = new Map<string, string | null>();
    const drops: Array<DroppedRule> = [];
    const keep = new Set(ideas.map(({ id }) => id));
    const activeRules = (idea: LinkedIdea) =>
      Effect.map(getActiveBehaviorPolicy(sql, botOf(idea)), ({ policy }) =>
        getActiveStrategies(policy),
      );
    const undo = new NukoRsiError({ message: "Rehearsed." });
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (const idea of ideas) {
            const before = yield* activeRules(idea);
            const tried = yield* adoptInTransaction(
              { botThreadId: botOf(idea), improvementId: idea.id, ownerApproved: true },
              { keep },
            ).pipe(Effect.result);
            if (tried._tag === "Success") {
              const after = new Set((yield* activeRules(idea)).map(({ id }) => id));
              for (const { id, rule } of before)
                if (!after.has(id)) drops.push({ ideaId: idea.id, bot: idea.bot, id, rule });
              continue;
            }
            if (!isNukoRsiError(tried.failure)) return yield* tried.failure;
            const { message } = tried.failure;
            refused.set(idea.id, message === NO_ROOM ? null : message);
          }
          return yield* undo;
        }),
      )
      .pipe(
        Effect.catchIf(
          (error) => error === undo,
          () => Effect.void,
        ),
      );
    return { refused, drops };
  });

  const withDrops = (rules: ReadonlyArray<ApprovedRule>, drops: ReadonlyArray<DroppedRule>) =>
    rules.map((rule) => ({
      ...rule,
      drops: drops.filter(({ ideaId }) => rule.ideas.some(({ id }) => id === ideaId)),
    }));

  const rulesCardOpen = Effect.gen(function* () {
    if (Option.isNone(botChatOpt)) return false;
    for (const { id } of yield* linkedCards(sql)) {
      const card = yield* botChatOpt.value.delivery.find(id);
      if (card?.status === "open" && !card.closed) return true;
    }
    return false;
  });

  const approvedRules: RsiServiceShape["approvedRules"] = Effect.fn("NukoRsi.approvedRules")(
    function* () {
      if (yield* rulesCardOpen) return null;
      const without = new Set<string>();
      for (;;) {
        const waiting = yield* waitingRules(sql, without);
        const ideas = waiting.flatMap((rule) => rule.ideas);
        const { refused, drops } = yield* rehearse(ideas);
        if (refused.size === 0) return withDrops(waiting, drops);
        for (const idea of ideas) {
          const reason = refused.get(idea.id);
          if (reason === undefined) continue;
          without.add(idea.id);
          yield* Effect.logWarning("An approved rule cannot be applied, so nobody is asked.", {
            improvementId: idea.id,
            reason: reason ?? "The Bot has no room for another rule.",
          });
          if (reason !== null)
            yield* decideImprovement({
              botThreadId: botOf(idea),
              improvementId: idea.id,
              decision: "reject",
              reason: `It cannot be applied: ${reason}`,
            });
        }
      }
    },
    Effect.mapError(sqlErr),
  );

  const rollbackImprovement = Effect.fn("NukoRsi.rollbackImprovement")(function* (
    botThreadId: ThreadId,
    improvementId: string,
    reason: string,
    ownerApproved = false,
    expectedCard?: RsiExpectedCardGuard,
  ) {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const nowMs = DateTime.toEpochMillis(now);

    const updated = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const item = yield* getImprovement(sql, botThreadId, improvementId);
          if (item === null) {
            return yield* new NukoRsiError({
              message: `Improvement "${improvementId}" not found.`,
            });
          }
          yield* assertExpectedCardInTx(botThreadId, item.id, expectedCard);
          if (item.stage !== "adopted") {
            return yield* new NukoRsiError({
              message: `Only adopted improvements can be rolled back (current stage: "${item.stage}").`,
            });
          }
          const snap =
            item.rollbackSnapshotJson === null
              ? null
              : parsePayload<{
                  kind?: string;
                  policyKind?: RsiPolicyKind;
                  previousVersion?: number;
                  previousPolicy?: Record<string, unknown>;
                  previousBudget?: Partial<Omit<RsiBudgetConfig, "botThreadId" | "updatedAt">>;
                  ownerApproved?: boolean;
                }>(item.rollbackSnapshotJson);

          if (
            !ownerApproved &&
            (item.requiresOwnerApproval ||
              item.riskTier === "protected_control" ||
              snap?.ownerApproved === true)
          ) {
            return yield* new NukoRsiError({
              message: `Rolling back protected or owner-approved improvement "${item.id}" requires owner approval.`,
            });
          }

          if (snap !== null && snap.kind === "policy" && snap.policyKind !== undefined) {
            const activeCheckpoint = yield* getActivePolicyCheckpoint(
              sql,
              botThreadId,
              snap.policyKind,
            );
            const isNewest = activeCheckpoint?.improvementId === item.id;
            const isLearnedRule =
              snap.policyKind === "behavior" && item.targetArtifact.startsWith("hypothesis:");
            if (!isNewest && !isLearnedRule) {
              return yield* new NukoRsiError({
                message: `Cannot roll back improvement "${item.id}": a newer ${snap.policyKind} policy checkpoint is currently active.`,
              });
            }
            const inUse = (yield* getActiveBehaviorPolicy(sql, botThreadId)).policy;
            if (isLearnedRule && !getActiveStrategies(inUse).some(({ id }) => id === item.id)) {
              return yield* new NukoRsiError({
                message: `"${item.title}" is no longer in use, so there is nothing to roll back.`,
              });
            }
            const previousVersion = isNewest ? snap.previousVersion : undefined;
            let restoredPolicy = isNewest
              ? snap.previousPolicy
              : (takeBackRule(inUse, item.id, nowIso) as unknown as Record<string, unknown>);
            let behaviorUtilityPreserved = false;
            if (isNewest && snap.policyKind === "behavior" && snap.previousPolicy !== undefined) {
              const decodedPrev = decodeBehaviorPolicy(snap.previousPolicy);
              if (Option.isSome(decodedPrev)) {
                const merged = preserveUtilityOnBehaviorRollback(decodedPrev.value, inUse, nowIso);
                if (merged.changed) {
                  restoredPolicy = merged.policy as unknown as Record<string, unknown>;
                  behaviorUtilityPreserved = true;
                }
              }
            }
            if (typeof previousVersion === "number" && previousVersion >= 1) {
              yield* activatePolicyVersion(sql, botThreadId, snap.policyKind, previousVersion);
              if (behaviorUtilityPreserved && restoredPolicy !== undefined) {
                yield* updateActivePolicyJson(sql, {
                  botThreadId,
                  policyKind: snap.policyKind,
                  expectedVersion: previousVersion,
                  policyJson: encodeRsiJson(restoredPolicy),
                });
              }
            } else if (restoredPolicy !== undefined) {
              yield* savePolicyCheckpoint(sql, {
                id: yield* makeId("pol"),
                botThreadId,
                policyKind: snap.policyKind,
                policyJson: encodeRsiJson(restoredPolicy),
                improvementId: item.id,
                reason: `Rollback: ${reason}`,
                nowIso,
              });
            }
          } else if (snap !== null && snap.kind === "budget" && snap.previousBudget !== undefined) {
            yield* upsertRsiBudget(sql, botThreadId, snap.previousBudget);
          }

          const nextItem: RsiImprovement = {
            ...item,
            stage: "rolled_back",
            decisionReason: reason.slice(0, 4_000),
            updatedAt: nowIso,
            decidedAt: nowIso,
          };
          yield* saveImprovement(sql, nextItem);
          yield* recordLedgerOutcome({
            item: nextItem,
            verdict: "rolled_back",
            evidenceSummary: reason.slice(0, 4_000),
            reopenCondition: ownerApproved ? "owner_reopen" : "new_live_failure",
            createdAt: nowIso,
            baselinePolicy: snap?.previousPolicy ?? null,
          });
          if (item.weaknessId !== null) {
            const wk = yield* updateWeaknessStatus(sql, {
              botThreadId,
              weaknessId: item.weaknessId,
              status: "open",
              preserveDismissed: true,
              incrementFailure: true,
              cooldownUntil: computeCooldownIso(nowMs, 1),
              nowIso,
            });
            if (wk !== null && wk.failureCount > 1) {
              yield* updateWeaknessStatus(sql, {
                botThreadId,
                weaknessId: item.weaknessId,
                status: "open",
                preserveDismissed: true,
                cooldownUntil: computeCooldownIso(nowMs, wk.failureCount),
                nowIso,
              });
            }
          }
          return nextItem;
        }),
      )
      .pipe(Effect.mapError(sqlErr));
    yield* notify(botThreadId);
    return updated;
  });

  const decideImprovement = Effect.fn("NukoRsi.decideImprovement")(function* (input: {
    readonly botThreadId: ThreadId;
    readonly improvementId: string;
    readonly decision: "approve" | "reject" | "rollback";
    readonly reason?: string;
    readonly expectedCard?: RsiExpectedCardGuard | undefined;
  }) {
    if (input.decision === "approve") {
      const adopted = yield* adoptImprovement({
        botThreadId: input.botThreadId,
        improvementId: input.improvementId,
        ownerApproved: true,
        ownerOverride: false,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.expectedCard === undefined ? {} : { expectedCard: input.expectedCard }),
      });
      yield* closeApprovalCardForItem(
        input.botThreadId,
        input.improvementId,
        input.reason ?? "Approved.",
        "approval",
      );
      return adopted;
    }
    if (input.decision === "rollback") {
      const rolled = yield* rollbackImprovement(
        input.botThreadId,
        input.improvementId,
        input.reason ?? "Rolled back by owner.",
        true,
        input.expectedCard,
      );
      yield* closeApprovalCardForItem(
        input.botThreadId,
        input.improvementId,
        input.reason ?? "Rolled back.",
        "rollback",
      );
      return rolled;
    }
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const nowMs = DateTime.toEpochMillis(now);
    const updated = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const item = yield* getImprovement(sql, input.botThreadId, input.improvementId);
          if (item === null) {
            return yield* new NukoRsiError({
              message: `Improvement "${input.improvementId}" not found.`,
            });
          }
          yield* assertExpectedCardInTx(input.botThreadId, item.id, input.expectedCard);
          if (
            item.stage === "adopted" ||
            item.stage === "rolled_back" ||
            item.stage === "rejected"
          ) {
            return yield* new NukoRsiError({
              message: `Cannot reject improvement "${item.id}" in terminal stage "${item.stage}". Use rollback for adopted improvements.`,
            });
          }
          const nextItem: RsiImprovement = {
            ...item,
            stage: "rejected",
            decisionReason: input.reason ?? "Rejected by owner.",
            updatedAt: nowIso,
            decidedAt: nowIso,
          };
          yield* saveImprovement(sql, nextItem);
          yield* recordLedgerOutcome({
            item: nextItem,
            verdict: "rejected",
            evidenceSummary: nextItem.decisionReason ?? "Rejected by owner.",
            reopenCondition: "owner_reopen",
            createdAt: nowIso,
          });
          if (item.weaknessId !== null) {
            yield* updateWeaknessStatus(sql, {
              botThreadId: input.botThreadId,
              weaknessId: item.weaknessId,
              status: "open",
              preserveDismissed: true,
              incrementFailure: true,
              cooldownUntil: computeCooldownIso(nowMs, 2),
              nowIso,
            });
          }
          return nextItem;
        }),
      )
      .pipe(Effect.mapError(sqlErr));
    yield* closeApprovalCardForItem(
      input.botThreadId,
      input.improvementId,
      input.reason ?? "Rejected.",
      "approval",
    );
    yield* notify(input.botThreadId);
    return updated;
  });

  const applyRulesAnswer = Effect.fn("NukoRsi.applyRulesAnswer")(function* (
    input: RsiApplyApprovalCardAnswerInput,
  ) {
    const { questionId } = input;
    const linked = yield* linkedIdeas(sql, questionId).pipe(Effect.orElseSucceed(() => []));
    const ideas = linked.filter(({ stage }) => stage === "verified");
    if (ideas.length === 0) {
      const settled = (["adopted", "rejected"] as const).flatMap((stage) => {
        const titles = titlesOf(linked.filter((idea) => idea.stage === stage));
        return titles === "" ? [] : [`${stage === "adopted" ? "applied" : "dropped"}: ${titles}.`];
      });
      return {
        status: "already_settled" as const,
        note:
          settled.length === 0
            ? "this card was replaced; no rule changed."
            : `already carried out. ${settled.join(" ")}`,
      };
    }
    const decision = interpretRsiApprovalAnswer(input.answer, "approval");
    if (decision !== "approve" && decision !== "reject") {
      yield* unlinkIdeas(sql, questionId).pipe(Effect.ignore({ log: true }));
      return { status: "ambiguous" as const };
    }
    const done: Array<LinkedIdea> = [];
    const failed: Array<LinkedIdea> = [];
    for (const idea of ideas) {
      const result = yield* decideImprovement({
        botThreadId: botOf(idea),
        improvementId: idea.id,
        decision,
        reason: `${decision === "approve" ? "Approved" : "Rejected"} by ${ownerWords().Name}.`,
        expectedCard: { kind: "approval", questionId, revision: idea.approval_revision },
      }).pipe(Effect.result);
      if (result._tag === "Success") {
        done.push(idea);
        continue;
      }
      failed.push(idea);
      if (result.failure.message === NO_ROOM)
        yield* setImprovementApprovalQuestionId(sql, botOf(idea), idea.id, null).pipe(
          Effect.ignore({ log: true }),
        );
      yield* Effect.logWarning("Could not carry out the owner's answer about a rule.", {
        improvementId: idea.id,
        decision,
        error: result.failure.message,
      });
    }
    const sentences = [
      ...(done.length === 0
        ? []
        : [
            decision === "approve"
              ? `applied${failed.length === 0 ? " for every Bot on the card" : ""}: ${titlesOf(done)}.`
              : `dropped: ${titlesOf(done)}.`,
          ]),
      ...(failed.length === 0
        ? []
        : [
            `not saved yet, Nuko tries again by itself: ${failed.map(({ title, bot }) => `"${title}" for ${bot ?? "a Bot"}`).join(", ")}.`,
          ]),
    ];
    return {
      status:
        done.length === 0
          ? ("failed" as const)
          : decision === "approve"
            ? ("applied" as const)
            : ("rejected" as const),
      note: sentences.join(" "),
    };
  });

  const applyApprovalCardAnswer: RsiServiceShape["applyApprovalCardAnswer"] = Effect.fn(
    "NukoRsi.applyApprovalCardAnswer",
  )(function* (input: RsiApplyApprovalCardAnswerInput) {
    const kind: RsiCardKind = input.kind ?? "approval";
    if (kind === "approval") return yield* applyRulesAnswer(input);
    const item = yield* getImprovement(sql, input.botThreadId, input.improvementId).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (item === null) {
      return {
        status: "failed" as const,
        note: `RSI improvement "${input.improvementId}" was not found.`,
      };
    }
    const meta = yield* getImprovementApprovalMeta(
      sql,
      input.botThreadId,
      input.improvementId,
    ).pipe(Effect.orElseSucceed(() => null));
    const linkedQuestionId = meta?.rollbackQuestionId ?? null;
    const expectedRevision = meta?.rollbackRevision;
    if (
      meta === null ||
      linkedQuestionId === null ||
      linkedQuestionId !== input.questionId ||
      expectedRevision !== input.revision
    ) {
      return {
        status: "already_settled" as const,
        note: `this ${kind} card for RSI improvement "${item.id}" is stale or superseded; no change was made.`,
      };
    }

    const decision = interpretRsiApprovalAnswer(input.answer, kind);
    if (decision === "ambiguous") {
      return { status: "ambiguous" as const };
    }

    if (decision === "keep_active") {
      return {
        status: "kept_active" as const,
        note: `kept RSI improvement "${item.id}" ("${item.title}") active. Do not roll it back.`,
      };
    }

    if (decision !== "rollback") return { status: "ambiguous" as const };
    if (item.stage === "rolled_back") {
      return {
        status: "already_settled" as const,
        note: `RSI improvement "${item.id}" ("${item.title}") was already rolled back.`,
      };
    }
    if (item.stage === "rejected") {
      return {
        status: "already_settled" as const,
        note: `RSI improvement "${item.id}" ("${item.title}") was already rejected and never applied.`,
      };
    }

    const res = yield* decideImprovement({
      botThreadId: input.botThreadId,
      improvementId: item.id,
      decision,
      reason: `Rolled back by ${ownerWords().Name} via rollback card.`,
      expectedCard: {
        kind,
        questionId: input.questionId,
        revision: input.revision,
      },
    }).pipe(Effect.result);

    if (res._tag === "Failure") {
      if (res.failure.message.startsWith("Stale or mismatched approval card")) {
        return {
          status: "already_settled" as const,
          note: `this ${kind} card for RSI improvement "${item.id}" is stale or superseded; no change was made.`,
        };
      }
      return {
        status: "failed" as const,
        note: `could not ${decision} RSI improvement "${item.id}" (${res.failure.message}).`,
      };
    }

    return {
      status: "rolled_back" as const,
      note: `rolled back RSI improvement "${item.id}" ("${item.title}"). Do not roll it back again.`,
    };
  });

  const dismissApprovalCard: RsiServiceShape["dismissApprovalCard"] = Effect.fn(
    "NukoRsi.dismissApprovalCard",
  )(function* (input: RsiDismissApprovalCardInput) {
    // Dismissing a rollback card leaves the change active; dismissing a rules card leaves them waiting.
    if (input.kind === "approval")
      yield* unlinkIdeas(sql, input.questionId).pipe(Effect.ignore({ log: true }));
    return { settled: false };
  });

  const rollbackPolicy = Effect.fn("NukoRsi.rollbackPolicy")(function* (
    botThreadId: ThreadId,
    policyKind: RsiPolicyKind,
    version: number,
  ) {
    const activated = yield* activatePolicyVersion(sql, botThreadId, policyKind, version).pipe(
      Effect.mapError(sqlErr),
    );
    if (activated === null) {
      return yield* new NukoRsiError({
        message: `Policy checkpoint ${policyKind} v${version} not found.`,
      });
    }
    yield* notify(botThreadId);
    return activated;
  });

  const reconcile = Effect.fn("NukoRsi.reconcile")(function* () {
    const paused = Option.isSome(restartPauseOpt)
      ? yield* restartPauseOpt.value.pipe(Effect.orElseSucceed(() => false))
      : false;
    if (paused) return { expired: 0, rolledBack: 0, verifierTimedOut: 0 };

    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);
    let expired = 0;
    let rolledBack = 0;
    let verifierTimedOut = 0;
    const chief = yield* chiefBot(sql, true).pipe(Effect.orElseSucceed(() => null));

    const commitVerifierAbort = Effect.fn("NukoRsi.commitVerifierAbort")(function* (input: {
      readonly item: RsiImprovement;
      readonly outcome: "timed_out" | "failed";
      readonly reason: string;
      readonly durationMs: number;
      readonly verifierThreadId: string | null;
      readonly verifierModel: string | null;
    }) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const current = yield* getImprovement(sql, input.item.botThreadId, input.item.id);
            if (
              current === null ||
              current.stage !== "evaluated" ||
              current.verifierVerdict !== "pending" ||
              current.updatedAt !== input.item.updatedAt
            ) {
              return false;
            }
            const model = input.verifierModel ?? current.verifierModel;
            yield* keepWaiting(sql, current, { reason: input.reason, model, nowIso });
            yield* recordVerifierTelemetryOutcome(sql, {
              botThreadId: current.botThreadId,
              improvementId: current.id,
              verifierThreadId: input.verifierThreadId ?? current.verifierThreadId,
              verifierModel: model,
              outcome: input.outcome,
              durationMs: input.durationMs,
              failureSummary: input.reason,
              createdAt: nowIso,
              skipEnsureTables: true,
            });
            return true;
          }),
        )
        .pipe(Effect.orElseSucceed(() => false));
    });

    if (!requeued)
      requeued = yield* requeueUnjudged(sql, nowIso).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

    // 1. Expire stale in-flight experiments and hung verifiers, and sync approval/rollback cards.
    const active = yield* listActiveImprovementsAllBots(sql).pipe(Effect.orElseSucceed(() => []));
    for (const item of active) {
      if (LESSONS.some((one) => one.retired && one.targetArtifact === item.targetArtifact)) {
        yield* decideImprovement({
          botThreadId: item.botThreadId,
          improvementId: item.id,
          decision: "reject",
          reason: "This rule would make a Bot ask more questions.",
        }).pipe(Effect.ignore({ log: true }));
        continue;
      }
      if (item.stage === "evaluated" && item.verifierVerdict === "pending") {
        const meta = yield* getImprovementApprovalMeta(sql, item.botThreadId, item.id).pipe(
          Effect.orElseSucceed(() => null),
        );
        let boundVerifierThreadId = item.verifierThreadId;
        let boundVerifierRunId = meta?.verifierRunId ?? null;
        let boundVerifierModel = item.verifierModel;
        const approvalRevision = meta?.approvalRevision ?? 1;
        const updatedMs = Date.parse(item.updatedAt);

        if (
          (boundVerifierThreadId === null || boundVerifierRunId === null) &&
          Option.isSome(projectionsOpt)
        ) {
          const projections = projectionsOpt.value;
          const candidateThreadIds =
            boundVerifierThreadId !== null
              ? [ThreadId.make(boundVerifierThreadId)]
              : yield* Effect.all([
                  projections
                    .listAppOwnedChildThreadIds(item.botThreadId)
                    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ThreadId>)),
                  projections
                    .listGroupedWorkerIds(item.botThreadId)
                    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ThreadId>)),
                ]).pipe(Effect.map(([a, b]) => [...new Set([...a, ...b])]));
          for (const childId of candidateThreadIds) {
            if (childId === item.botThreadId || childId === item.workerThreadId) continue;
            const childRec = yield* projections
              .getThreadRecords(childId, ["messages", "runs"], { messageRoles: ["user"] })
              .pipe(Effect.orElseSucceed(() => null));
            if (childRec === null || childRec.thread.deletedAt !== null) continue;
            const matchedRun = selectRsiVerifierRun({
              runs: childRec.runs,
              messages: childRec.messages,
              improvementId: item.id,
              sinceMs: updatedMs,
              requireExplicitDirective: true,
            });
            if (matchedRun !== null) {
              boundVerifierThreadId = childId;
              boundVerifierRunId = matchedRun.id;
              boundVerifierModel = childRec.thread.modelSelection.model;
              yield* attachImprovementVerifierThread(sql, {
                botThreadId: item.botThreadId,
                improvementId: item.id,
                verifierThreadId: boundVerifierThreadId,
                verifierRunId: boundVerifierRunId,
                verifierModel: boundVerifierModel,
                expectedApprovalRevision: approvalRevision,
              }).pipe(Effect.ignore);
              break;
            }
          }
        }

        let handledByRunCheck = false;
        if (boundVerifierThreadId !== null && Option.isSome(projectionsOpt)) {
          const verifierId = ThreadId.make(boundVerifierThreadId);
          const rec = yield* projectionsOpt.value
            .getThreadRecords(verifierId, ["messages", "runs"], { messageRoles: ["user"] })
            .pipe(Effect.orElseSucceed(() => null));
          if (rec !== null && rec.thread.deletedAt === null) {
            boundVerifierModel = boundVerifierModel ?? rec.thread.modelSelection.model;
            const targetRun = selectRsiVerifierRun({
              runs: rec.runs,
              messages: rec.messages,
              improvementId: item.id,
              boundRunId: boundVerifierRunId,
              sinceMs: updatedMs,
              requireExplicitDirective: true,
            });
            if (targetRun !== null) {
              const runRequestedMs = DateTime.toEpochMillis(targetRun.requestedAt);
              const totalElapsedMs = Math.max(0, nowMs - runRequestedMs);
              const executionElapsedMs = getActiveVerifierExecutionElapsedMs(targetRun, nowMs);
              const isTerminalFailure = isVerifierTerminalFailureStatus(targetRun.status);

              if (executionElapsedMs !== null && executionElapsedMs >= defaultVerifierTimeoutMs) {
                const reason = `Verifier thread "${boundVerifierThreadId}" timed out after ${Math.round(executionElapsedMs / 1_000)}s without completing.`;
                if (Option.isSome(threadsOpt)) {
                  yield* threadsOpt.value
                    .dispatch({
                      type: "run.interrupt",
                      commandId: CommandId.make(`rsi-verifier-timeout:${item.id}:${targetRun.id}`),
                      threadId: verifierId,
                      runId: targetRun.id,
                      reason,
                    })
                    .pipe(Effect.ignore);
                }
                const committed = yield* commitVerifierAbort({
                  item,
                  outcome: "timed_out",
                  reason,
                  durationMs: executionElapsedMs,
                  verifierThreadId: boundVerifierThreadId,
                  verifierModel: boundVerifierModel,
                });
                if (committed) {
                  yield* notify(item.botThreadId);
                  expired += 1;
                  verifierTimedOut += 1;
                }
                handledByRunCheck = true;
              } else if (isTerminalFailure) {
                const reason = `Verifier thread "${boundVerifierThreadId}" ended with status "${targetRun.status}" without a verdict.`;
                const committed = yield* commitVerifierAbort({
                  item,
                  outcome: "failed",
                  reason,
                  durationMs: totalElapsedMs,
                  verifierThreadId: boundVerifierThreadId,
                  verifierModel: boundVerifierModel,
                });
                if (committed) {
                  yield* notify(item.botThreadId);
                  expired += 1;
                }
                handledByRunCheck = true;
              }
            }
          }
        }

        const strandedVerifier =
          !handledByRunCheck &&
          boundVerifierThreadId === null &&
          item.holdoutPassed === true &&
          (yield* checkRsiSpendBudget(sql, item.botThreadId).pipe(
            Effect.map((gate) => gate.allowed),
            Effect.orElseSucceed(() => false),
          ))
            ? verifierFor(item)
            : undefined;
        if (strandedVerifier !== undefined) {
          if (!dueForVerdict(item, nowMs)) continue;
          yield* runImprovementVerification({
            botThreadId: item.botThreadId,
            improvementId: item.id,
            run: strandedVerifier,
            automatic: true,
          }).pipe(Effect.ignore);
          continue;
        }
        if (!handledByRunCheck) {
          const elapsedMs = Number.isFinite(updatedMs) ? nowMs - updatedMs : 0;
          if (
            (item.verifierNotes === null || boundVerifierThreadId !== null) &&
            elapsedMs >= pendingVerificationTimeoutMs
          ) {
            const reason = `Verifier timed out after ${Math.round(elapsedMs / 1_000)}s without verdict.`;
            const committed = yield* commitVerifierAbort({
              item,
              outcome: "timed_out",
              reason,
              durationMs: elapsedMs,
              verifierThreadId: boundVerifierThreadId,
              verifierModel: boundVerifierModel,
            });
            if (committed) {
              yield* notify(item.botThreadId);
              expired += 1;
              verifierTimedOut += 1;
            }
          }
        }
        continue;
      }
      if (needsOwnerApprovalCard(item)) {
        const questionId = (yield* getImprovementApprovalMeta(sql, item.botThreadId, item.id).pipe(
          Effect.orElseSucceed(() => null),
        ))?.approvalQuestionId;
        if (questionId == null || Option.isNone(botChatOpt)) continue;
        const found = yield* botChatOpt.value.delivery.find(questionId).pipe(Effect.option);
        if (Option.isNone(found)) continue;
        const card = found.value;
        const old = parseRsiCardSourceKey(card?.sourceKey)?.improvementId === item.id;
        if (card?.status === "answered" && card.answer !== null && card.answeredBy === null) {
          const { status } = yield* applyRulesAnswer({
            botThreadId: item.botThreadId,
            improvementId: item.id,
            questionId,
            revision: 1,
            answer: card.answer,
          });
          if (!old || status !== "ambiguous") continue;
        } else if (card?.status === "open" && !card.closed) {
          if (!old && (chief === null || card.botThreadId === chief)) continue;
          yield* closeCardById(questionId, "Asked once for all Bots instead.");
          const after = yield* botChatOpt.value.delivery.find(questionId).pipe(Effect.option);
          if (Option.isNone(after) || after.value?.closed === false) continue;
        }
        yield* (
          old && isJudgedHere(item) ? judgeAgain(sql, item.id, nowMs) : unlinkIdeas(sql, questionId)
        ).pipe(Effect.ignore({ log: true }));
        continue;
      }
      if (item.stage !== "experimenting") continue;
      const updatedMs = Date.parse(item.updatedAt);
      if (Number.isFinite(updatedMs) && nowMs - updatedMs > STALE_EXPERIMENT_MS) {
        const committed = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const current = yield* getImprovement(sql, item.botThreadId, item.id);
              if (
                current === null ||
                current.stage !== "experimenting" ||
                current.updatedAt !== item.updatedAt
              ) {
                return false;
              }
              const next: RsiImprovement = {
                ...current,
                stage: "rejected",
                decisionReason: "Experiment timed out after 24h without completion.",
                updatedAt: nowIso,
                decidedAt: nowIso,
              };
              yield* saveImprovement(sql, next);
              yield* recordLedgerOutcome({
                item: next,
                verdict: "inconclusive",
                evidenceSummary: next.decisionReason ?? "Experiment timed out after 24h.",
                reopenCondition: "new_live_failure",
                createdAt: nowIso,
              });
              if (current.weaknessId !== null) {
                yield* updateWeaknessStatus(sql, {
                  botThreadId: current.botThreadId,
                  weaknessId: current.weaknessId,
                  status: "open",
                  preserveDismissed: true,
                  incrementFailure: true,
                  cooldownUntil: computeCooldownIso(nowMs, 1),
                  nowIso,
                });
              }
              return true;
            }),
          )
          .pipe(Effect.orElseSucceed(() => false));
        if (committed) {
          yield* notify(item.botThreadId);
          expired += 1;
        }
      }
    }

    // 2. Post-adoption regression sentinel: inspect the active checkpoint for EACH auto_safe
    // policy kind (memory, dream), ordered most-recently-adopted first so a bot-wide telemetry
    // regression rolls back at most one policy per cycle and never cascades into a restored checkpoint.
    const botIds = yield* listKnownRsiBotIds(sql).pipe(Effect.orElseSucceed(() => []));
    for (const botId of botIds) {
      const latestRollbackRows = yield* sql<{ readonly last_rollback_at: string | null }>`
        SELECT MAX(decided_at) AS last_rollback_at
        FROM nuko_rsi_improvements
        WHERE bot_thread_id = ${botId} AND stage = 'rolled_back'
      `.pipe(Effect.orElseSucceed(() => [{ last_rollback_at: null }]));
      const lastRollbackAt = latestRollbackRows[0]?.last_rollback_at ?? null;

      const activeCandidates: Array<{
        readonly policyKind: "memory" | "dream";
        readonly activeCheckpoint: import("@t3tools/contracts/nuko/rsi").RsiPolicyCheckpoint;
        readonly activeAdopted: RsiImprovement;
        readonly snap: Partial<{
          ownerApproved?: boolean;
          adoptedAt?: string;
          previousPolicy?: Record<string, unknown>;
          telemetryBaseline?: RsiAdoptionTelemetrySnapshot;
        }>;
      }> = [];
      for (const policyKind of ["memory", "dream"] as const) {
        const activeCheckpoint = yield* getActivePolicyCheckpoint(sql, botId, policyKind).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (activeCheckpoint === null || activeCheckpoint.improvementId === null) continue;
        const activeAdopted = yield* getImprovement(
          sql,
          botId,
          activeCheckpoint.improvementId,
        ).pipe(Effect.orElseSucceed(() => null));
        if (
          activeAdopted === null ||
          activeAdopted.stage !== "adopted" ||
          activeAdopted.riskTier !== "auto_safe" ||
          activeAdopted.rollbackSnapshotJson === null
        ) {
          continue;
        }
        const snap = parsePayload<{
          ownerApproved?: boolean;
          adoptedAt?: string;
          previousPolicy?: Record<string, unknown>;
          telemetryBaseline?: RsiAdoptionTelemetrySnapshot;
        }>(activeAdopted.rollbackSnapshotJson);
        if (snap.ownerApproved === true) continue;
        activeCandidates.push({ policyKind, activeCheckpoint, activeAdopted, snap });
      }
      // Evaluate the most recently adopted policy first so a shared telemetry regression rolls back
      // only the newest change and requires fresh post-rollback evidence before touching older ones.
      activeCandidates.sort((a, b) =>
        (b.snap.adoptedAt ?? b.activeAdopted.decidedAt ?? "").localeCompare(
          a.snap.adoptedAt ?? a.activeAdopted.decidedAt ?? "",
        ),
      );

      // Query checkpoint history (not just currently active checkpoints) so replacing an
      // owner-approved policy (e.g. Behavior A -> Behavior B) preserves A's original adoption
      // cutoff and never re-exposes A's failures to an older memory/dream policy's window.
      const earliestCandidateAdoptedAt = activeCandidates
        .map((c) => c.snap.adoptedAt)
        .filter((ts): ts is string => typeof ts === "string" && ts !== "")
        .sort()[0];
      const newerPolicyHistoryRows =
        earliestCandidateAdoptedAt === undefined
          ? []
          : yield* sql<{
              readonly policy_kind: string;
              readonly created_at: string;
            }>`
              SELECT p.policy_kind, p.created_at
              FROM nuko_rsi_policy_versions p
              LEFT JOIN nuko_rsi_improvements i
                ON i.id = p.improvement_id AND i.bot_thread_id = p.bot_thread_id
              WHERE p.bot_thread_id = ${botId}
                AND p.created_at > ${earliestCandidateAdoptedAt}
                AND (i.stage IS NULL OR i.stage != 'rolled_back')
              ORDER BY p.created_at ASC
            `.pipe(Effect.orElseSucceed(() => []));

      let telemetryRolledBackThisBot = false;
      for (const { policyKind, activeCheckpoint, activeAdopted, snap } of activeCandidates) {
        const watermarkKey = `${botId}:${policyKind}`;
        let rolledBackThisPolicy = false;

        // 2a. Live post-adoption telemetry regression check (tool errors, compactions, USD/turn, corrections).
        if (
          !telemetryRolledBackThisBot &&
          snap.telemetryBaseline !== undefined &&
          typeof snap.adoptedAt === "string" &&
          snap.adoptedAt !== ""
        ) {
          // Never blame turns that ran under a newer rolled-back checkpoint onto a restored policy,
          // and cap an older policy's telemetry window at the earliest newer non-rolled-back
          // policy checkpoint in history (including replaced owner-approved or behavior policies).
          const effectiveSince =
            lastRollbackAt !== null && lastRollbackAt > snap.adoptedAt
              ? lastRollbackAt
              : snap.adoptedAt;
          const newerAdoptedAt = newerPolicyHistoryRows.find(
            (row) => row.policy_kind !== policyKind && row.created_at > snap.adoptedAt!,
          )?.created_at;
          const windowStillValid = newerAdoptedAt === undefined || newerAdoptedAt > effectiveSince;
          const postMetrics = windowStillValid
            ? yield* readTelemetryWindowMetrics(sql, botId, {
                sinceIso: effectiveSince,
                ...(newerAdoptedAt === undefined ? {} : { untilIso: newerAdoptedAt }),
                exclusiveStart: true,
              }).pipe(Effect.orElseSucceed(() => null))
            : null;
          if (postMetrics !== null) {
            const degradation = evaluatePostAdoptionTelemetryDegradation(
              snap.telemetryBaseline,
              postMetrics,
            );
            if (degradation.degraded) {
              const rb = yield* rollbackImprovement(
                botId,
                activeAdopted.id,
                `Automatic telemetry regression rollback: ${degradation.reasons.join("; ")}`,
                false,
              ).pipe(Effect.orElseSucceed(() => null));
              if (rb !== null) {
                lastVerifiedPolicyVersion.delete(watermarkKey);
                rolledBack += 1;
                rolledBackThisPolicy = true;
                telemetryRolledBackThisBot = true;
              }
            }
          }
        }

        // 2b. Re-evaluate against static + domain-scoped live holdout cases whenever policy or live pool changes.
        if (!rolledBackThisPolicy) {
          const suiteName: RsiBenchmarkDomain = policyKind === "memory" ? "memory" : "dreaming";
          const [mem, drm, liveWatermark] = yield* Effect.all([
            getActiveMemoryPolicy(sql, botId),
            getActiveDreamPolicy(sql, botId),
            readLiveEvalPoolWatermark(sql, botId, "holdout", suiteName),
          ]).pipe(
            Effect.orElseSucceed(
              () =>
                [
                  { version: 0, policy: DEFAULT_RSI_MEMORY_POLICY },
                  { version: 0, policy: DEFAULT_RSI_DREAM_POLICY },
                  "0:0:",
                ] as const,
            ),
          );
          const versionWatermark = `${activeAdopted.id}:v${activeCheckpoint.version}:live=${liveWatermark}`;
          if (lastVerifiedPolicyVersion.get(watermarkKey) !== versionWatermark) {
            const liveHoldoutCases = yield* listLiveEvalCases(sql, {
              botThreadId: botId,
              domain: suiteName,
              split: "holdout",
              limit: 25,
            }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<RsiLiveEvalCase>));
            const prevMem =
              policyKind === "memory" && snap.previousPolicy !== undefined
                ? Option.getOrElse(
                    decodeMemoryPolicy(snap.previousPolicy),
                    () => DEFAULT_RSI_MEMORY_POLICY,
                  )
                : DEFAULT_RSI_MEMORY_POLICY;
            const prevDream =
              policyKind === "dream" && snap.previousPolicy !== undefined
                ? Option.getOrElse(
                    decodeDreamPolicy(snap.previousPolicy),
                    () => DEFAULT_RSI_DREAM_POLICY,
                  )
                : DEFAULT_RSI_DREAM_POLICY;
            const holdout = runRsiSuiteEvaluation({
              suite: suiteName,
              split: "holdout",
              baseline: { memoryPolicy: prevMem, dreamPolicy: prevDream },
              candidate: { memoryPolicy: mem.policy, dreamPolicy: drm.policy },
              liveCases: liveHoldoutCases,
              requireGain: false,
            });
            if (!holdout.passed) {
              const rb = yield* rollbackImprovement(
                botId,
                activeAdopted.id,
                `Automatic regression rollback: ${holdout.summary}`,
                false,
              ).pipe(Effect.orElseSucceed(() => null));
              if (rb !== null) {
                lastVerifiedPolicyVersion.delete(watermarkKey);
                rolledBack += 1;
              }
            } else {
              lastVerifiedPolicyVersion.set(watermarkKey, versionWatermark);
            }
          }
        }
      }

      // 3. Advance at most 1 eligible hypothesized improvement per cycle through offline evaluation
      // (auto_safe first, then guarded hypotheses). Adoption remains verifier + owner gated.
      const budget = yield* getRsiBudget(sql, botId).pipe(Effect.orElseSucceed(() => null));
      if (budget !== null && budget.autonomousEnabled) {
        const queued = yield* findNextQueuedEvaluatableImprovement(sql, botId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (queued === null) {
          yield* queueLesson(botId).pipe(
            Effect.catch((error) =>
              Effect.logWarning("RSI could not queue a rule to try.", { error }),
            ),
          );
        } else {
          const started = yield* startExperiment({
            botThreadId: botId,
            improvementId: queued.id,
          }).pipe(Effect.orElseSucceed(() => null));
          if (started !== null) {
            const evaluated = yield* evaluateImprovement({
              botThreadId: botId,
              improvementId: queued.id,
            }).pipe(
              Effect.catchCause(() =>
                sql
                  .withTransaction(
                    Effect.gen(function* () {
                      const current = yield* getImprovement(sql, botId, queued.id);
                      if (
                        current === null ||
                        current.stage !== "experimenting" ||
                        current.updatedAt !== started.updatedAt
                      ) {
                        return false;
                      }
                      const failedItem: RsiImprovement = {
                        ...current,
                        stage: "rejected",
                        decisionReason: "Autonomous evaluation failed unexpectedly.",
                        updatedAt: nowIso,
                        decidedAt: nowIso,
                      };
                      yield* saveImprovement(sql, failedItem);
                      yield* recordLedgerOutcome({
                        item: failedItem,
                        verdict: "inconclusive",
                        evidenceSummary:
                          failedItem.decisionReason ?? "Autonomous evaluation failed.",
                        reopenCondition: "new_live_failure",
                        createdAt: nowIso,
                      });
                      if (current.weaknessId !== null) {
                        yield* updateWeaknessStatus(sql, {
                          botThreadId: botId,
                          weaknessId: current.weaknessId,
                          status: "open",
                          preserveDismissed: true,
                          incrementFailure: true,
                          cooldownUntil: computeCooldownIso(nowMs, 1),
                          nowIso,
                        });
                      }
                      return true;
                    }),
                  )
                  .pipe(
                    Effect.flatMap((committed) => (committed ? notify(botId) : Effect.void)),
                    Effect.ignore,
                    Effect.as(null),
                  ),
              ),
            );
            if (evaluated !== null && evaluated.improvement.holdoutPassed !== true) {
              const committed = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const current = yield* getImprovement(sql, botId, queued.id);
                    if (
                      current === null ||
                      current.stage !== "evaluated" ||
                      current.updatedAt !== evaluated.improvement.updatedAt ||
                      current.holdoutPassed === true
                    ) {
                      return false;
                    }
                    const failedHoldoutItem: RsiImprovement = {
                      ...current,
                      stage: "rejected",
                      decisionReason: `Autonomous holdout check failed: ${evaluated.holdoutRun.summary}`,
                      updatedAt: nowIso,
                      decidedAt: nowIso,
                    };
                    yield* saveImprovement(sql, failedHoldoutItem);
                    yield* recordLedgerOutcome({
                      item: failedHoldoutItem,
                      verdict: "rejected",
                      evidenceSummary:
                        failedHoldoutItem.decisionReason ?? "Autonomous holdout check failed.",
                      reopenCondition: "new_live_failure",
                      createdAt: nowIso,
                    });
                    if (current.weaknessId !== null) {
                      yield* updateWeaknessStatus(sql, {
                        botThreadId: botId,
                        weaknessId: current.weaknessId,
                        status: "open",
                        preserveDismissed: true,
                        incrementFailure: true,
                        cooldownUntil: computeCooldownIso(nowMs, 1),
                        nowIso,
                      });
                    }
                    return true;
                  }),
                )
                .pipe(Effect.orElseSucceed(() => false));
              if (committed) {
                yield* notify(botId);
              }
            } else if (
              evaluated !== null &&
              evaluated.improvement.holdoutPassed === true &&
              verifierFor(evaluated.improvement) !== undefined
            ) {
              const verifierFn = verifierFor(evaluated.improvement)!;
              yield* runImprovementVerification({
                botThreadId: botId,
                improvementId: queued.id,
                run: verifierFn,
                automatic: true,
              }).pipe(Effect.ignore);
            }
          }
        }
      }
    }

    return { expired, rolledBack, verifierTimedOut };
  });

  const applyBehaviorStrategyFeedbackTx = Effect.fn("NukoRsi.applyBehaviorStrategyFeedbackTx")(
    function* (input: {
      readonly botThreadId: ThreadId;
      readonly outcome: "helpful" | "harmful";
      readonly strategyIds?: ReadonlyArray<string> | undefined;
      readonly contextText?: string | undefined;
      readonly matchMode?: "contradiction" | "overlap" | undefined;
      readonly reason?: string | undefined;
      readonly nowIso: string;
    }) {
      const current = yield* getActiveBehaviorPolicy(sql, input.botThreadId);
      const scored = scoreBehaviorStrategiesForOutcome(current.policy, {
        outcome: input.outcome,
        strategyIds: input.strategyIds,
        contextText: input.contextText,
        matchMode: input.matchMode,
        nowIso: input.nowIso,
      });
      if (!scored.changed || current.version === 0) {
        return {
          updatedIds: scored.updatedIds,
          retiredIds: scored.retiredIds,
          policy: current.policy,
          persisted: false,
        };
      }
      const encoded = encodeRsiJson(scored.policy);
      if (scored.retiredIds.length > 0) {
        // Active prompt rules changed via auto-retirement -> persist a new policy version while
        // preserving the originating improvementId so rolling back the latest adoption still works.
        const activeCheckpoint = yield* getActivePolicyCheckpoint(
          sql,
          input.botThreadId,
          "behavior",
        );
        yield* savePolicyCheckpoint(sql, {
          id: yield* makeId("pol"),
          botThreadId: input.botThreadId,
          policyKind: "behavior",
          policyJson: encoded,
          improvementId: activeCheckpoint?.improvementId ?? null,
          reason:
            input.reason ?? `Auto-retired harmful strategies (${scored.retiredIds.join(", ")})`,
          nowIso: input.nowIso,
        });
      } else {
        // Counter/timestamp update only -> update active checkpoint in place so we don't
        // create noisy version churn or prematurely cap other policy telemetry windows.
        yield* updateActivePolicyJson(sql, {
          botThreadId: input.botThreadId,
          policyKind: "behavior",
          expectedVersion: current.version,
          policyJson: encoded,
        });
      }
      return {
        updatedIds: scored.updatedIds,
        retiredIds: scored.retiredIds,
        policy: scored.policy,
        persisted: true,
      };
    },
  );

  const recordBehaviorStrategyFeedback = Effect.fn("NukoRsi.recordBehaviorStrategyFeedback")(
    function* (input: {
      readonly botThreadId: ThreadId;
      readonly outcome: "helpful" | "harmful";
      readonly strategyIds?: ReadonlyArray<string> | undefined;
      readonly contextText?: string | undefined;
      readonly matchMode?: "contradiction" | "overlap" | undefined;
      readonly reason?: string | undefined;
    }) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const outcome = yield* sql
        .withTransaction(applyBehaviorStrategyFeedbackTx({ ...input, nowIso }))
        .pipe(Effect.mapError(sqlErr));
      if (outcome.persisted) {
        yield* notify(input.botThreadId);
      }
      return {
        updatedIds: outcome.updatedIds,
        retiredIds: outcome.retiredIds,
        policy: outcome.policy,
      };
    },
  );

  const getActiveBehaviorRulesText = Effect.fn("NukoRsi.getActiveBehaviorRulesText")(function* (
    botThreadId: ThreadId,
  ) {
    const active = yield* getActiveBehaviorPolicy(sql, botThreadId).pipe(
      Effect.orElseSucceed(() => ({ version: 0, policy: DEFAULT_RSI_BEHAVIOR_POLICY })),
    );
    return renderActiveBehaviorRulesText(active.policy);
  });

  const getHeartbeatSummary = Effect.fn("NukoRsi.getHeartbeatSummary")(function* (
    botThreadId: ThreadId,
  ) {
    const loaded = yield* Effect.all([
      listWeaknesses(sql, botThreadId, 10),
      listImprovements(sql, botThreadId, 10),
      getRsiBudget(sql, botThreadId),
      readRsiExperimentTelemetry24h(sql, botThreadId),
    ]).pipe(Effect.orElseSucceed(() => null));
    if (loaded === null) return null;
    const [weaknesses, improvements, budget, experiments] = loaded;
    const open = weaknesses.filter((w) => w.status === "open");
    const awaiting = improvements.filter((i) => i.requiresOwnerApproval && i.stage === "verified");
    const awaitingReview = improvements.filter(
      (i) => i.stage === "evaluated" && i.holdoutPassed === true,
    );
    const active = improvements.filter((i) => i.stage === "experimenting");
    const queued = improvements.filter((i) => i.stage === "hypothesized");
    if (
      open.length === 0 &&
      awaiting.length === 0 &&
      awaitingReview.length === 0 &&
      active.length === 0 &&
      queued.length === 0
    ) {
      return null;
    }
    const parts = [
      `autonomous=${budget.autonomousEnabled ? "on" : "paused"}`,
      `open weaknesses=${open.length}`,
      `queued proposals=${queued.length}`,
      `active experiments=${active.length}`,
      `ready for independent review=${awaitingReview.length}`,
      `awaiting ${ownerWords().name}=${awaiting.length}`,
      `24h experiment spend=$${experiments.todayUsdCost.toFixed(2)}/$${budget.dailyUsdBudget.toFixed(2)}`,
    ];
    const reviewNote =
      awaitingReview[0] === undefined
        ? ""
        : ` Delegate an independent verifier thread for "${awaitingReview[0].id}" (${awaitingReview[0].title}) to emit RSI_VERIFY_APPROVE:${awaitingReview[0].id} or RSI_VERIFY_REJECT:${awaitingReview[0].id}.`;
    const topLine =
      open[0] === undefined
        ? ""
        : ` Top weakness: "${open[0].title}" (priority ${open[0].priorityScore}).`;
    return `- Self-improvement (RSI): ${parts.join(", ")}.${reviewNote}${topLine}`;
  });

  const telemetryEventHandler = Option.isSome(projectionsOpt)
    ? handleOrchestrationDomainEventForRsi({
        sql,
        projections: projectionsOpt.value,
        onUpdated: notify,
        resolveRateTable: () =>
          Option.isSome(serverConfigOpt)
            ? loadCachedUsageRateTable(serverConfigOpt.value.stateDir)
            : undefined,
        resolvePriceOverrides: Option.isSome(settingsOpt)
          ? () =>
              settingsOpt.value.getSettings.pipe(
                Effect.map((s) => s.usagePriceOverrides),
                Effect.orElseSucceed(() => undefined),
              )
          : undefined,
      })
    : () => Effect.void;

  const bindVerifierRunOnCreate = Effect.fn("NukoRsi.bindVerifierRunOnCreate")(function* (
    event: import("@t3tools/contracts/orchestrationV2").OrchestrationV2DomainEvent,
  ) {
    if (event.type !== "run.created" || Option.isNone(projectionsOpt)) return;
    const projections = projectionsOpt.value;
    const thread = yield* projections
      .findThread(event.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (thread === null || thread.deletedAt !== null || nukoIsBot(thread)) return;
    const botThreadId = yield* resolveOwningBotThreadId(projections, thread).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (botThreadId === null) return;
    const pending = yield* sql<{
      readonly id: string;
      readonly worker_thread_id: string | null;
      readonly approval_revision: number | null;
    }>`
      SELECT id, worker_thread_id, approval_revision FROM nuko_rsi_improvements
      WHERE bot_thread_id = ${botThreadId}
        AND stage = 'evaluated'
        AND verifier_verdict = 'pending'
        AND verifier_run_id IS NULL
      ORDER BY updated_at DESC
      LIMIT 10
    `.pipe(Effect.orElseSucceed(() => []));
    if (pending.length === 0) return;
    const records = yield* projections
      .getThreadRecords(event.threadId, ["messages"], { messageRoles: ["user"] })
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return;
    const triggerMsg = records.messages.find((msg) => msg.id === event.payload.userMessageId);
    if (triggerMsg === undefined) return;
    for (const candidate of pending) {
      if (candidate.worker_thread_id === event.threadId) continue;
      if (isRsiVerifierPrompt(triggerMsg.text, candidate.id)) {
        yield* attachVerifierThread({
          botThreadId,
          improvementId: candidate.id,
          verifierThreadId: event.threadId,
          verifierRunId: event.payload.id,
          verifierModel: records.thread.modelSelection.model,
          expectedApprovalRevision:
            typeof candidate.approval_revision === "number" && candidate.approval_revision >= 1
              ? candidate.approval_revision
              : 1,
        }).pipe(Effect.ignore);
        break;
      }
    }
  });

  const handleDomainEvent: RsiServiceShape["handleDomainEvent"] = (event) =>
    telemetryEventHandler(event).pipe(
      Effect.andThen(bindVerifierRunOnCreate(event).pipe(Effect.ignore)),
    );

  const recordAvoidedWork = Effect.fn("NukoRsi.recordAvoidedWork")(function* (input: {
    readonly botThreadId: ThreadId;
    readonly kind: RsiAvoidedWorkKind;
    readonly measuredTokensSaved?: number;
    readonly estimatedTokensSaved?: number;
    readonly estimatedUsdSaved?: number;
    readonly detail?: string;
  }) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const id = yield* makeId("aw");
    yield* recordAvoidedWorkRow(sql, {
      id,
      botThreadId: input.botThreadId,
      kind: input.kind,
      ...(input.measuredTokensSaved === undefined
        ? {}
        : { measuredTokensSaved: input.measuredTokensSaved }),
      ...(input.estimatedTokensSaved === undefined
        ? {}
        : { estimatedTokensSaved: input.estimatedTokensSaved }),
      ...(input.estimatedUsdSaved === undefined
        ? {}
        : { estimatedUsdSaved: input.estimatedUsdSaved }),
      ...(input.detail === undefined ? {} : { detail: input.detail }),
      createdAt: nowIso,
    }).pipe(Effect.ignore);
    yield* notify(input.botThreadId);
  });

  const recordStallEvent = Effect.fn("NukoRsi.recordStallEvent")(function* (input: {
    readonly botThreadId: ThreadId;
    readonly workerThreadId: ThreadId;
    readonly detail?: string;
  }) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const id = yield* makeId("stall");
    yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
      id,
      botThreadId: input.botThreadId,
      threadId: input.workerThreadId,
      category: "worker",
      triggerKind: "worker",
      inputTokens: 0,
      outputTokens: 0,
      usdCost: 0,
      stallOccurred: true,
      outcome: "stalled",
      createdAt: nowIso,
    }).pipe(Effect.ignore);
    yield* notify(input.botThreadId);
  });

  const recordRecallStats = Effect.fn("NukoRsi.recordRecallStats")(function* (input: {
    readonly botThreadId: ThreadId;
    readonly threadId: ThreadId;
    readonly injectedChars: number;
    readonly staleFiltered: number;
    readonly duplicatesFiltered: number;
    readonly replay?: {
      readonly query: string;
      readonly candidates: ReadonlyArray<LiveMemoryReplayCandidate>;
      readonly selectedCount: number;
      readonly maxAllowedChars?: number | undefined;
    };
  }) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const id = yield* makeId("rec");
    yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
      id,
      botThreadId: input.botThreadId,
      threadId: input.threadId,
      category: "chat",
      inputTokens: 0,
      outputTokens: 0,
      usdCost: 0,
      recallInjectedChars: input.injectedChars,
      recallStaleFiltered: input.staleFiltered,
      recallDuplicatesFiltered: input.duplicatesFiltered,
      createdAt: nowIso,
    }).pipe(Effect.ignore);

    if (input.replay !== undefined) {
      const cleanQuery = sanitizeLiveEvalText(input.replay.query, LIVE_RECALL_QUERY_CHARS);
      const cleanCandidates = input.replay.candidates
        .slice(0, 12)
        .map((cand) => {
          const cleanText = sanitizeLiveEvalText(cand.text, LIVE_RECALL_LINE_CHARS);
          return cleanText === null ? null : { ...cand, text: cleanText };
        })
        .filter((cand): cand is LiveMemoryReplayCandidate => cand !== null);
      const nonStale = cleanCandidates.filter((cand) => cand.stale !== true);
      const stale = cleanCandidates.filter((cand) => cand.stale === true);
      const isRecallMiss = input.replay.selectedCount === 0 && nonStale.length > 0;
      const isNoisyRecall =
        input.staleFiltered + input.duplicatesFiltered >= 3 || input.injectedChars >= 1_400;
      if (cleanQuery !== null && (isRecallMiss || isNoisyRecall) && cleanCandidates.length > 0) {
        // Ground expected inclusions using production's rankAndReconcileMemories under the
        // reference default policy so irrelevant engine results are never marked required.
        const refMatches: ReadonlyArray<MemoryCandidate> = cleanCandidates.map((cand, index) => ({
          text: cand.text,
          engine: cand.engine,
          memory: cand.memory,
          stale: cand.stale === true,
          confidence: cand.confidence,
          ageHours: cand.ageHours,
          baseRank: cand.engineRank ?? index,
          ...(cand.precomputedRelevance === undefined
            ? {}
            : { precomputedRelevance: cand.precomputedRelevance }),
        }));
        const idByRefMatch = new Map<MemoryCandidate, string>(
          refMatches.map((match, index) => [match, cleanCandidates[index]!.id]),
        );
        const referenceSelected = rankAndReconcileMemories({
          query: cleanQuery,
          matches: refMatches,
          policy: DEFAULT_RSI_MEMORY_POLICY,
        });
        const expectedIncludedIds = referenceSelected.selected
          .map((item) => idByRefMatch.get(item))
          .filter((candId): candId is string => candId !== undefined)
          .slice(0, 4);
        const expectedExcludedIds = stale.slice(0, 4).map((cand) => cand.id);
        if (expectedIncludedIds.length > 0 || expectedExcludedIds.length > 0) {
          yield* upsertLiveEvalCase(sql, {
            id: yield* makeId("lec"),
            botThreadId: input.botThreadId,
            domain: "memory",
            source: "recall_miss",
            fingerprint: normalizeLiveEvalFingerprint("recall_miss", cleanQuery),
            summary: `${isRecallMiss ? "Recall miss" : "Noisy recall"}: ${cleanQuery.slice(0, 220)}`,
            payload: {
              kind: "memory_recall",
              query: cleanQuery,
              candidates: cleanCandidates,
              expectedIncludedIds,
              expectedExcludedIds,
              maxAllowedChars: input.replay.maxAllowedChars ?? 1_600,
            },
            nowIso,
          }).pipe(Effect.ignore);
        }
      }
    }
    yield* notify(input.botThreadId);
  });

  const recordLiveEvalCase = Effect.fn("NukoRsi.recordLiveEvalCase")(function* (input: {
    readonly botThreadId: ThreadId;
    readonly domain: RsiBenchmarkDomain;
    readonly source: RsiLiveEvalSource;
    readonly summary: string;
    readonly fingerprint?: string | undefined;
    readonly payload: RsiLiveEvalPayload;
  }) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const id = yield* makeId("lec");
    const recorded = yield* upsertLiveEvalCase(sql, {
      id,
      botThreadId: input.botThreadId,
      domain: input.domain,
      source: input.source,
      fingerprint: input.fingerprint ?? normalizeLiveEvalFingerprint(input.source, input.summary),
      summary: input.summary,
      payload: input.payload,
      nowIso,
    }).pipe(Effect.mapError(sqlErr));
    yield* notify(input.botThreadId);
    return recorded;
  });

  const listLiveEvalCasesForBot = Effect.fn("NukoRsi.listLiveEvalCases")(function* (input: {
    readonly botThreadId: ThreadId;
    readonly domain?: RsiBenchmarkDomain | undefined;
    readonly split?: import("@t3tools/contracts/nuko/rsi").RsiEvalSplit | undefined;
    readonly limit?: number | undefined;
  }) {
    return yield* listLiveEvalCases(sql, input).pipe(Effect.mapError(sqlErr));
  });

  return RsiService.of({
    getBotSnapshot,
    subscribe,
    fleetOverview,
    usageReview,
    updateBudget,
    dismissWeakness,
    observeWeakness,
    recordOwnerCorrection,
    reflect,
    prioritize,
    proposeImprovement,
    startExperiment,
    evaluateImprovement,
    verifyImprovement,
    runImprovementVerification,
    recordVerifierFailure,
    attachVerifierThread,
    getVerifierBinding,
    approvedRules,
    askAboutRules,
    requestRollbackApproval,
    applyApprovalCardAnswer,
    dismissApprovalCard,
    adoptImprovement,
    decideImprovement,
    rollbackImprovement,
    rollbackPolicy,
    runEval,
    reconcile,
    getActiveMemoryPolicy: Effect.fn("RsiService.getActiveMemoryPolicy")(function* (
      botThreadId: ThreadId,
    ) {
      return yield* getActiveMemoryPolicy(sql, botThreadId).pipe(
        Effect.map((r) => r.policy),
        Effect.orElseSucceed(() => DEFAULT_RSI_MEMORY_POLICY),
      );
    }),
    getActiveBehaviorRulesText,
    recordBehaviorStrategyFeedback,
    getHeartbeatSummary,
    checkBotPingPong: Effect.fn("RsiService.checkBotPingPong")(function* (
      senderBotId: ThreadId,
      targetBotId: ThreadId,
    ) {
      return yield* recordAndCheckBotPingPong(sql, { senderBotId, targetBotId }).pipe(
        Effect.map((r) => (r.allowed ? { allowed: true } : { allowed: false, reason: r.reason })),
        Effect.orElseSucceed(() => ({ allowed: true })),
      );
    }),
    recordRecallStats,
    recordLiveEvalCase,
    listLiveEvalCases: listLiveEvalCasesForBot,
    recordAvoidedWork,
    recordStallEvent,
    handleDomainEvent,
    recipes: {
      list: (botThreadId, limit) =>
        listRecipeSummaries(sql, botThreadId, limit).pipe(Effect.mapError(sqlErr)),
      propose: (input) =>
        proposeRecipe(sql, input).pipe(
          Effect.tap(() => notify(input.botThreadId)),
          Effect.mapError(sqlErr),
        ),
      test: (input) =>
        testRecipe(sql, input).pipe(
          Effect.ensuring(notify(input.botThreadId)),
          Effect.mapError(sqlErr),
        ),
      adopt: (input) =>
        adoptRecipe(sql, input).pipe(
          Effect.tap(() => notify(input.botThreadId)),
          Effect.mapError(sqlErr),
        ),
      run: (input) =>
        runRecipe(sql, input).pipe(
          Effect.tap(() => notify(input.botThreadId)),
          Effect.mapError(sqlErr),
        ),
      batch: (input) => runAdHocRecipeBatch(input).pipe(Effect.mapError(sqlErr)),
      rollback: (input) =>
        rollbackRecipe(sql, input).pipe(
          Effect.tap(() => notify(input.botThreadId)),
          Effect.mapError(sqlErr),
        ),
      invalidate: (input) =>
        invalidateRecipe(sql, input).pipe(
          Effect.tap(() => notify(input.botThreadId)),
          Effect.mapError(sqlErr),
        ),
    },
    knowledge: {
      record: (input) =>
        recordKnowledge(sql, input).pipe(
          Effect.tap(() => notify(input.botThreadId)),
          Effect.mapError(sqlErr),
        ),
      get: (input) => getKnowledge(sql, input).pipe(Effect.mapError(sqlErr)),
      search: (input) => searchKnowledge(sql, input).pipe(Effect.mapError(sqlErr)),
      verify: (input) =>
        verifyKnowledge(sql, input).pipe(
          Effect.tap(() => notify(input.botThreadId)),
          Effect.mapError(sqlErr),
        ),
      share: (input) =>
        shareKnowledge(sql, input).pipe(
          Effect.tap(() => notify(input.botThreadId)),
          Effect.mapError(sqlErr),
        ),
      retract: (input) =>
        retractKnowledge(sql, input).pipe(
          Effect.tap(() => notify(input.botThreadId)),
          Effect.mapError(sqlErr),
        ),
      rollback: (input) =>
        rollbackKnowledgeVersion(sql, input).pipe(
          Effect.tap(() => notify(input.botThreadId)),
          Effect.mapError(sqlErr),
        ),
      gaps: (botThreadId, limit, allowedProjectIds) =>
        findKnowledgeGaps(sql, botThreadId, limit, allowedProjectIds).pipe(Effect.mapError(sqlErr)),
    },
  });
});

export const makeLayer = (options?: RsiServiceOptions) => Layer.effect(RsiService, make(options));

export const layer = makeLayer();

export const daemon = Layer.effectDiscard(
  RsiService.pipe(
    Effect.flatMap((rsi) =>
      forkParkedFiber(
        rsi.reconcile().pipe(
          Effect.catchCause(() => Effect.void),
          Effect.repeat(Schedule.spaced("5 minutes")),
        ),
      ),
    ),
  ),
);
