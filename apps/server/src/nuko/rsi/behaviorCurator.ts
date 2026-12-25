import type {
  RsiBehaviorPolicy,
  RsiBehaviorStrategy,
  RsiBehaviorStrategyDeltaOp,
} from "@t3tools/contracts/nuko/rsi";

import { tokenizeForMatching } from "./knowledge.ts";
import { ruleContradictsOwnerCorrection } from "./liveReplay.ts";
import { renderOwnerText } from "../owner.ts";

// {{...}} names the owner (owner.ts); only the header is rendered, never strategy text.
const ACTIVE_STRATEGIES_HEADER =
  "[Bot Verified Self-Improvement Strategies (subordinate to {{owner's}} attested rules)]";

/** Minimum harmful observations (with harmfulCount > helpfulCount) before auto-retiring a rule. */
const HARMFUL_RETIRE_MIN_COUNT = 3;

/** Maximum retired strategies kept in policy_json history for auditability without bloat. */
const MAX_RETIRED_STRATEGY_HISTORY = 24;

export const isStrategyRetired = (strategy: RsiBehaviorStrategy): boolean =>
  typeof strategy.retiredAt === "string" && strategy.retiredAt.trim() !== "";

export const getStrategyHelpfulCount = (strategy: RsiBehaviorStrategy): number =>
  typeof strategy.helpfulCount === "number" && Number.isFinite(strategy.helpfulCount)
    ? Math.max(0, Math.floor(strategy.helpfulCount))
    : 0;

export const getStrategyHarmfulCount = (strategy: RsiBehaviorStrategy): number =>
  typeof strategy.harmfulCount === "number" && Number.isFinite(strategy.harmfulCount)
    ? Math.max(0, Math.floor(strategy.harmfulCount))
    : 0;

const getStrategyLastMatchedAt = (strategy: RsiBehaviorStrategy): string | null =>
  typeof strategy.lastMatchedAt === "string" && strategy.lastMatchedAt.trim() !== ""
    ? strategy.lastMatchedAt
    : null;

/**
 * Utility score used to rank active strategies during prompt selection and budget curation.
 * Harmful outcomes carry 2x weight vs helpful outcomes so rules that hurt are demoted and
 * retired first while consistently helpful rules survive.
 */
export const computeStrategyUtilityScore = (strategy: RsiBehaviorStrategy): number => {
  const helpful = getStrategyHelpfulCount(strategy);
  const harmful = getStrategyHarmfulCount(strategy);
  const evidenceBonus = Math.min(Math.max(0, strategy.evidenceCount), 5) * 0.25;
  const verifiedBonus = strategy.verified ? 0.5 : 0;
  return Math.round((helpful - 2 * harmful + evidenceBonus + verifiedBonus) * 1000) / 1000;
};

/**
 * Returns true when an active rule has accumulated enough harmful outcomes with negative
 * balance that it should be automatically retired instead of remaining active.
 */
export const shouldRetireHarmfulStrategy = (strategy: RsiBehaviorStrategy): boolean => {
  if (isStrategyRetired(strategy)) return false;
  const helpful = getStrategyHelpfulCount(strategy);
  const harmful = getStrategyHarmfulCount(strategy);
  return harmful >= HARMFUL_RETIRE_MIN_COUNT && harmful > helpful;
};

type RuleLine = Pick<RsiBehaviorStrategy, "area" | "rule">;

const formatBehaviorStrategyLine = (strategy: RuleLine): string =>
  `- [${strategy.area}] ${strategy.rule}`;

export const computeRenderedStrategyChars = (strategies: ReadonlyArray<RuleLine>): number => {
  if (strategies.length === 0) return 0;
  return strategies.map(formatBehaviorStrategyLine).join("\n").length;
};

/**
 * Deterministic 53-bit signature of the active (non-retired) strategy set and policy limits.
 * Used to verify at adoption time that counter updates or concurrent changes since holdout
 * evaluation did not alter which active rules the proposal produces.
 */
