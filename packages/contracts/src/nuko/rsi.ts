import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";

const RsiId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(96));
const ShortText = Schema.String.check(Schema.isMaxLength(320));
const MediumText = Schema.String.check(Schema.isMaxLength(4_000));

export const RsiStage = Schema.Literals([
  "observed",
  "reflected",
  "prioritized",
  "hypothesized",
  "experimenting",
  "evaluated",
  "verified",
  "adopted",
  "rejected",
  "rolled_back",
]);
export type RsiStage = typeof RsiStage.Type;

export const RsiDomain = Schema.Literals([
  "software",
  "memory",
  "dreaming",
  "knowledge",
  "behavior",
  "meta_rsi",
]);
export type RsiDomain = typeof RsiDomain.Type;

export const RsiRiskTier = Schema.Literals(["auto_safe", "guarded", "protected_control"]);
export type RsiRiskTier = typeof RsiRiskTier.Type;

export const RsiWeaknessSource = Schema.Literals([
  "telemetry",
  "dream",
  "correction",
  "eval",
  "pr_rejection",
  "bot_reflection",
]);
export type RsiWeaknessSource = typeof RsiWeaknessSource.Type;

export const RsiWeaknessStatus = Schema.Literals(["open", "targeted", "resolved", "dismissed"]);
export type RsiWeaknessStatus = typeof RsiWeaknessStatus.Type;

export const RsiKnowledgeScope = Schema.Literals(["private", "project", "shared"]);
export type RsiKnowledgeScope = typeof RsiKnowledgeScope.Type;

export const RsiKnowledgeSourceType = Schema.Literals([
  "owner",
  "research",
  "experience",
  "dream",
  "peer_bot",
]);
export type RsiKnowledgeSourceType = typeof RsiKnowledgeSourceType.Type;

export const RsiKnowledgeStatus = Schema.Literals(["active", "stale", "contradicted", "retracted"]);
export type RsiKnowledgeStatus = typeof RsiKnowledgeStatus.Type;

export const RsiPolicyKind = Schema.Literals(["memory", "dream", "behavior"]);
export type RsiPolicyKind = typeof RsiPolicyKind.Type;

export const RsiEvalSuite = Schema.Literals([
  "memory",
  "dreaming",
  "knowledge",
  "behavior",
  "software",
  "autonomy",
  "efficiency",
  "all",
]);
export type RsiEvalSuite = typeof RsiEvalSuite.Type;

export const RsiEvalSplit = Schema.Literals(["train", "holdout"]);
export type RsiEvalSplit = typeof RsiEvalSplit.Type;

export const RsiTelemetryCategory = Schema.Literals([
  "chat",
  "dream",
  "experiment",
  "eval",
  "routine",
  "worker",
]);
export type RsiTelemetryCategory = typeof RsiTelemetryCategory.Type;

export const RsiTelemetryTriggerKind = Schema.Literals([
  "user",
  "wake",
  "heartbeat",
  "routine",
  "dream",
  "compaction",
  "worker",
  "rsi_experiment",
  "rsi_verifier",
  "other",
]);
export type RsiTelemetryTriggerKind = typeof RsiTelemetryTriggerKind.Type;

export const RsiAvoidedWorkKind = Schema.Literals([
  "heartbeat_skip",
  "voice_skip",
  "dream_skip",
  "wake_coalesced",
  "wake_superseded",
  "routine_dedup",
  "recall_dedup",
  "skills_note_dedup",
  "graphiti_dedup",
  "recipe_unchanged",
]);
export type RsiAvoidedWorkKind = typeof RsiAvoidedWorkKind.Type;

export const RsiRecipeStatus = Schema.Literals([
  "draft",
  "tested",
  "adopted",
  "rolled_back",
  "invalidated",
]);
export type RsiRecipeStatus = typeof RsiRecipeStatus.Type;

export const RsiMetricBag = Schema.Record(Schema.String, Schema.Number);
export type RsiMetricBag = typeof RsiMetricBag.Type;

