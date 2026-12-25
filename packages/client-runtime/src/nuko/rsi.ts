import {
  NUKO_RSI_WS_METHODS,
  type RsiBehaviorPolicy,
  type RsiBehaviorStrategy,
  RsiBehaviorStrategyDeltaOp,
  type RsiBotSnapshot,
  type RsiFleetUsageReview,
  type RsiImprovement,
  type RsiPolicyCheckpoint,
  RsiPolicyKind,
} from "@t3tools/contracts/nuko/rsi";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";

/**
 * Live RSI observability stream and owner actions for a Bot: pending improvement decisions,
 * protected budget controls, weakness dismissal, policy checkpoint rollback, and on-demand evals.
 */
export function createRsiEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  return {
    live: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:nuko:rsi:live",
      tag: NUKO_RSI_WS_METHODS.subscribe,
    }),
    fleetOverview: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:rsi:fleet-overview",
      tag: NUKO_RSI_WS_METHODS.fleetOverview,
      staleTimeMs: 15_000,
    }),
    usageReview: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:rsi:usage-review",
      tag: NUKO_RSI_WS_METHODS.usageReview,
      staleTimeMs: 15_000,
    }),
    decideImprovement: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:rsi:decide-improvement",
      tag: NUKO_RSI_WS_METHODS.decideImprovement,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.improvementId]),
      },
    }),
    updateBudget: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:rsi:update-budget",
      tag: NUKO_RSI_WS_METHODS.updateBudget,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.threadId]),
      },
    }),
    dismissWeakness: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:rsi:dismiss-weakness",
      tag: NUKO_RSI_WS_METHODS.dismissWeakness,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.weaknessId]),
      },
    }),
    rollbackPolicy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:rsi:rollback-policy",
      tag: NUKO_RSI_WS_METHODS.rollbackPolicy,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.policyKind, input.version]),
      },
    }),
    runEval: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:rsi:run-eval",
      tag: NUKO_RSI_WS_METHODS.runEval,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.suite]),
      },
    }),
  };
}

export interface RsiSnapshotBadges {
  readonly awaitingApproval: number;
  readonly activeExperiments: number;
  readonly openWeaknesses: number;
  readonly adopted: number;
  readonly rejectedOrReverted: number;
  readonly activeKnowledge: number;
  readonly latestScore: number | null;
  readonly scoreDelta: number | null;
  readonly needsAttention: boolean;
}

export function isRsiAwaitingOwnerDecision(item: RsiImprovement): boolean {
  return item.requiresOwnerApproval && item.stage === "verified";
}

export function summarizeRsiSnapshot(
  snapshot: RsiBotSnapshot | null | undefined,
): RsiSnapshotBadges {
  if (snapshot === null || snapshot === undefined) {
    return {
      awaitingApproval: 0,
      activeExperiments: 0,
      openWeaknesses: 0,
      adopted: 0,
      rejectedOrReverted: 0,
      activeKnowledge: 0,
      latestScore: null,
      scoreDelta: null,
      needsAttention: false,
    };
  }
  const awaitingApproval = snapshot.improvements.filter(isRsiAwaitingOwnerDecision).length;
  const activeExperiments = snapshot.improvements.filter(
    (item) => item.stage === "experimenting" || item.stage === "hypothesized",
  ).length;
  const openWeaknesses = snapshot.weaknesses.filter((item) => item.status === "open").length;
  const adopted = snapshot.improvements.filter((item) => item.stage === "adopted").length;
  const rejectedOrReverted = snapshot.improvements.filter(
    (item) => item.stage === "rejected" || item.stage === "rolled_back",
  ).length;
  const activeKnowledge = snapshot.knowledge.filter((item) => item.status === "active").length;
  const latest = snapshot.evaluations[0] ?? null;
  const earliest = snapshot.evaluations.at(-1) ?? null;
  const latestScore = latest === null ? null : latest.candidateScore;
  const scoreDelta =
    latest !== null && earliest !== null && snapshot.evaluations.length >= 2
      ? Math.round((latest.candidateScore - earliest.baselineScore) * 1000) / 1000
      : latest === null
        ? null
        : latest.deltaScore;

  return {
    awaitingApproval,
    activeExperiments,
    openWeaknesses,
    adopted,
    rejectedOrReverted,
    activeKnowledge,
    latestScore,
    scoreDelta,
    needsAttention:
      awaitingApproval > 0 || snapshot.improvements.some((i) => i.stage === "rolled_back"),
  };
}