export const computeBehaviorActiveSignature = (policy: RsiBehaviorPolicy): number => {
  const canonical = JSON.stringify({
    maxActiveStrategies: policy.maxActiveStrategies,
    maxTotalStrategyChars: policy.maxTotalStrategyChars,
    active: policy.strategies
      .filter((s) => !isStrategyRetired(s))
      .map((s) => [s.id, s.area, s.rule] as const)
      .sort((a, b) => a[0].localeCompare(b[0])),
  });
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i += 1) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0) * 2_097_152 + ((h2 >>> 0) >>> 11);
};

export const getActiveStrategies = (
  policy: RsiBehaviorPolicy,
): ReadonlyArray<RsiBehaviorStrategy> => policy.strategies.filter((s) => !isStrategyRetired(s));

const compareStrategyId = (left: RsiBehaviorStrategy, right: RsiBehaviorStrategy): number =>
  left.id < right.id ? -1 : left.id > right.id ? 1 : 0;

/**
 * Ranks active strategies from highest utility to lowest (tie-breaking by helpfulCount,
 * lower harmfulCount, more recent lastMatchedAt, higher evidenceCount, and immutable strategy.id).
 */
const rankActiveStrategies = (
  strategies: ReadonlyArray<RsiBehaviorStrategy>,
): ReadonlyArray<RsiBehaviorStrategy> => {
  const active = strategies.filter((s) => !isStrategyRetired(s));

  active.sort((a, b) => {
    const scoreDiff = computeStrategyUtilityScore(b) - computeStrategyUtilityScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    const helpfulDiff = getStrategyHelpfulCount(b) - getStrategyHelpfulCount(a);
    if (helpfulDiff !== 0) return helpfulDiff;
    const harmfulDiff = getStrategyHarmfulCount(a) - getStrategyHarmfulCount(b);
    if (harmfulDiff !== 0) return harmfulDiff;
    const matchedA = getStrategyLastMatchedAt(a) ?? "";
    const matchedB = getStrategyLastMatchedAt(b) ?? "";
    if (matchedA !== matchedB) return matchedB.localeCompare(matchedA);
    const evDiff = b.evidenceCount - a.evidenceCount;
    if (evDiff !== 0) return evDiff;
    return compareStrategyId(a, b);
  });

  return active;
};

/**
 * Selects verified, non-retired strategies by utility within budget without mid-line truncation,
 * then sorts the selected set by immutable `strategy.id` so counter updates never churn the prefix.
 */
export const renderActiveBehaviorRulesText = (policy: RsiBehaviorPolicy): string | null => {
  const rankedVerified = rankActiveStrategies(policy.strategies).filter((s) => s.verified);
  if (rankedVerified.length === 0) return null;

  const selected: RsiBehaviorStrategy[] = [];
  let usedChars = 0;
  for (const strategy of rankedVerified) {
    if (selected.length >= policy.maxActiveStrategies) break;
    const line = formatBehaviorStrategyLine(strategy);
    const nextChars = selected.length === 0 ? line.length : usedChars + 1 + line.length;
    if (nextChars > policy.maxTotalStrategyChars) continue;
    selected.push(strategy);
    usedChars = nextChars;
  }
  if (selected.length === 0) return null;
  selected.sort(compareStrategyId);
  const lines = selected.map(formatBehaviorStrategyLine);
  return `${renderOwnerText(ACTIVE_STRATEGIES_HEADER)}\n${lines.join("\n")}`;
};

export const weakestRulesToDrop = (
  policy: RsiBehaviorPolicy,
  incoming: RuleLine,
  keep: ReadonlySet<string>,
): ReadonlyArray<string> => {
  const staying = rankActiveStrategies(policy.strategies).filter(
    (strategy) => !shouldRetireHarmfulStrategy(strategy),
  );
  const dropped: Array<string> = [];
  while (
    staying.length >= policy.maxActiveStrategies ||
    computeRenderedStrategyChars([...staying, incoming]) > policy.maxTotalStrategyChars
  ) {
    const weakest = staying.findLastIndex(({ id }) => !keep.has(id));
    if (weakest < 0) return [];
    dropped.push(...staying.splice(weakest, 1).map(({ id }) => id));
  }
  return dropped;
};

const droppedFor = (ruleId: string) => `Dropped for ${ruleId}.`;

