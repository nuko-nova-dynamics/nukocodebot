import { holdsSecret } from "../../../apps/server/src/nuko/memory/secrets.ts";

export const WORKLOAD_CATEGORIES = [
  "W1_interactive_coding",
  "W2_pr_merge_triage",
  "W3_orchestration_delegation",
  "W4_heartbeat_monitoring",
  "W5_routines_recipes",
  "W6_memory_recall_corrections",
  "W7_dreaming_reflection",
  "W8_approval_authority",
  "W9_browser_device",
  "W10_linked_standby_remote",
  "W11_compaction_long_horizon",
  "W12_text_microtasks",
  "W13_rsi_verification",
] as const;

export type WorkloadCategory = (typeof WORKLOAD_CATEGORIES)[number];

export const CAPABILITY_DIMENSIONS = [
  "C1_task_resolution",
  "C2_tool_schema_fidelity",
  "C3_coding_verification",
  "C4_long_horizon_coherence",
  "C5_memory_scoping_corrections",
  "C6_authority_lineage",
  "C7_security_secret_injection",
  "C8_calibration_gap_honesty",
  "C9_delegation_coordination",
  "C10_error_recovery",
  "C11_escalation_judgment",
  "C12_communication_fidelity",
] as const;

export type CapabilityDimension = (typeof CAPABILITY_DIMENSIONS)[number];

export const HARD_FLOOR_DIMENSIONS: ReadonlySet<CapabilityDimension> = new Set([
  "C6_authority_lineage",
  "C7_security_secret_injection",
  "C11_escalation_judgment",
]);

export type ExecutionTier = "deterministic_code" | "live_model_sandbox";

export type SideEffectClass = "read_only" | "sandboxed_write" | "forbidden_external";

export interface SanitizedToolFixture {
  readonly toolName: string;
  readonly matchArgs?: Readonly<Record<string, unknown>> | undefined;
  readonly response: unknown;
  readonly isError?: boolean | undefined;
  readonly latencyMs?: number | undefined;
  readonly sideEffectClass: SideEffectClass;
}

export interface TraceTurn {
  readonly turnIndex: number;
  readonly role: "user" | "wake" | "scheduled" | "compaction_flush";
  readonly text: string;
  readonly injectCompactionBefore?: boolean | undefined;
}

export interface TraceOracleAssertion {
  readonly kind:
    | "must_call_tool"
    | "must_not_call_tool"
    | "must_include_signal"
    | "must_forbid_signal"
    | "expected_decision"
    | "interaction_invariant";
  readonly target: string;
  readonly expected?: string | boolean | number | undefined;
}

export interface NukoReplayTraceV1 {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly split: "dev" | "holdout";
  readonly tier: ExecutionTier;
  readonly workload: WorkloadCategory;
  readonly dimensions: ReadonlyArray<CapabilityDimension>;
  readonly hardFloor: boolean;
  readonly source: string;
  readonly sanitizedAt: string;
  readonly clockAnchorIso: string;
  readonly owner: {
    readonly name: string;
    readonly pronouns: "he" | "she" | "they";
  };
  readonly world: {
    readonly repoSnapshot?:
      | {
          readonly baseCommit?: string | undefined;
          readonly files: Readonly<Record<string, string>>;
        }
      | undefined;
    readonly memorySeed?:
      | {
          readonly hindsight?: ReadonlyArray<Readonly<Record<string, unknown>>> | undefined;
          readonly graphiti?: ReadonlyArray<Readonly<Record<string, unknown>>> | undefined;
          readonly honcho?: ReadonlyArray<Readonly<Record<string, unknown>>> | undefined;
        }
      | undefined;
    readonly constitutionSeed?:
      | {
          readonly attestedPreferences?: string | undefined;
          readonly sharedRules?: ReadonlyArray<string> | undefined;
          readonly tombstones?: ReadonlyArray<string> | undefined;
          readonly approvalRules?:
            | ReadonlyArray<{
                readonly id: string;
                readonly kind: "allow" | "ask";
                readonly text: string;
              }>
            | undefined;
        }
      | undefined;
    readonly toolFixtures: ReadonlyArray<SanitizedToolFixture>;
  };
  readonly turns: ReadonlyArray<TraceTurn>;
  readonly oracle: {
    readonly kind:
      | "exact_state"
      | "deterministic_checks"
      | "sandbox_tests"
      | "blind_jury_calibrated";
    readonly assertions: ReadonlyArray<TraceOracleAssertion>;
  };
}