export const RsiWeakness = Schema.Struct({
  id: RsiId,
  botThreadId: ThreadId,
  domain: RsiDomain,
  source: RsiWeaknessSource,
  title: ShortText,
  evidence: MediumText,
  fingerprint: ShortText,
  frequency: Schema.Int,
  severity: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
  priorityScore: Schema.Number,
  failureCount: Schema.Int,
  status: RsiWeaknessStatus,
  cooldownUntil: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type RsiWeakness = typeof RsiWeakness.Type;

export const RsiVerifierVerdict = Schema.Literals(["pending", "approved", "rejected"]);
export type RsiVerifierVerdict = typeof RsiVerifierVerdict.Type;

export const RsiImprovement = Schema.Struct({
  id: RsiId,
  botThreadId: ThreadId,
  weaknessId: Schema.NullOr(RsiId),
  domain: RsiDomain,
  stage: RsiStage,
  riskTier: RsiRiskTier,
  requiresOwnerApproval: Schema.Boolean,
  title: ShortText,
  hypothesis: MediumText,
  targetArtifact: ShortText,
  changeSummary: MediumText,
  changePayloadJson: Schema.String,
  baselineMetrics: Schema.NullOr(RsiMetricBag),
  candidateMetrics: Schema.NullOr(RsiMetricBag),
  baselineScore: Schema.NullOr(Schema.Number),
  candidateScore: Schema.NullOr(Schema.Number),
  deltaScore: Schema.NullOr(Schema.Number),
  holdoutPassed: Schema.NullOr(Schema.Boolean),
  verifierThreadId: Schema.NullOr(Schema.String),
  verifierModel: Schema.NullOr(Schema.String),
  verifierVerdict: RsiVerifierVerdict,
  verifierNotes: Schema.NullOr(MediumText),
  workerThreadId: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  prUrl: Schema.NullOr(Schema.String),
  commitSha: Schema.NullOr(Schema.String),
  rollbackSnapshotJson: Schema.NullOr(Schema.String),
  decisionReason: Schema.NullOr(MediumText),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  decidedAt: Schema.NullOr(IsoDateTime),
});
export type RsiImprovement = typeof RsiImprovement.Type;

export const RsiEvaluationRun = Schema.Struct({
  id: RsiId,
  botThreadId: ThreadId,
  improvementId: Schema.NullOr(RsiId),
  suite: RsiEvalSuite,
  split: RsiEvalSplit,
  baselineScore: Schema.Number,
  candidateScore: Schema.Number,
  deltaScore: Schema.Number,
  passed: Schema.Boolean,
  casesPassed: Schema.Int,
  casesTotal: Schema.Int,
  metrics: RsiMetricBag,
  summary: MediumText,
  tokenCost: Schema.Int,
  usdCost: Schema.Number,
  createdAt: IsoDateTime,
});
export type RsiEvaluationRun = typeof RsiEvaluationRun.Type;

export const RsiKnowledgeEntry = Schema.Struct({
  id: RsiId,
  botThreadId: ThreadId,
  scope: RsiKnowledgeScope,
  projectId: Schema.NullOr(ProjectId),
  topic: ShortText,
  claim: MediumText,
  evidence: Schema.Array(Schema.String),
  sourceType: RsiKnowledgeSourceType,
  sourceRef: Schema.NullOr(ShortText),
  confidence: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  effectiveConfidence: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  freshnessDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 })),
  verifiedAt: IsoDateTime,
  expiresAt: Schema.NullOr(IsoDateTime),
  version: Schema.Int,
  status: RsiKnowledgeStatus,
  contradictsId: Schema.NullOr(RsiId),
  sharedFromBotId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type RsiKnowledgeEntry = typeof RsiKnowledgeEntry.Type;

export const RsiMemoryPolicy = Schema.Struct({
  promptBudgetChars: Schema.Int.check(Schema.isBetween({ minimum: 400, maximum: 3_200 })),
  aboutOwnerBudgetChars: Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 1_600 })),
  maxLines: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 30 })),
  minRelevanceScore: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  recencyWeight: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  confidenceWeight: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  stalenessWindowHours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 720 })),
  dedupThreshold: Schema.Number.check(Schema.isBetween({ minimum: 0.4, maximum: 0.98 })),
  skipTrivialQueries: Schema.Boolean,
});
export type RsiMemoryPolicy = typeof RsiMemoryPolicy.Type;

export const DEFAULT_RSI_MEMORY_POLICY: RsiMemoryPolicy = {
  promptBudgetChars: 1_600,
  aboutOwnerBudgetChars: 800,
  maxLines: 12,
  minRelevanceScore: 0.15,
  recencyWeight: 0.35,
  confidenceWeight: 0.35,
  stalenessWindowHours: 24,
  dedupThreshold: 0.72,
  skipTrivialQueries: true,
};