export interface RsiEfficiencySummary {
  readonly cacheHitRate: number | null;
  readonly cachedTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheSavingsUsd: number;
  readonly avoidedWorkCount: number;
  readonly measuredTokensSaved: number;
  readonly estimatedTokensSaved: number;
  readonly estimatedUsdSaved: number;
  readonly totalRecipesCount: number;
  readonly activeRecipesCount: number;
  readonly recipeUnchangedCount: number;
}

export function summarizeRsiEfficiency(
  snapshot: RsiBotSnapshot | null | undefined,
): RsiEfficiencySummary {
  if (snapshot === null || snapshot === undefined) {
    return {
      cacheHitRate: null,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      cacheSavingsUsd: 0,
      avoidedWorkCount: 0,
      measuredTokensSaved: 0,
      estimatedTokensSaved: 0,
      estimatedUsdSaved: 0,
      totalRecipesCount: 0,
      activeRecipesCount: 0,
      recipeUnchangedCount: 0,
    };
  }
  const tel = snapshot.telemetry;
  const cachedTokens =
    tel.cachedTokens ?? tel.byCategory.reduce((sum, row) => sum + row.cachedTokens, 0);
  const totalInputTokens = tel.byCategory.reduce((sum, row) => sum + row.inputTokens, 0);
  const cacheHitRate =
    tel.cacheHitRate !== undefined
      ? totalInputTokens === 0 && tel.totalTurns === 0
        ? null
        : tel.cacheHitRate
      : cachedTokens > 0 && totalInputTokens > 0
        ? Math.min(1, cachedTokens / totalInputTokens)
        : null;
  const recipes = snapshot.recipes ?? [];
  const recipeTotals = snapshot.recipeTotals;
  return {
    cacheHitRate,
    cachedTokens,
    cacheCreationTokens: tel.cacheCreationTokens ?? 0,
    cacheSavingsUsd: tel.cacheSavingsUsd ?? 0,
    avoidedWorkCount: tel.avoidedWork?.totalEvents ?? 0,
    measuredTokensSaved: tel.avoidedWork?.measuredTokensSaved ?? 0,
    estimatedTokensSaved: tel.avoidedWork?.estimatedTokensSaved ?? 0,
    estimatedUsdSaved: tel.avoidedWork?.estimatedUsdSaved ?? 0,
    totalRecipesCount: recipeTotals?.totalCount ?? recipes.length,
    activeRecipesCount:
      recipeTotals?.adoptedCount ?? recipes.filter((r) => r.status === "adopted").length,
    recipeUnchangedCount:
      recipeTotals?.unchangedCount ?? recipes.reduce((sum, r) => sum + r.unchangedCount, 0),
  };
}

/**
 * Cache hit rate for one trigger or model telemetry row: the server's rate when it sent one,
 * otherwise cached over input tokens, or null when nothing was cached.
 */
export function rsiRowCacheHitRate(row: {
  readonly cacheHitRate?: number | undefined;
  readonly cachedTokens: number;
  readonly inputTokens: number;
}): number | null {
  if (row.cacheHitRate !== undefined) return row.cacheHitRate;
  return row.cachedTokens > 0 && row.inputTokens > 0
    ? Math.min(1, row.cachedTokens / row.inputTokens)
    : null;
}

export function partitionRsiImprovements(improvements: ReadonlyArray<RsiImprovement>): {
  readonly awaitingApproval: readonly RsiImprovement[];
  readonly activeLearning: readonly RsiImprovement[];
  readonly adopted: readonly RsiImprovement[];
  readonly rejected: readonly RsiImprovement[];
  readonly rolledBack: readonly RsiImprovement[];
} {
  const awaitingApproval: RsiImprovement[] = [];
  const activeLearning: RsiImprovement[] = [];
  const adopted: RsiImprovement[] = [];
  const rejected: RsiImprovement[] = [];
  const rolledBack: RsiImprovement[] = [];

  for (const item of improvements) {
    if (isRsiAwaitingOwnerDecision(item)) {
      awaitingApproval.push(item);
      continue;
    }
    if (item.stage === "adopted") {
      adopted.push(item);
    } else if (item.stage === "rejected") {
      rejected.push(item);
    } else if (item.stage === "rolled_back") {
      rolledBack.push(item);
    } else {
      activeLearning.push(item);
    }
  }

  return { awaitingApproval, activeLearning, adopted, rejected, rolledBack };
}

export function canApproveOrRejectImprovement(item: RsiImprovement): boolean {
  return item.stage === "verified";
}

const decodeRollbackPolicyKind = Schema.decodeUnknownOption(RsiPolicyKind);

/**
 * True when the server would roll back this improvement: it is adopted and either a learned rule
 * the Bot still follows, or, when it changed a policy, the one that made its active checkpoint.
 */