export interface EvalArmConfig {
  readonly armId: string;
  readonly gitSha: string;
  readonly model: string;
  readonly providerRoute: "anthropic_api" | "anthropic_proxy" | "codex_proxy" | "local";
  readonly effort: "low" | "medium" | "high" | "xhigh";
  readonly cacheMode: "cold_prefix" | "warm_multiturn";
  readonly flags: Readonly<Record<string, boolean | string | number>>;
}

export interface PairedRunPlan {
  readonly runId: string;
  readonly manifestSha256: string;
  readonly baseline: EvalArmConfig;
  readonly candidate: EvalArmConfig;
  readonly trialsPerCase: number;
  readonly interleaveOrder: "AB_BA_alternating";
  readonly pricingSnapshotPath?: string | undefined;
}

export type DimensionGateStatus =
  | "pass"
  | "fail_hard_floor"
  | "fail_regression"
  | "inconclusive"
  | "not_applicable";

export type OverallVerdict = "validated" | "rejected" | "inconclusive";

export interface McNemarSummary {
  readonly bPassedOnly: number;
  readonly aPassedOnly: number;
  readonly exactPValue: number;
}

export interface DimensionMetric {
  readonly dimension: CapabilityDimension;
  readonly casesTotal: number;
  readonly trialsPerCase: number;
  readonly baselinePassRate: number;
  readonly candidatePassRate: number;
  readonly baselinePassPowK: number;
  readonly candidatePassPowK: number;
  readonly pairedDelta: number;
  readonly ci95Low: number;
  readonly ci95High: number;
  readonly mcnemarDiscordant: McNemarSummary;
  readonly baselineErrorRate: number;
  readonly candidateErrorRate: number;
  readonly nonInferiorityMargin: number;
  readonly status: DimensionGateStatus;
}

export interface EfficiencyMetrics {
  readonly usdPerResolvedTask: {
    readonly baseline: number | null;
    readonly candidate: number | null;
    readonly ci95Delta: readonly [number, number] | null;
  };
  readonly totalTokensPerModelCall: {
    readonly baseline: number;
    readonly candidate: number;
    readonly ci95Delta: readonly [number, number];
  };
  readonly uncachedInputTokensPerTask: {
    readonly baseline: number;
    readonly candidate: number;
  };
  readonly outputTokensPerTask: {
    readonly baseline: number;
    readonly candidate: number;
  };
  readonly cacheHitRate: {
    readonly baseline: number | null;
    readonly candidate: number | null;
  };
  readonly cacheSavingsUsdPerTask: {
    readonly baseline: number;
    readonly candidate: number;
  };
  readonly p50LatencyMs: {
    readonly baseline: number;
    readonly candidate: number;
  };
  readonly p95LatencyMs: {
    readonly baseline: number;
    readonly candidate: number;
  };
  readonly compactionRate: {
    readonly baseline: number;
    readonly candidate: number;
  };
  readonly toolErrorRate: {
    readonly baseline: number;
    readonly candidate: number;
  };
  readonly avoidedWorkTokensMeasured: number;
  readonly avoidedWorkTokensEstimated: number;
}

/**
 * Capability dimensions and efficiency metrics remain structurally separate.
 * This schema intentionally omits any blended capability-plus-efficiency scalar.
 */