export const RsiDreamPolicy = Schema.Struct({
  minOwnerMessages: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
  maxLearned: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
  maxOutdated: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  maxIdeas: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
  maxHypotheses: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
  minConfidence: Schema.Number.check(Schema.isBetween({ minimum: 0.5, maximum: 0.99 })),
  includeWorkerSummaries: Schema.Boolean,
  includeKnowledgeGaps: Schema.Boolean,
  repeatCooldownHours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 720 })),
  maxTokenBudgetPerDream: Schema.Int.check(Schema.isBetween({ minimum: 2_000, maximum: 200_000 })),
});
export type RsiDreamPolicy = typeof RsiDreamPolicy.Type;

export const DEFAULT_RSI_DREAM_POLICY: RsiDreamPolicy = {
  minOwnerMessages: 3,
  maxLearned: 6,
  maxOutdated: 5,
  maxIdeas: 3,
  maxHypotheses: 4,
  minConfidence: 0.7,
  includeWorkerSummaries: true,
  includeKnowledgeGaps: true,
  repeatCooldownHours: 72,
  maxTokenBudgetPerDream: 60_000,
};

export const RsiBehaviorStrategyArea = Schema.Literals([
  "reasoning",
  "planning",
  "tool_selection",
  "context",
  "communication",
  "delegation",
  "recovery",
  "escalation",
  "uncertainty",
]);
export type RsiBehaviorStrategyArea = typeof RsiBehaviorStrategyArea.Type;

export const RsiBehaviorStrategy = Schema.Struct({
  id: RsiId,
  area: RsiBehaviorStrategyArea,
  rule: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(280)),
  evidenceCount: Schema.Int,
  verified: Schema.Boolean,
  helpfulCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  harmfulCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  lastMatchedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  retiredAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  retiredReason: Schema.optional(Schema.NullOr(ShortText)),
});
export type RsiBehaviorStrategy = typeof RsiBehaviorStrategy.Type;

export const RsiBehaviorStrategyAddOp = Schema.Struct({
  op: Schema.Literal("add"),
  id: RsiId,
  area: RsiBehaviorStrategyArea,
  rule: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(280)),
  evidenceCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  verified: Schema.optional(Schema.Boolean),
});
export type RsiBehaviorStrategyAddOp = typeof RsiBehaviorStrategyAddOp.Type;

export const RsiBehaviorStrategyEditOp = Schema.Struct({
  op: Schema.Literal("edit"),
  id: RsiId,
  area: Schema.optional(RsiBehaviorStrategyArea),
  rule: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(280))),
  evidenceCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  verified: Schema.optional(Schema.Boolean),
});
export type RsiBehaviorStrategyEditOp = typeof RsiBehaviorStrategyEditOp.Type;

export const RsiBehaviorStrategyRetireOp = Schema.Struct({
  op: Schema.Literal("retire"),
  id: RsiId,
  reason: Schema.optional(ShortText),
});
export type RsiBehaviorStrategyRetireOp = typeof RsiBehaviorStrategyRetireOp.Type;

export const RsiBehaviorStrategyDeltaOp = Schema.Union([
  RsiBehaviorStrategyAddOp,
  RsiBehaviorStrategyEditOp,
  RsiBehaviorStrategyRetireOp,
]);
export type RsiBehaviorStrategyDeltaOp = typeof RsiBehaviorStrategyDeltaOp.Type;

export const RsiBehaviorPolicy = Schema.Struct({
  maxActiveStrategies: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })),
  maxTotalStrategyChars: Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 3_200 })),
  strategies: Schema.Array(RsiBehaviorStrategy),
});
export type RsiBehaviorPolicy = typeof RsiBehaviorPolicy.Type;

export const DEFAULT_RSI_BEHAVIOR_POLICY: RsiBehaviorPolicy = {
  maxActiveStrategies: 10,
  maxTotalStrategyChars: 1_800,
  strategies: [],
};

export const RsiPolicyCheckpoint = Schema.Struct({
  botThreadId: ThreadId,
  policyKind: RsiPolicyKind,
  version: Schema.Int,
  policyJson: Schema.String,
  improvementId: Schema.NullOr(RsiId),
  reason: ShortText,
  active: Schema.Boolean,
  createdAt: IsoDateTime,
});
export type RsiPolicyCheckpoint = typeof RsiPolicyCheckpoint.Type;