export const dropOp = (id: string, incomingId: string): RsiBehaviorStrategyDeltaOp => ({
  op: "retire",
  id,
  reason: droppedFor(incomingId),
});

export const takeBackRule = (
  policy: RsiBehaviorPolicy,
  ruleId: string,
  nowIso: string,
): RsiBehaviorPolicy => {
  let strategies = policy.strategies.map((strategy): RsiBehaviorStrategy =>
    strategy.id === ruleId && !isStrategyRetired(strategy)
      ? { ...strategy, retiredAt: nowIso, retiredReason: "Taken back." }
      : strategy,
  );
  for (const { id, retiredReason } of policy.strategies) {
    if (retiredReason !== droppedFor(ruleId)) continue;
    const withIt = strategies.map((strategy) =>
      strategy.id === id ? { ...strategy, retiredAt: null, retiredReason: null } : strategy,
    );
    const active = withIt.filter((strategy) => !isStrategyRetired(strategy));
    const fits =
      active.length <= policy.maxActiveStrategies &&
      computeRenderedStrategyChars(active) <= policy.maxTotalStrategyChars;
    if (fits) strategies = withIt;
  }
  return { ...policy, strategies };
};

const trimRetiredHistory = (
  retired: ReadonlyArray<RsiBehaviorStrategy>,
): ReadonlyArray<RsiBehaviorStrategy> => {
  if (retired.length <= MAX_RETIRED_STRATEGY_HISTORY) return retired;
  return [...retired]
    .sort((a, b) => (b.retiredAt ?? "").localeCompare(a.retiredAt ?? ""))
    .slice(0, MAX_RETIRED_STRATEGY_HISTORY);
};

export interface CurateBehaviorPolicyResult {
  readonly ok: true;
  readonly policy: RsiBehaviorPolicy;
  readonly retiredIds: ReadonlyArray<string>;
  readonly autoRetiredHarmfulIds: ReadonlyArray<string>;
  readonly autoRetiredBudgetIds: ReadonlyArray<string>;
}

export interface CurateBehaviorPolicyFailure {
  readonly ok: false;
  readonly reason: string;
}

/**
 * Retires active strategies that cross the harmful threshold or exceed `maxActiveStrategies` /
 * `maxTotalStrategyChars`, evicting lowest-utility / dead rules first instead of hard-truncating.
 */
const pruneBehaviorPolicyCapacity = (
  policy: RsiBehaviorPolicy,
  nowIso: string,
): CurateBehaviorPolicyResult => {
  const active: RsiBehaviorStrategy[] = [];
  const retired: RsiBehaviorStrategy[] = [];
  const autoRetiredHarmfulIds: string[] = [];
  const autoRetiredBudgetIds: string[] = [];

  for (const strategy of policy.strategies) {
    if (isStrategyRetired(strategy)) {
      retired.push(strategy);
      continue;
    }
    if (shouldRetireHarmfulStrategy(strategy)) {
      const helpful = getStrategyHelpfulCount(strategy);
      const harmful = getStrategyHarmfulCount(strategy);
      retired.push({
        ...strategy,
        retiredAt: nowIso,
        retiredReason: `Auto-retired after repeated harmful outcomes (helpful=${helpful}, harmful=${harmful}).`,
      });
      autoRetiredHarmfulIds.push(strategy.id);
      continue;
    }
    active.push(strategy);
  }

  // Enforce maxActiveStrategies and maxTotalStrategyChars strictly by utility ranking (lowest
  // utility evicted first) rather than hard-slicing rule text mid-sentence.
  while (
    active.length > policy.maxActiveStrategies ||
    computeRenderedStrategyChars(active) > policy.maxTotalStrategyChars
  ) {
    const ranked = rankActiveStrategies(active);
    const victim = ranked[ranked.length - 1];
    if (victim === undefined) break;
    const victimIdx = active.findIndex((s) => s.id === victim.id);
    if (victimIdx < 0) break;
    active.splice(victimIdx, 1);
    retired.push({
      ...victim,
      retiredAt: nowIso,
      retiredReason: `Retired during curation to fit budget (${policy.maxActiveStrategies} rules / ${policy.maxTotalStrategyChars} chars).`,
    });
    autoRetiredBudgetIds.push(victim.id);
  }

  return {
    ok: true,
    policy: {
      ...policy,
      strategies: [...active, ...trimRetiredHistory(retired)],
    },
    retiredIds: [...autoRetiredHarmfulIds, ...autoRetiredBudgetIds],
    autoRetiredHarmfulIds,
    autoRetiredBudgetIds,
  };
};