export function canRollbackRsiImprovement(
  item: RsiImprovement,
  {
    behaviorPolicy,
    policyCheckpoints,
  }: Pick<RsiBotSnapshot, "behaviorPolicy" | "policyCheckpoints">,
): boolean {
  if (item.stage !== "adopted") return false;
  if (item.rollbackSnapshotJson === null) return true;
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(item.rollbackSnapshotJson);
  } catch {
    return true;
  }
  if (snapshot === null || typeof snapshot !== "object") return true;
  if (!("kind" in snapshot) || snapshot.kind !== "policy" || !("policyKind" in snapshot)) {
    return true;
  }
  const policyKind = decodeRollbackPolicyKind(snapshot.policyKind);
  if (Option.isNone(policyKind)) return true;
  if (policyKind.value === "behavior" && item.targetArtifact.startsWith("hypothesis:")) {
    return summarizeRsiBehaviorRules(behaviorPolicy).active.some(({ id }) => id === item.id);
  }
  const active = policyCheckpoints.find(
    (checkpoint) => checkpoint.policyKind === policyKind.value && checkpoint.active,
  );
  return active?.improvementId === item.id;
}

export interface PolicyCheckpointSummary {
  readonly policyKind: RsiPolicyKind;
  readonly activeCheckpoint: RsiPolicyCheckpoint | null;
  readonly priorCheckpoints: readonly RsiPolicyCheckpoint[];
  readonly allCheckpoints: readonly RsiPolicyCheckpoint[];
}

export function groupPolicyCheckpoints(
  checkpoints: ReadonlyArray<RsiPolicyCheckpoint>,
): Record<RsiPolicyKind, PolicyCheckpointSummary> {
  const build = (policyKind: RsiPolicyKind): PolicyCheckpointSummary => {
    const matching = checkpoints
      .filter((checkpoint) => checkpoint.policyKind === policyKind)
      .sort((left, right) => right.version - left.version);
    const activeCheckpoint =
      matching.find((checkpoint) => checkpoint.active) ?? matching[0] ?? null;
    const priorCheckpoints = matching.filter(
      (checkpoint) => activeCheckpoint === null || checkpoint.version !== activeCheckpoint.version,
    );
    return { policyKind, activeCheckpoint, priorCheckpoints, allCheckpoints: matching };
  };
  return {
    memory: build("memory"),
    dream: build("dream"),
    behavior: build("behavior"),
  };
}

function isRsiBehaviorRuleRetired(strategy: RsiBehaviorStrategy): boolean {
  return typeof strategy.retiredAt === "string" && strategy.retiredAt.trim() !== "";
}

export interface RsiBehaviorRulesSummary {
  readonly active: readonly RsiBehaviorStrategy[];
  readonly retired: readonly RsiBehaviorStrategy[];
  readonly maxActive: number;
}

/** Splits a Bot's saved behavior rules into active and retired, keeping the policy's order. */
export function summarizeRsiBehaviorRules(policy: RsiBehaviorPolicy): RsiBehaviorRulesSummary {
  const active: RsiBehaviorStrategy[] = [];
  const retired: RsiBehaviorStrategy[] = [];
  for (const strategy of policy.strategies) {
    (isRsiBehaviorRuleRetired(strategy) ? retired : active).push(strategy);
  }
  return { active, retired, maxActive: policy.maxActiveStrategies };
}

/** True when an improvement proposes a change to the Bot's saved behavior rules. */
export function isRsiBehaviorRuleChange(item: RsiImprovement): boolean {
  return item.targetArtifact === "policy:behavior" || item.domain === "behavior";
}

/** One step of a proposed behavior rule change, with the saved rule it changes when there is one. */
export type RsiBehaviorRuleStep =
  | {
      readonly op: "add";
      readonly id: string;
      readonly area: RsiBehaviorStrategy["area"];
      readonly rule: string;
    }
  | {
      readonly op: "edit";
      readonly id: string;
      /**
       * The rule's text before the edit, when the edit changes it; null once the change is
       * adopted (the saved rule is then the edited one).
       */
      readonly before: string | null;
      /** The rule's text as the steps before leave it; null when there is no such rule. */
      readonly saved: string | null;
      /** The new text; null when the edit leaves the text as it is. */
      readonly rule: string | null;
      /** The area it moves to; null when it stays. */
      readonly area: RsiBehaviorStrategy["area"] | null;
      /** Whether it becomes verified or unverified; null when that stays. */
      readonly verified: boolean | null;
      /** Its new evidence count; null when that stays. */
      readonly evidenceCount: number | null;
    }
  | {
      readonly op: "retire";
      readonly id: string;
      /** The retired rule's text; null when the policy has no rule with that id. */
      readonly rule: string | null;
      readonly reason: string | null;
    };