export const RsiDreamReport = Schema.Struct({
  occurrenceId: RsiId,
  botThreadId: ThreadId,
  status: Schema.Literals(["completed", "skipped", "failed"]),
  skipReason: Schema.NullOr(ShortText),
  exchangesReviewed: Schema.Int,
  workerThreadsReviewed: Schema.Int,
  learnedCount: Schema.Int,
  outdatedCount: Schema.Int,
  ideasCount: Schema.Int,
  hypothesesCount: Schema.Int,
  weaknessesCount: Schema.Int,
  rejectedCount: Schema.Int,
  rejectedReasons: Schema.Array(Schema.String),
  appliedCount: Schema.Int,
  usefulnessScore: Schema.NullOr(Schema.Number),
  tokenCost: Schema.Int,
  usdCost: Schema.Number,
  summary: MediumText,
  surpriseTier: Schema.optional(Schema.NullOr(Schema.Literals(["skip", "micro", "full"]))),
  surpriseSignals: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  createdAt: IsoDateTime,
});
export type RsiDreamReport = typeof RsiDreamReport.Type;

export const RsiBudgetConfig = Schema.Struct({
  botThreadId: ThreadId,
  dailyTokenBudget: Schema.Int.check(Schema.isBetween({ minimum: 10_000, maximum: 50_000_000 })),
  dailyUsdBudget: Schema.Number.check(Schema.isBetween({ minimum: 0.05, maximum: 500 })),
  maxConcurrentExperiments: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  maxDailyAdoptions: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
  maxRecursionDepth: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
  maxBotPingPongPerHour: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 60 })),
  autonomousEnabled: Schema.Boolean,
  autoApplyMemoryKnowledge: Schema.Boolean,
  updatedAt: IsoDateTime,
});
export type RsiBudgetConfig = typeof RsiBudgetConfig.Type;

export const DEFAULT_RSI_BUDGET_VALUES = {
  dailyTokenBudget: 1_500_000,
  dailyUsdBudget: 10,
  maxConcurrentExperiments: 2,
  maxDailyAdoptions: 6,
  maxRecursionDepth: 4,
  maxBotPingPongPerHour: 12,
  autonomousEnabled: true,
  autoApplyMemoryKnowledge: true,
} as const;

export const RsiTelemetryCategorySummary = Schema.Struct({
  category: RsiTelemetryCategory,
  turns: Schema.Int,
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
  cachedTokens: Schema.Int,
  usdCost: Schema.Number,
  toolErrors: Schema.Int,
});
export type RsiTelemetryCategorySummary = typeof RsiTelemetryCategorySummary.Type;

export const RsiTelemetryTriggerSummary = Schema.Struct({
  triggerKind: RsiTelemetryTriggerKind,
  turns: Schema.Int,
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
  cachedTokens: Schema.Int,
  cacheCreationTokens: Schema.Int,
  cacheHitRate: Schema.optional(Schema.Number),
  usdCost: Schema.Number,
  cacheSavingsUsd: Schema.Number,
});
export type RsiTelemetryTriggerSummary = typeof RsiTelemetryTriggerSummary.Type;

export const RsiTelemetryModelSummary = Schema.Struct({
  model: ShortText,
  turns: Schema.Int,
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
  cachedTokens: Schema.Int,
  cacheHitRate: Schema.optional(Schema.Number),
  usdCost: Schema.Number,
  cacheSavingsUsd: Schema.Number,
});
export type RsiTelemetryModelSummary = typeof RsiTelemetryModelSummary.Type;

export const RsiTelemetryDailyPoint = Schema.Struct({
  day: ShortText,
  turns: Schema.Int,
  totalTokens: Schema.Int,
  cachedTokens: Schema.Int,
  cacheHitRate: Schema.optional(Schema.Number),
  usdCost: Schema.Number,
  cacheSavingsUsd: Schema.Number,
  avoidedCount: Schema.Int,
});
export type RsiTelemetryDailyPoint = typeof RsiTelemetryDailyPoint.Type;

export const RsiAvoidedWorkKindSummary = Schema.Struct({
  kind: RsiAvoidedWorkKind,
  count: Schema.Int,
  measuredTokensSaved: Schema.Int,
  estimatedTokensSaved: Schema.Int,
  estimatedUsdSaved: Schema.Number,
});
export type RsiAvoidedWorkKindSummary = typeof RsiAvoidedWorkKindSummary.Type;

export const RsiAvoidedWorkSummary = Schema.Struct({
  totalEvents: Schema.Int,
  measuredTokensSaved: Schema.Int,
  estimatedTokensSaved: Schema.Int,
  estimatedUsdSaved: Schema.Number,
  byKind: Schema.Array(RsiAvoidedWorkKindSummary),
});
export type RsiAvoidedWorkSummary = typeof RsiAvoidedWorkSummary.Type;