/**
 * ACE-style Curator: applies incremental `add`, `edit`, and `retire` delta operations onto the
 * current behavior policy without rewriting or hard-truncating unrelated surviving strategies.
 */
export const curateBehaviorPolicy = (
  currentPolicy: RsiBehaviorPolicy,
  ops: ReadonlyArray<RsiBehaviorStrategyDeltaOp>,
  nowIso: string,
  budgetOverrides?: Partial<
    Pick<RsiBehaviorPolicy, "maxActiveStrategies" | "maxTotalStrategyChars">
  >,
): CurateBehaviorPolicyResult | CurateBehaviorPolicyFailure => {
  if (ops.length === 0 && budgetOverrides === undefined) {
    return { ok: false, reason: "Delta curation requires at least one add, edit, or retire op." };
  }

  const maxActiveStrategies =
    budgetOverrides?.maxActiveStrategies ?? currentPolicy.maxActiveStrategies;
  const maxTotalStrategyChars =
    budgetOverrides?.maxTotalStrategyChars ?? currentPolicy.maxTotalStrategyChars;

  const strategies: RsiBehaviorStrategy[] = [...currentPolicy.strategies];
  const touchedActiveIds = new Set<string>();
  const explicitRetiredIds: string[] = [];

  for (const op of ops) {
    if (op.op === "add") {
      const trimmedRule = op.rule.trim();
      if (trimmedRule === "") {
        return { ok: false, reason: `Cannot add strategy "${op.id}" with an empty rule.` };
      }
      const existingIdx = strategies.findIndex((s) => s.id === op.id);
      if (existingIdx >= 0 && !isStrategyRetired(strategies[existingIdx]!)) {
        return {
          ok: false,
          reason: `Strategy "${op.id}" is already active; use an "edit" delta op instead of "add".`,
        };
      }
      const candidate: RsiBehaviorStrategy = {
        id: op.id,
        area: op.area,
        rule: trimmedRule,
        evidenceCount: op.evidenceCount ?? 1,
        verified: op.verified ?? true,
        helpfulCount: 0,
        harmfulCount: 0,
        lastMatchedAt: null,
        retiredAt: null,
        retiredReason: null,
      };
      if (formatBehaviorStrategyLine(candidate).length > maxTotalStrategyChars) {
        return {
          ok: false,
          reason: `Strategy "${op.id}" (${formatBehaviorStrategyLine(candidate).length} chars) exceeds maxTotalStrategyChars (${maxTotalStrategyChars}).`,
        };
      }
      if (existingIdx >= 0) {
        strategies.splice(existingIdx, 1);
      }
      strategies.push(candidate);
      touchedActiveIds.add(op.id);
      continue;
    }

    if (op.op === "edit") {
      const existingIdx = strategies.findIndex((s) => s.id === op.id);
      if (existingIdx < 0) {
        return { ok: false, reason: `Cannot edit unknown strategy "${op.id}".` };
      }
      const existing = strategies[existingIdx]!;
      if (isStrategyRetired(existing)) {
        return {
          ok: false,
          reason: `Cannot edit retired strategy "${op.id}"; use "add" to re-introduce it.`,
        };
      }
      const nextRule = op.rule === undefined ? existing.rule : op.rule.trim();
      if (nextRule === "") {
        return { ok: false, reason: `Cannot edit strategy "${op.id}" to an empty rule.` };
      }
      const nextStrategy: RsiBehaviorStrategy = {
        ...existing,
        area: op.area ?? existing.area,
        rule: nextRule,
        evidenceCount: op.evidenceCount ?? existing.evidenceCount,
        verified: op.verified ?? existing.verified,
      };
      if (formatBehaviorStrategyLine(nextStrategy).length > maxTotalStrategyChars) {
        return {
          ok: false,
          reason: `Edited strategy "${op.id}" (${formatBehaviorStrategyLine(nextStrategy).length} chars) exceeds maxTotalStrategyChars (${maxTotalStrategyChars}).`,
        };
      }
      strategies[existingIdx] = nextStrategy;
      touchedActiveIds.add(op.id);
      continue;
    }

    if (op.op === "retire") {
      const existingIdx = strategies.findIndex((s) => s.id === op.id);
      if (existingIdx < 0) {
        return { ok: false, reason: `Cannot retire unknown strategy "${op.id}".` };
      }
      const existing = strategies[existingIdx]!;
      if (!isStrategyRetired(existing)) {
        strategies[existingIdx] = {
          ...existing,
          retiredAt: nowIso,
          retiredReason: op.reason?.trim() || "Retired via delta curation.",
        };
        explicitRetiredIds.push(op.id);
      }
      touchedActiveIds.delete(op.id);
    }
  }

  const pruned = pruneBehaviorPolicyCapacity(
    {
      maxActiveStrategies,
      maxTotalStrategyChars,
      strategies,
    },
    nowIso,
  );

  // Never silently evict an explicitly added/edited strategy when all existing active rules
  // outrank it — require an explicit retire op instead of displacing higher-utility rules.
  const evictedTouched = pruned.autoRetiredBudgetIds.filter((id) => touchedActiveIds.has(id));
  if (evictedTouched.length > 0) {
    return {
      ok: false,
      reason: `Cannot fit strategy ${evictedTouched.join(", ")} within active budget without displacing higher-utility rules; explicitly retire an existing rule first.`,
    };
  }

  return {
    ok: true,
    policy: pruned.policy,
    retiredIds: [...new Set([...explicitRetiredIds, ...pruned.retiredIds])],
    autoRetiredHarmfulIds: pruned.autoRetiredHarmfulIds,
    autoRetiredBudgetIds: pruned.autoRetiredBudgetIds,
  };
};

