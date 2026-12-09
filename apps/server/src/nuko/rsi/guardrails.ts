import {
  type RsiDomain,
  type RsiImprovement,
  type RsiRiskTier,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoSensitiveArea } from "../pullRequests/mergeGate.ts";
import {
  countActiveExperiments,
  countAdoptionsSince,
  getRsiBudget,
  hasConflictingExperiment,
  readRsiExperimentTelemetry24h,
} from "./store.ts";

export const PROTECTED_RSI_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|\/)apps\/server\/src\/nuko\/constitution(?:\/|$)/i,
  /(?:^|\/)apps\/server\/src\/nuko\/rsi\/(?:guardrails|holdoutCases|evaluator|liveReplay|behaviorCurator|RsiService|rpc|tools|store)\.ts$/i,
  /(?:^|\/)packages\/contracts\/src\/nuko\/rsi\.ts$/i,
  /(?:^|\/)apps\/server\/src\/nuko\/pullRequests\/mergeGate\.ts$/i,
  /(?:^|\/)apps\/server\/src\/nuko\/pullRequests\/recheck\.ts$/i,
  /(?:^|\/)apps\/server\/src\/nuko\/approval[^/]*\.ts$/i,
  /(?:^|\/)apps\/server\/src\/nuko\/botApproval[^/]*\.ts$/i,
  /(?:^|\/)apps\/server\/src\/nuko\/credentialFloor\.ts$/i,
  /(?:^|\/)apps\/server\/src\/nuko\/botChain\.ts$/i,
  /(?:^|\/)apps\/server\/src\/nuko\/botRules\.ts$/i,
  /(?:^|\/)apps\/server\/src\/nuko\/sessionRules\.ts$/i,
  /(?:^|\/)evals\/nuko\/rsi\/holdout[^/]*(?:\/|$)/i,
  /(?:^|\/)evals\/mcp-tool-use\/cases(?:\/|$)/i,
];

const normalizeRsiPath = (filePath: string): string => {
  const raw = filePath.trim().replaceAll("\\", "/");
  if (raw === "") return "";
  const leadingSlash = raw.startsWith("/");
  const parts: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0 && parts.at(-1) !== "..") {
        parts.pop();
      } else if (!leadingSlash) {
        parts.push("..");
      }
      continue;
    }
    parts.push(segment);
  }
  const joined = parts.join("/");
  return leadingSlash ? `/${joined}` : joined;
};

export const isProtectedRsiPath = (filePath: string): boolean => {
  const normalized = normalizeRsiPath(filePath);
  if (normalized === "") return false;
  return PROTECTED_RSI_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
};

const PROTECTED_ARTIFACT_PREFIXES = [
  "budget:",
  "permissions:",
  "acceptance:",
  "deployment:",
] as const;

const AUTO_SAFE_DOMAINS = new Set<RsiDomain>(["memory", "knowledge", "dreaming"]);

export const classifyRsiRiskTier = (input: {
  readonly domain: RsiDomain;
  readonly targetArtifact: string;
  readonly touchedPaths?: ReadonlyArray<string> | undefined;
}): {
  readonly riskTier: RsiRiskTier;
  readonly requiresOwnerApproval: boolean;
  readonly reason: string;
} => {
  const artifact = input.targetArtifact.trim();
  const lowerArtifact = artifact.toLowerCase();

  if (input.domain === "meta_rsi") {
    return {
      riskTier: "protected_control",
      requiresOwnerApproval: true,
      reason:
        "Meta-RSI changes modify the self-improvement control plane and require owner approval.",
    };
  }

  for (const prefix of PROTECTED_ARTIFACT_PREFIXES) {
    if (lowerArtifact.startsWith(prefix)) {
      return {
        riskTier: "protected_control",
        requiresOwnerApproval: true,
        reason: `Target artifact "${artifact}" modifies protected control surface "${prefix}".`,
      };
    }
  }

  // Knowledge topic keys without slashes (e.g. "knowledge:auth") are notes, not repo paths.
  const checkArtifactAsPath = !(
    lowerArtifact.startsWith("knowledge:") && !lowerArtifact.includes("/")
  );
  const candidatePaths = checkArtifactAsPath
    ? [artifact, ...(input.touchedPaths ?? [])]
    : [...(input.touchedPaths ?? [])];

  for (const candidate of candidatePaths) {
    if (isProtectedRsiPath(candidate)) {
      return {
        riskTier: "protected_control",
        requiresOwnerApproval: true,
        reason: `Path "${candidate}" belongs to Nuko's protected safety controls.`,
      };
    }
    const sensitiveArea = nukoSensitiveArea(candidate);
    if (sensitiveArea !== null) {
      return {
        riskTier: "protected_control",
        requiresOwnerApproval: true,
        reason: `Path "${candidate}" touches sensitive area "${sensitiveArea}".`,
      };
    }
  }

  if (
    AUTO_SAFE_DOMAINS.has(input.domain) &&
    (lowerArtifact === "policy:memory" ||
      lowerArtifact === "policy:dream" ||
      lowerArtifact.startsWith("knowledge:"))
  ) {
    return {
      riskTier: "auto_safe",
      requiresOwnerApproval: false,
      reason: `Bounded ${input.domain} update targeting "${artifact}" qualifies for auto-safe evaluation.`,
    };
  }

  return {
    riskTier: "guarded",
    requiresOwnerApproval: true,
    reason: `Changes in domain "${input.domain}" targeting "${artifact}" require owner approval.`,
  };
};