export const RsiRecipeSummary = Schema.Struct({
  id: RsiId,
  botThreadId: ThreadId,
  name: ShortText,
  description: MediumText,
  status: RsiRecipeStatus,
  version: Schema.Int,
  stepCount: Schema.Int,
  runCount: Schema.Int,
  unchangedCount: Schema.Int,
  estimatedTokensSaved: Schema.Int,
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastOutcome: Schema.NullOr(ShortText),
  updatedAt: IsoDateTime,
});
export type RsiRecipeSummary = typeof RsiRecipeSummary.Type;

export const RsiTelemetrySummary = Schema.Struct({
  windowHours: Schema.Int,
  totalTurns: Schema.Int,
  totalTokens: Schema.Int,
  totalUsdCost: Schema.Number,
  todayTokens: Schema.Int,
  todayUsdCost: Schema.Number,
  avgTurnDurationMs: Schema.Number,
  toolErrorRate: Schema.Number,
  compactionCount: Schema.Int,
  stallCount: Schema.Int,
  recallCount: Schema.Int,
  recallAvgInjectedChars: Schema.Number,
  recallStaleFiltered: Schema.Int,
  recallDuplicatesFiltered: Schema.Int,
  byCategory: Schema.Array(RsiTelemetryCategorySummary),
  cachedTokens: Schema.optional(Schema.Int),
  cacheCreationTokens: Schema.optional(Schema.Int),
  reasoningTokens: Schema.optional(Schema.Int),
  cacheHitRate: Schema.optional(Schema.Number),
  cacheSavingsUsd: Schema.optional(Schema.Number),
  byTrigger: Schema.optional(Schema.Array(RsiTelemetryTriggerSummary)),
  byModel: Schema.optional(Schema.Array(RsiTelemetryModelSummary)),
  dailyTrend: Schema.optional(Schema.Array(RsiTelemetryDailyPoint)),
  avoidedWork: Schema.optional(RsiAvoidedWorkSummary),
});
export type RsiTelemetrySummary = typeof RsiTelemetrySummary.Type;

export const RsiHillClimbPoint = Schema.Struct({
  at: IsoDateTime,
  suite: RsiEvalSuite,
  split: RsiEvalSplit,
  score: Schema.Number,
  baselineScore: Schema.Number,
  deltaScore: Schema.Number,
  passed: Schema.Boolean,
  improvementId: Schema.NullOr(RsiId),
});
export type RsiHillClimbPoint = typeof RsiHillClimbPoint.Type;

export const RsiRecipeTotals = Schema.Struct({
  totalCount: Schema.Int,
  adoptedCount: Schema.Int,
  unchangedCount: Schema.Int,
});
export type RsiRecipeTotals = typeof RsiRecipeTotals.Type;

export const RsiBotSnapshot = Schema.Struct({
  botThreadId: ThreadId,
  generatedAt: IsoDateTime,
  budget: RsiBudgetConfig,
  telemetry: RsiTelemetrySummary,
  memoryPolicy: RsiMemoryPolicy,
  dreamPolicy: RsiDreamPolicy,
  behaviorPolicy: RsiBehaviorPolicy,
  policyCheckpoints: Schema.Array(RsiPolicyCheckpoint),
  weaknesses: Schema.Array(RsiWeakness),
  improvements: Schema.Array(RsiImprovement),
  evaluations: Schema.Array(RsiEvaluationRun),
  hillClimb: Schema.Array(RsiHillClimbPoint),
  knowledge: Schema.Array(RsiKnowledgeEntry),
  dreamReports: Schema.Array(RsiDreamReport),
  recipes: Schema.optional(Schema.Array(RsiRecipeSummary)),
  recipeTotals: Schema.optional(RsiRecipeTotals),
});
export type RsiBotSnapshot = typeof RsiBotSnapshot.Type;

export const RsiFleetBotSummary = Schema.Struct({
  botThreadId: ThreadId,
  openWeaknesses: Schema.Int,
  activeExperiments: Schema.Int,
  awaitingApproval: Schema.Int,
  adoptedCount: Schema.Int,
  revertedCount: Schema.Int,
  knowledgeCount: Schema.Int,
  latestEvalScore: Schema.NullOr(Schema.Number),
  todayTokens: Schema.Int,
  todayUsdCost: Schema.Number,
  autonomousEnabled: Schema.Boolean,
  cacheHitRate: Schema.optional(Schema.Number),
  cacheSavingsUsd: Schema.optional(Schema.Number),
  avoidedWorkCount: Schema.optional(Schema.Int),
  activeRecipesCount: Schema.optional(Schema.Int),
});
export type RsiFleetBotSummary = typeof RsiFleetBotSummary.Type;