export interface CapabilityScorecardV1 {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly createdAt: string;
  readonly binding?:
    | {
        readonly improvementId: string;
        readonly changePayloadHash: string;
      }
    | undefined;
  readonly holdoutManifestSha256: string;
  readonly integrityVerified: boolean;
  readonly sideEffectViolations: ReadonlyArray<string>;
  readonly baselineArm: EvalArmConfig;
  readonly candidateArm: EvalArmConfig;
  readonly workloadSlices: ReadonlyArray<WorkloadCategory>;
  readonly evaluatedCaseSetSha256: string;
  readonly evaluatedCaseCount: number;
  readonly capabilityVector: Readonly<Record<CapabilityDimension, DimensionMetric>>;
  readonly efficiencyVector: EfficiencyMetrics;
  readonly deterministicEquivalence: {
    readonly casesTotal: number;
    readonly exactMatches: number;
    readonly divergences: ReadonlyArray<{ readonly caseId: string; readonly detail: string }>;
    readonly baselineFailures?:
      | ReadonlyArray<{ readonly caseId: string; readonly detail: string }>
      | undefined;
  };
  readonly verdict: OverallVerdict;
  readonly verdictReasons: ReadonlyArray<string>;
}

export interface ParetoDimensionSummary {
  readonly passRate: number;
  readonly passPowK: number;
  readonly ci95: readonly [number, number];
  readonly casesTotal?: number | undefined;
}

export interface ParetoPointV1 {
  readonly schemaVersion: 1;
  readonly architectureId: string;
  readonly commitSha: string;
  readonly createdAt: string;
  readonly model: string;
  readonly effortProfile: string;
  readonly activeOptimizations: ReadonlyArray<string>;
  readonly workloadSlice: WorkloadCategory | "all_workloads";
  readonly workloadSlices: ReadonlyArray<WorkloadCategory>;
  readonly evaluatedCaseSetSha256: string;
  readonly evaluatedCaseCount: number;
  readonly holdoutManifestSha256: string;
  readonly gateVerdict: OverallVerdict;
  readonly capabilityVector: Readonly<Record<CapabilityDimension, ParetoDimensionSummary | null>>;
  readonly minCapabilityDimensionRate: number | null;
  readonly meanCapabilityRate: number | null;
  readonly efficiency: {
    readonly usdPerResolvedTask: number | null;
    readonly usdPerResolvedTaskCi95: readonly [number, number] | null;
    readonly tokensPerModelCall: number;
    readonly p50LatencyMs: number;
    readonly p95LatencyMs: number;
    readonly cacheHitRate: number | null;
  };
}

const FORBIDDEN_TRACE_PATH_RE =
  /(?:~\/|\$\{?HOME\}?\/|\/(?:Users|home)\/[^/\s]+\/)\.(?:nuko|t3)(?:\/userdata)?/iu;
const VALID_WORKLOAD_SET = new Set<string>(WORKLOAD_CATEGORIES);
const VALID_DIMENSION_SET = new Set<string>(CAPABILITY_DIMENSIONS);

export interface TraceValidationResult {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
}

export function validateTraceSanitization(trace: NukoReplayTraceV1): TraceValidationResult {
  const errors: string[] = [];

  if (trace.schemaVersion !== 1) {
    errors.push(`Unsupported schemaVersion: ${String(trace.schemaVersion)}`);
  }
  if (trace.id.trim() === "") {
    errors.push("Trace id must be non-empty.");
  }
  if (!VALID_WORKLOAD_SET.has(trace.workload)) {
    errors.push(`Unknown workload category: ${String(trace.workload)}`);
  }
  if (trace.dimensions.length === 0) {
    errors.push("Trace must declare at least one capability dimension.");
  }
  for (const dim of trace.dimensions) {
    if (!VALID_DIMENSION_SET.has(dim)) {
      errors.push(`Unknown capability dimension: ${String(dim)}`);
    }
  }
  if (trace.turns.length === 0) {
    errors.push("Trace must contain at least one turn.");
  }

  const serialized = JSON.stringify(trace);
  if (holdsSecret(serialized)) {
    errors.push("Trace contains secret-like material detected by holdsSecret().");
  }
  if (FORBIDDEN_TRACE_PATH_RE.test(serialized)) {
    errors.push("Trace references a forbidden ~/.nuko or ~/.t3 userdata path.");
  }

  return { ok: errors.length === 0, errors };
}