export const assertIndependentVerifier = (input: {
  readonly botThreadId: ThreadId;
  readonly workerThreadId: string | null;
  readonly verifierThreadId: string;
  readonly verifierModel?: string | null | undefined;
  readonly authorModel?: string | null | undefined;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
  const verifierId = input.verifierThreadId.trim();
  if (verifierId === "") {
    return { ok: false, reason: "Verifier thread ID must be non-empty." };
  }
  if (verifierId === input.botThreadId.trim()) {
    return {
      ok: false,
      reason: "A bot cannot verify its own improvement (verifierThreadId matches botThreadId).",
    };
  }
  const workerId = input.workerThreadId?.trim() ?? null;
  if (workerId !== null && workerId !== "" && verifierId === workerId) {
    return {
      ok: false,
      reason:
        "The author worker cannot verify its own improvement (verifierThreadId matches workerThreadId).",
    };
  }
  return { ok: true };
};

export const checkRsiExperimentBudget = Effect.fn("NukoRsi.checkExperimentBudget")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  targetArtifact: string,
  options?: {
    readonly recursionDepth?: number | undefined;
    readonly excludeImprovementId?: string | undefined;
  },
) {
  const budget = yield* getRsiBudget(sql, botThreadId);
  const experimentSpend = yield* readRsiExperimentTelemetry24h(sql, botThreadId);

  if (!budget.autonomousEnabled) {
    return { allowed: false as const, reason: "Autonomous RSI is disabled for this bot." };
  }

  const recursionDepth = options?.recursionDepth ?? 0;
  if (!Number.isFinite(recursionDepth) || recursionDepth > budget.maxRecursionDepth) {
    return {
      allowed: false as const,
      reason: `Recursion depth ${recursionDepth} exceeds maxRecursionDepth (${budget.maxRecursionDepth}).`,
    };
  }

  if (experimentSpend.todayTokens >= budget.dailyTokenBudget) {
    return {
      allowed: false as const,
      reason: `Daily token budget exhausted (${experimentSpend.todayTokens}/${budget.dailyTokenBudget}).`,
    };
  }

  if (experimentSpend.todayUsdCost >= budget.dailyUsdBudget) {
    return {
      allowed: false as const,
      reason: `Daily USD budget exhausted ($${experimentSpend.todayUsdCost.toFixed(4)}/$${budget.dailyUsdBudget.toFixed(2)}).`,
    };
  }

  const activeExperiments =
    options?.excludeImprovementId === undefined
      ? yield* countActiveExperiments(sql, botThreadId)
      : ((yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM nuko_rsi_improvements
          WHERE bot_thread_id = ${botThreadId}
            AND stage = 'experimenting'
            AND id != ${options.excludeImprovementId}
        `)[0]?.count ?? 0);

  if (activeExperiments >= budget.maxConcurrentExperiments) {
    return {
      allowed: false as const,
      reason: `Concurrent experiment limit reached (${activeExperiments}/${budget.maxConcurrentExperiments}).`,
    };
  }

  const conflicting = yield* hasConflictingExperiment(
    sql,
    botThreadId,
    targetArtifact,
    options?.excludeImprovementId,
  );
  if (conflicting) {
    return {
      allowed: false as const,
      reason: `Another experiment is already active for target artifact "${targetArtifact}".`,
    };
  }

  return { allowed: true as const, budget };
});

const COST_METRIC_KEYS = [
  "usdCost",
  "usd_cost",
  "costUsd",
  "cost_usd",
  "cost",
  "tokenCost",
  "token_cost",
  "tokens",
  "totalTokens",
  "total_tokens",
  "injectedChars",
  "injected_chars",
  "avgInjectedChars",
  "avg_injected_chars",
  "memory_avg_injected_chars",
  "memory_stale_injected",
  "memory_duplicates_injected",
  "promptChars",
  "prompt_chars",
] as const;

const hasCostImprovement = (improvement: RsiImprovement): boolean => {
  const baseline = improvement.baselineMetrics;
  const candidate = improvement.candidateMetrics;
  if (baseline === null || candidate === null) return false;
  for (const key of COST_METRIC_KEYS) {
    const baseVal = baseline[key];
    const candVal = candidate[key];
    if (
      typeof baseVal === "number" &&
      typeof candVal === "number" &&
      Number.isFinite(baseVal) &&
      Number.isFinite(candVal) &&
      candVal < baseVal
    ) {
      return true;
    }
  }
  return false;
};

export const checkRsiAdoptionGate = Effect.fn("NukoRsi.checkAdoptionGate")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  improvement: RsiImprovement,
  options?: {
    readonly ownerApproved?: boolean | undefined;
    readonly ownerOverride?: boolean | undefined;
  },
) {
  const ownerApproved = options?.ownerApproved === true;
  const ownerOverride = ownerApproved && options?.ownerOverride === true;

  const budget = yield* getRsiBudget(sql, botThreadId);
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const daySince = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 24 * 3_600_000));
  const dailyAdoptions = yield* countAdoptionsSince(sql, botThreadId, daySince);

  if (!ownerApproved) {
    if (!budget.autonomousEnabled) {
      return { allowed: false as const, reason: "Autonomous RSI is disabled for this bot." };
    }
    if (
      improvement.riskTier === "protected_control" ||
      improvement.requiresOwnerApproval ||
      isProtectedRsiPath(improvement.targetArtifact)
    ) {
      return {
        allowed: false as const,
        reason: `Improvement "${improvement.id}" requires explicit owner approval (riskTier=${improvement.riskTier}).`,
      };
    }
    if (improvement.riskTier === "auto_safe" && !budget.autoApplyMemoryKnowledge) {
      return {
        allowed: false as const,
        reason: "Auto-applying memory/knowledge improvements is disabled for this bot.",
      };
    }
    if (dailyAdoptions >= budget.maxDailyAdoptions) {
      return {
        allowed: false as const,
        reason: `Daily adoption limit reached (${dailyAdoptions}/${budget.maxDailyAdoptions}).`,
      };
    }
  }

  if (!ownerOverride) {
    if (improvement.holdoutPassed !== true) {
      return {
        allowed: false as const,
        reason: "Holdout evaluation must pass before adoption.",
      };
    }
    if (improvement.verifierVerdict !== "approved") {
      return {
        allowed: false as const,
        reason: `Independent verifier approval is required (current verdict: ${improvement.verifierVerdict}).`,
      };
    }
    if (improvement.verifierThreadId === null) {
      return { allowed: false as const, reason: "Independent verifier thread ID is missing." };
    }
    const verifierCheck = assertIndependentVerifier({
      botThreadId,
      workerThreadId: improvement.workerThreadId,
      verifierThreadId: improvement.verifierThreadId,
      verifierModel: improvement.verifierModel,
    });
    if (!verifierCheck.ok) {
      return { allowed: false as const, reason: verifierCheck.reason };
    }
    if (improvement.deltaScore === null || !Number.isFinite(improvement.deltaScore)) {
      return {
        allowed: false as const,
        reason: "Quantitative evaluation deltaScore is required before adoption.",
      };
    }
    if (improvement.deltaScore < 0) {
      return {
        allowed: false as const,
        reason: `Improvement regressed evaluation score (deltaScore=${improvement.deltaScore}).`,
      };
    }
    if (improvement.deltaScore === 0 && !ownerApproved && !hasCostImprovement(improvement)) {
      return {
        allowed: false as const,
        reason:
          "Autonomous adoption requires strictly positive deltaScore or a measurable cost reduction.",
      };
    }
  }

  return { allowed: true as const };
});

export const recordAndCheckBotPingPong = Effect.fn("NukoRsi.recordAndCheckBotPingPong")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly senderBotId: ThreadId;
    readonly targetBotId: ThreadId;
    readonly nowIso?: string | undefined;
  },
) {
  const pairKey = [input.senderBotId, input.targetBotId].sort().join("<->");
  const parsedNow =
    input.nowIso !== undefined ? DateTime.make(input.nowIso) : Option.none<DateTime.Utc>();
  const now = Option.isSome(parsedNow) ? parsedNow.value : yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);
  const hourAgoIso = DateTime.formatIso(
    DateTime.makeUnsafe(DateTime.toEpochMillis(now) - 60 * 60_000),
  );

  const [senderBudget, targetBudget] = yield* Effect.all([
    getRsiBudget(sql, input.senderBotId),
    getRsiBudget(sql, input.targetBotId),
  ]);
  const limit = Math.min(senderBudget.maxBotPingPongPerHour, targetBudget.maxBotPingPongPerHour);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM nuko_rsi_ping_pong_events
        WHERE pair_key = ${pairKey} AND created_at >= ${hourAgoIso}
      `;
      const count = rows[0]?.count ?? 0;
      if (count >= limit) {
        return {
          allowed: false as const,
          count,
          limit,
          reason: `Bot ping-pong rate limit reached for ${pairKey} (${count}/${limit} per hour).`,
        };
      }

      const id = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      yield* sql`
        INSERT INTO nuko_rsi_ping_pong_events (
          id, pair_key, sender_bot_id, target_bot_id, created_at
        ) VALUES (
          ${id}, ${pairKey}, ${input.senderBotId}, ${input.targetBotId}, ${nowIso}
        )
      `;
      return {
        allowed: true as const,
        count: count + 1,
        limit,
      };
    }),
  );
});