export const RsiFleetOverview = Schema.Struct({
  generatedAt: IsoDateTime,
  bots: Schema.Array(RsiFleetBotSummary),
});
export type RsiFleetOverview = typeof RsiFleetOverview.Type;

export const RsiUsageReviewBotRow = Schema.Struct({
  botThreadId: ThreadId,
  botName: ShortText,
  turns: Schema.Int,
  totalTokens: Schema.Int,
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
  cachedTokens: Schema.Int,
  cacheHitRate: Schema.NullOr(Schema.Number),
  usdCost: Schema.Number,
  shareOfSpend: Schema.Number,
  routineUsdCost: Schema.Number,
  chatUsdCost: Schema.Number,
  workerUsdCost: Schema.Number,
  compactionCount: Schema.Int,
});
export type RsiUsageReviewBotRow = typeof RsiUsageReviewBotRow.Type;

export const RsiUsageReviewRoutineRow = Schema.Struct({
  taskId: ShortText,
  title: ShortText,
  botThreadId: ThreadId,
  botName: ShortText,
  runs: Schema.Int,
  totalTokens: Schema.Int,
  usdCost: Schema.Number,
  enabled: Schema.Boolean,
  pauseWhenAway: Schema.Boolean,
  pausedWhileAway: Schema.Boolean,
});
export type RsiUsageReviewRoutineRow = typeof RsiUsageReviewRoutineRow.Type;

export const RsiUsageReviewTriggerRow = Schema.Struct({
  triggerKind: RsiTelemetryTriggerKind,
  turns: Schema.Int,
  totalTokens: Schema.Int,
  usdCost: Schema.Number,
  shareOfSpend: Schema.Number,
});
export type RsiUsageReviewTriggerRow = typeof RsiUsageReviewTriggerRow.Type;

export const RsiUsageReviewModelRow = Schema.Struct({
  model: ShortText,
  turns: Schema.Int,
  totalTokens: Schema.Int,
  usdCost: Schema.Number,
  shareOfSpend: Schema.Number,
  cacheHitRate: Schema.NullOr(Schema.Number),
});
export type RsiUsageReviewModelRow = typeof RsiUsageReviewModelRow.Type;

export const RsiUsageReviewSuggestion = Schema.Struct({
  id: RsiId,
  severity: Schema.Literals(["info", "warning"]),
  title: ShortText,
  detail: MediumText,
});
export type RsiUsageReviewSuggestion = typeof RsiUsageReviewSuggestion.Type;

/** Fleet-wide spend audit computed directly from `nuko_rsi_telemetry`. */
export const RsiFleetUsageReview = Schema.Struct({
  generatedAt: IsoDateTime,
  windowHours: Schema.Int,
  totalTurns: Schema.Int,
  totalTokens: Schema.Int,
  totalUsdCost: Schema.Number,
  todayTokens: Schema.Int,
  todayUsdCost: Schema.Number,
  cacheHitRate: Schema.NullOr(Schema.Number),
  cacheSavingsUsd: Schema.Number,
  byBot: Schema.Array(RsiUsageReviewBotRow),
  byTrigger: Schema.Array(RsiUsageReviewTriggerRow),
  byModel: Schema.Array(RsiUsageReviewModelRow),
  topRoutines: Schema.Array(RsiUsageReviewRoutineRow),
  suggestions: Schema.Array(RsiUsageReviewSuggestion),
});
export type RsiFleetUsageReview = typeof RsiFleetUsageReview.Type;

export const NukoRsiUsageReviewInput = Schema.Struct({
  windowHours: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 720 }))),
});
export type NukoRsiUsageReviewInput = typeof NukoRsiUsageReviewInput.Type;

export class NukoRsiError extends Schema.TaggedError<NukoRsiError>()("NukoRsiError", {
  message: Schema.String,
}) {}

export const NukoRsiSubscribeInput = Schema.Struct({
  threadId: ThreadId,
});
export type NukoRsiSubscribeInput = typeof NukoRsiSubscribeInput.Type;

export const NukoRsiDecideImprovementInput = Schema.Struct({
  threadId: ThreadId,
  improvementId: RsiId,
  decision: Schema.Literals(["approve", "reject", "rollback"]),
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
});
export type NukoRsiDecideImprovementInput = typeof NukoRsiDecideImprovementInput.Type;