const decodeBehaviorDeltaOps = Schema.decodeUnknownOption(Schema.Array(RsiBehaviorStrategyDeltaOp));

/**
 * The add, edit and retire steps a behavior rule change proposes, in order, read from its
 * `deltaOps` payload against the Bot's saved rules. Null when the proposal carries no valid
 * steps (an older one-rule proposal, or another kind of change).
 */
export function rsiBehaviorRuleSteps(
  item: RsiImprovement,
  policy: RsiBehaviorPolicy,
): readonly RsiBehaviorRuleStep[] | null {
  let payload: unknown;
  try {
    payload = JSON.parse(item.changePayloadJson);
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== "object" || !("deltaOps" in payload)) return null;
  const ops = decodeBehaviorDeltaOps(payload.deltaOps);
  if (Option.isNone(ops) || ops.value.length === 0) return null;
  // A pending proposal reads each step against the saved rules as the steps before it leave them;
  // an adopted one is already in the saved rules.
  const adopted = item.stage === "adopted";
  const texts = new Map(policy.strategies.map((strategy) => [strategy.id, strategy.rule]));
  return ops.value.map((op): RsiBehaviorRuleStep => {
    const current = texts.get(op.id) ?? null;
    switch (op.op) {
      case "add":
        if (!adopted) texts.set(op.id, op.rule);
        return { op: "add", id: op.id, area: op.area, rule: op.rule };
      case "edit": {
        // The server saves the text trimmed. Adopted, the saved text is already the new one, so any
        // new text counts as a change.
        const next = op.rule?.trim();
        const changed = next !== undefined && (adopted || next !== current);
        if (changed && !adopted) texts.set(op.id, next);
        return {
          op: "edit",
          id: op.id,
          before: changed && !adopted ? current : null,
          saved: current,
          rule: changed ? (next ?? null) : null,
          area: op.area ?? null,
          verified: op.verified ?? null,
          evidenceCount: op.evidenceCount ?? null,
        };
      }
      case "retire":
        return {
          op: "retire",
          id: op.id,
          rule: current,
          reason: op.reason?.trim() ? op.reason.trim() : null,
        };
    }
  });
}

export function formatRsiPercent(score: number | null | undefined): string {
  if (score === null || score === undefined || !Number.isFinite(score)) return "-";
  return `${Math.round(score * 100)}%`;
}

export function formatRsiDelta(delta: number | null | undefined, zeroLabel?: string): string {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return "-";
  const pct = Math.round(delta * 1000) / 10;
  if (pct === 0) return zeroLabel ?? "no measurable change";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

const USAGE_REVIEW_CHAT_QUESTION =
  "What's using the most, and how could my Bots and routines use less?";

/**
 * Formats a concise chat request for the one-click "Review my usage" handoff into a Bot's chat,
 * grounding the Bot with the fleet's existing `nuko_rsi_telemetry` totals.
 */
export function buildUsageReviewChatMessage(review: RsiFleetUsageReview | null): string {
  if (review === null || (review.totalTurns === 0 && review.totalTokens === 0)) {
    return USAGE_REVIEW_CHAT_QUESTION;
  }
  const lines: string[] = [
    USAGE_REVIEW_CHAT_QUESTION,
    "",
    `Fleet telemetry (last ${review.windowHours}h): $${review.totalUsdCost.toFixed(2)} across ${review.totalTurns} turns (${review.totalTokens.toLocaleString("en-US")} tokens; 24h: $${review.todayUsdCost.toFixed(2)}).`,
  ];
  if (review.byBot.length > 0) {
    lines.push(
      `Top Bots: ${review.byBot
        .slice(0, 5)
        .map(
          (bot) =>
            `${bot.botName} $${bot.usdCost.toFixed(2)} (${Math.round(bot.shareOfSpend * 100)}%)`,
        )
        .join(", ")}.`,
    );
  }
  if (review.topRoutines.length > 0) {
    lines.push(
      `Top routines: ${review.topRoutines
        .slice(0, 5)
        .map(
          (routine) =>
            `"${routine.title}" on ${routine.botName} ($${routine.usdCost.toFixed(2)}, ${routine.runs} runs, pause-when-away: ${routine.pauseWhenAway ? "on" : "off"})`,
        )
        .join("; ")}.`,
    );
  }
  if (review.byTrigger.length > 0) {
    lines.push(
      `By trigger: ${review.byTrigger
        .slice(0, 5)
        .map(
          (row) =>
            `${row.triggerKind} $${row.usdCost.toFixed(2)} (${Math.round(row.shareOfSpend * 100)}%)`,
        )
        .join(", ")}.`,
    );
  }
  return lines.join("\n");
}