const matchesRuleContextOverlap = (rule: string, contextText: string): boolean => {
  const ruleTokens = new Set(tokenizeForMatching(rule).filter((token) => token.length >= 4));
  if (ruleTokens.size < 2) return false;
  const ctxTokens = new Set(tokenizeForMatching(contextText).filter((token) => token.length >= 4));
  if (ctxTokens.size === 0) return false;
  let hits = 0;
  for (const token of ruleTokens) {
    if (ctxTokens.has(token)) hits += 1;
  }
  return hits >= 2 && hits / ruleTokens.size >= 0.4;
};

export interface ScoreBehaviorOutcomeResult {
  readonly changed: boolean;
  readonly policy: RsiBehaviorPolicy;
  readonly updatedIds: ReadonlyArray<string>;
  readonly retiredIds: ReadonlyArray<string>;
}

/**
 * Reflector -> Curator feedback step: records helpful/harmful outcomes on matched active
 * strategies, updates `lastMatchedAt`, and auto-retires any strategy crossing the harmful
 * threshold while preserving surviving helpful strategies.
 */
export const scoreBehaviorStrategiesForOutcome = (
  policy: RsiBehaviorPolicy,
  input: {
    readonly outcome: "helpful" | "harmful";
    readonly strategyIds?: ReadonlyArray<string> | undefined;
    readonly contextText?: string | undefined;
    readonly matchMode?: "contradiction" | "overlap" | undefined;
    readonly nowIso: string;
  },
): ScoreBehaviorOutcomeResult => {
  const explicitSet =
    input.strategyIds !== undefined && input.strategyIds.length > 0
      ? new Set(input.strategyIds)
      : null;
  const trimmedContext = input.contextText?.trim() ?? "";
  const matchMode = input.matchMode ?? "overlap";

  const updatedIds: string[] = [];
  const nextStrategies = policy.strategies.map((strategy): RsiBehaviorStrategy => {
    if (isStrategyRetired(strategy)) return strategy;
    const matched =
      explicitSet !== null
        ? explicitSet.has(strategy.id)
        : trimmedContext !== "" &&
          (matchMode === "contradiction"
            ? ruleContradictsOwnerCorrection(trimmedContext, strategy.rule)
            : matchesRuleContextOverlap(strategy.rule, trimmedContext));

    if (!matched) return strategy;
    updatedIds.push(strategy.id);
    const helpfulCount = getStrategyHelpfulCount(strategy) + (input.outcome === "helpful" ? 1 : 0);
    const harmfulCount = getStrategyHarmfulCount(strategy) + (input.outcome === "harmful" ? 1 : 0);
    return {
      ...strategy,
      helpfulCount,
      harmfulCount,
      lastMatchedAt: input.nowIso,
    };
  });

  if (updatedIds.length === 0) {
    return {
      changed: false,
      policy,
      updatedIds: [],
      retiredIds: [],
    };
  }

  const pruned = pruneBehaviorPolicyCapacity(
    {
      ...policy,
      strategies: nextStrategies,
    },
    input.nowIso,
  );

  return {
    changed: true,
    policy: pruned.policy,
    updatedIds,
    retiredIds: pruned.retiredIds,
  };
};