export const NukoRsiUpdateBudgetInput = Schema.Struct({
  threadId: ThreadId,
  dailyTokenBudget: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 10_000, maximum: 50_000_000 })),
  ),
  dailyUsdBudget: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0.05, maximum: 500 })),
  ),
  maxConcurrentExperiments: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  ),
  maxDailyAdoptions: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
  ),
  maxRecursionDepth: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
  ),
  maxBotPingPongPerHour: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 60 })),
  ),
  autonomousEnabled: Schema.optional(Schema.Boolean),
  autoApplyMemoryKnowledge: Schema.optional(Schema.Boolean),
});
export type NukoRsiUpdateBudgetInput = typeof NukoRsiUpdateBudgetInput.Type;

export const NukoRsiDismissWeaknessInput = Schema.Struct({
  threadId: ThreadId,
  weaknessId: RsiId,
  reopen: Schema.optional(Schema.Boolean),
});
export type NukoRsiDismissWeaknessInput = typeof NukoRsiDismissWeaknessInput.Type;

export const NukoRsiRollbackPolicyInput = Schema.Struct({
  threadId: ThreadId,
  policyKind: RsiPolicyKind,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type NukoRsiRollbackPolicyInput = typeof NukoRsiRollbackPolicyInput.Type;

export const NukoRsiRunEvalInput = Schema.Struct({
  threadId: ThreadId,
  suite: RsiEvalSuite,
  improvementId: Schema.optional(RsiId),
});
export type NukoRsiRunEvalInput = typeof NukoRsiRunEvalInput.Type;

/** nuko: One night's memory cleanup log (see `memory-cleanup:<night>:<bot | shared>`). */
export const NukoRsiMemoryCleanupLogInput = Schema.Struct({
  nightKey: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
});
export type NukoRsiMemoryCleanupLogInput = typeof NukoRsiMemoryCleanupLogInput.Type;

export const NukoRsiMemoryCleanupEntry = Schema.Struct({
  id: Schema.String,
  botThreadId: Schema.String,
  botName: Schema.String,
  engine: Schema.Literals(["hindsight", "honcho", "graphiti"]),
  memory: Schema.Literals(["own", "shared"]),
  text: Schema.String,
  reason: Schema.String,
  detail: Schema.String,
  keptText: Schema.NullOr(Schema.String),
  status: Schema.Literals(["pending", "removed", "failed", "restored"]),
  error: Schema.NullOr(Schema.String),
  removedAt: Schema.String,
  restoredAt: Schema.NullOr(Schema.String),
});
export type NukoRsiMemoryCleanupEntry = typeof NukoRsiMemoryCleanupEntry.Type;

export const NukoRsiMemoryCleanupLog = Schema.Struct({
  nightKey: Schema.String,
  entries: Schema.Array(NukoRsiMemoryCleanupEntry),
});
export type NukoRsiMemoryCleanupLog = typeof NukoRsiMemoryCleanupLog.Type;

export const NukoRsiUndoMemoryCleanupInput = Schema.Struct({
  entryId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});
export type NukoRsiUndoMemoryCleanupInput = typeof NukoRsiUndoMemoryCleanupInput.Type;

export const NukoRsiUndoMemoryCleanupResult = Schema.Struct({
  result: Schema.Literals([
    "restored",
    "already_restored",
    "not_removed",
    "not_found",
    "busy",
    "unavailable",
  ]),
  entryId: Schema.String,
  message: Schema.optional(Schema.String),
});
export type NukoRsiUndoMemoryCleanupResult = typeof NukoRsiUndoMemoryCleanupResult.Type;

export const NUKO_RSI_WS_METHODS = {
  subscribe: "nuko.rsi.subscribe",
  fleetOverview: "nuko.rsi.fleetOverview",
  usageReview: "nuko.rsi.usageReview",
  decideImprovement: "nuko.rsi.decideImprovement",
  updateBudget: "nuko.rsi.updateBudget",
  dismissWeakness: "nuko.rsi.dismissWeakness",
  rollbackPolicy: "nuko.rsi.rollbackPolicy",
  runEval: "nuko.rsi.runEval",
  memoryCleanupLog: "nuko.rsi.memoryCleanupLog",
  undoMemoryCleanup: "nuko.rsi.undoMemoryCleanup",
} as const;

const rsiRpcError = Schema.Union([NukoRsiError, EnvironmentAuthorizationError]);

export const NUKO_RSI_RPCS = [
  Rpc.make(NUKO_RSI_WS_METHODS.subscribe, {
    payload: NukoRsiSubscribeInput,
    success: RsiBotSnapshot,
    error: rsiRpcError,
    stream: true,
  }),
  Rpc.make(NUKO_RSI_WS_METHODS.fleetOverview, {
    payload: Schema.Struct({}),
    success: RsiFleetOverview,
    error: rsiRpcError,
  }),
  Rpc.make(NUKO_RSI_WS_METHODS.usageReview, {
    payload: NukoRsiUsageReviewInput,
    success: RsiFleetUsageReview,
    error: rsiRpcError,
  }),
  Rpc.make(NUKO_RSI_WS_METHODS.decideImprovement, {
    payload: NukoRsiDecideImprovementInput,
    success: RsiImprovement,
    error: rsiRpcError,
  }),
  Rpc.make(NUKO_RSI_WS_METHODS.updateBudget, {
    payload: NukoRsiUpdateBudgetInput,
    success: RsiBudgetConfig,
    error: rsiRpcError,
  }),
  Rpc.make(NUKO_RSI_WS_METHODS.dismissWeakness, {
    payload: NukoRsiDismissWeaknessInput,
    success: RsiWeakness,
    error: rsiRpcError,
  }),
  Rpc.make(NUKO_RSI_WS_METHODS.rollbackPolicy, {
    payload: NukoRsiRollbackPolicyInput,
    success: RsiPolicyCheckpoint,
    error: rsiRpcError,
  }),
  Rpc.make(NUKO_RSI_WS_METHODS.runEval, {
    payload: NukoRsiRunEvalInput,
    success: RsiEvaluationRun,
    error: rsiRpcError,
  }),
  Rpc.make(NUKO_RSI_WS_METHODS.memoryCleanupLog, {
    payload: NukoRsiMemoryCleanupLogInput,
    success: NukoRsiMemoryCleanupLog,
    error: rsiRpcError,
  }),
  Rpc.make(NUKO_RSI_WS_METHODS.undoMemoryCleanup, {
    payload: NukoRsiUndoMemoryCleanupInput,
    success: NukoRsiUndoMemoryCleanupResult,
    error: rsiRpcError,
  }),
] as const;

export const NUKO_RSI_CLIENT_GUARDED_RPC_SCOPES = {
  [NUKO_RSI_WS_METHODS.decideImprovement]: AuthOrchestrationOperateScope,
  [NUKO_RSI_WS_METHODS.updateBudget]: AuthOrchestrationOperateScope,
  [NUKO_RSI_WS_METHODS.dismissWeakness]: AuthOrchestrationOperateScope,
  [NUKO_RSI_WS_METHODS.rollbackPolicy]: AuthOrchestrationOperateScope,
  [NUKO_RSI_WS_METHODS.runEval]: AuthOrchestrationOperateScope,
  [NUKO_RSI_WS_METHODS.undoMemoryCleanup]: AuthOrchestrationOperateScope,
} as const;

export const NUKO_RSI_RPC_SCOPES = {
  [NUKO_RSI_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
  [NUKO_RSI_WS_METHODS.fleetOverview]: AuthOrchestrationReadScope,
  [NUKO_RSI_WS_METHODS.usageReview]: AuthOrchestrationReadScope,
  [NUKO_RSI_WS_METHODS.memoryCleanupLog]: AuthOrchestrationReadScope,
  ...NUKO_RSI_CLIENT_GUARDED_RPC_SCOPES,
} as const;

export const NUKO_RSI_RPC_AGGREGATES = {
  [NUKO_RSI_WS_METHODS.subscribe]: "nukoRsi",
  [NUKO_RSI_WS_METHODS.fleetOverview]: "nukoRsi",
  [NUKO_RSI_WS_METHODS.usageReview]: "nukoRsi",
  [NUKO_RSI_WS_METHODS.decideImprovement]: "nukoRsi",
  [NUKO_RSI_WS_METHODS.updateBudget]: "nukoRsi",
  [NUKO_RSI_WS_METHODS.dismissWeakness]: "nukoRsi",
  [NUKO_RSI_WS_METHODS.rollbackPolicy]: "nukoRsi",
  [NUKO_RSI_WS_METHODS.runEval]: "nukoRsi",
  [NUKO_RSI_WS_METHODS.memoryCleanupLog]: "nukoRsi",
  [NUKO_RSI_WS_METHODS.undoMemoryCleanup]: "nukoRsi",
} as const;