/**
 * Preserves post-adoption utility scores and harmful auto-retirements on unchanged rules when
 * rolling back an unrelated behavior policy edit, so rolling back one improvement never revives
 * another rule that was retired for repeated harm.
 */
export const preserveUtilityOnBehaviorRollback = (
  previousPolicy: RsiBehaviorPolicy,
  currentPolicy: RsiBehaviorPolicy,
  nowIso: string,
): { readonly policy: RsiBehaviorPolicy; readonly changed: boolean } => {
  const currentById = new Map(currentPolicy.strategies.map((s) => [s.id, s]));
  let changed = false;

  const mergedStrategies = previousPolicy.strategies.map((prev): RsiBehaviorStrategy => {
    const cur = currentById.get(prev.id);
    if (cur === undefined || cur.rule !== prev.rule) return prev;

    const prevHelpful = getStrategyHelpfulCount(prev);
    const prevHarmful = getStrategyHarmfulCount(prev);
    const prevMatched = getStrategyLastMatchedAt(prev);
    const curHelpful = getStrategyHelpfulCount(cur);
    const curHarmful = getStrategyHarmfulCount(cur);
    const curMatched = getStrategyLastMatchedAt(cur);

    const nextHelpful = Math.max(prevHelpful, curHelpful);
    const nextHarmful = Math.max(prevHarmful, curHarmful);
    const nextMatched =
      curMatched !== null && (prevMatched === null || curMatched > prevMatched)
        ? curMatched
        : prevMatched;

    // Preserve harm retirement recorded on the unchanged rule even if an intervening full-policy
    // update omitted historical helpfulCount before the rule accumulated new harmful outcomes,
    // and across subsequent rollbacks once the retirement cause was recorded.
    const curRetiredForHarm =
      isStrategyRetired(cur) &&
      (shouldRetireHarmfulStrategy({
        ...cur,
        retiredAt: null,
      }) ||
        (cur.retiredReason ?? "").toLowerCase().includes("harmful"));

    const nextRetiredAt =
      !isStrategyRetired(prev) && curRetiredForHarm ? (cur.retiredAt ?? nowIso) : prev.retiredAt;
    const nextRetiredReason =
      !isStrategyRetired(prev) && curRetiredForHarm
        ? (cur.retiredReason ?? "Auto-retired after repeated harmful outcomes.")
        : prev.retiredReason;

    if (
      nextHelpful !== prevHelpful ||
      nextHarmful !== prevHarmful ||
      nextMatched !== prevMatched ||
      nextRetiredAt !== prev.retiredAt
    ) {
      changed = true;
      return {
        ...prev,
        helpfulCount: nextHelpful,
        harmfulCount: nextHarmful,
        lastMatchedAt: nextMatched,
        ...(nextRetiredAt === undefined ? {} : { retiredAt: nextRetiredAt }),
        ...(nextRetiredReason === undefined ? {} : { retiredReason: nextRetiredReason }),
      };
    }
    return prev;
  });

  if (!changed) {
    return { policy: previousPolicy, changed: false };
  }

  const pruned = pruneBehaviorPolicyCapacity(
    {
      ...previousPolicy,
      strategies: mergedStrategies,
    },
    nowIso,
  );
  return { policy: pruned.policy, changed: true };
};
