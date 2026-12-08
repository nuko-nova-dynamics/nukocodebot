import type { ModelSelection, ProviderOptionSelection } from "@t3tools/contracts";

export type AdaptiveTaskKind =
  | "interactive"
  | "heartbeat"
  | "routine"
  | "dream"
  | "simple_wake"
  | "complex_worker";

export type AdaptiveEffortTier = "low" | "medium" | "default";

export interface AdaptiveInferenceInput {
  readonly taskKind: AdaptiveTaskKind;
  readonly modelSelection: ModelSelection;
  /** Provider driver kind (e.g. "claudeAgent", "codex") when known from ProviderInstanceRegistry. */
  readonly providerKind?: string | null | undefined;
  /** True when the immediately preceding run of this routine/task failed. */
  readonly priorFailure?: boolean | undefined;
  /** Consecutive failure streak count for this routine/task. */
  readonly consecutiveFailures?: number | undefined;
  /** Zero-based retry count; >= 1 escalates immediately. */
  readonly retryAttempt?: number | undefined;
  /** True when the previous check reported uncertainty or low confidence. */
  readonly lowConfidence?: boolean | undefined;
  /** True when the task touches sensitive/high-risk areas (auth, prod deploy, merges, security). */
  readonly highRiskOrSensitive?: boolean | undefined;
  /** When true, do not override an explicit reasoning effort already set on `modelSelection`. */
  readonly preserveExplicitEffort?: boolean | undefined;
}

export interface AdaptiveInferenceDecision {
  readonly modelSelection: ModelSelection;
  readonly tier: AdaptiveEffortTier;
  readonly escalated: boolean;
  readonly reason: string;
}

const REASONING_OPTION_IDS = new Set(["effort", "reasoningEffort", "thought_level"]);

const resolveReasoningOptionId = (
  modelSelection: ModelSelection,
  providerKind?: string | null,
): "effort" | "reasoningEffort" | null => {
  const existing = modelSelection.options?.find((opt) => REASONING_OPTION_IDS.has(opt.id));
  if (existing?.id === "effort" || existing?.id === "reasoningEffort") return existing.id;
  if (providerKind === "claudeAgent") return "effort";
  if (providerKind === "codex") return "reasoningEffort";
  const slug = modelSelection.model.trim().toLowerCase();
  if (slug.includes("claude")) return "effort";
  if (
    slug.startsWith("gpt-") ||
    slug.startsWith("o1") ||
    slug.startsWith("o3") ||
    slug.startsWith("o4")
  ) {
    return "reasoningEffort";
  }
  return null;
};

const withReasoningOption = (
  selection: ModelSelection,
  optionId: "effort" | "reasoningEffort",
  value: "low" | "medium",
): ModelSelection => {
  const existing = selection.options ?? [];
  const filtered = existing.filter((opt) => opt.id !== optionId);
  const nextOptions: ReadonlyArray<ProviderOptionSelection> = [
    ...filtered,
    { id: optionId, value },
  ];
  return { ...selection, options: nextOptions };
};

const escalationReasonFor = (input: AdaptiveInferenceInput): string | null => {
  if (input.highRiskOrSensitive === true) return "high_risk_or_sensitive";
  if (input.priorFailure === true) return "prior_failure";
  if ((input.consecutiveFailures ?? 0) >= 1) return "consecutive_failures";
  if ((input.retryAttempt ?? 0) >= 1) return "retry_attempt";
  if (input.lowConfidence === true) return "low_confidence";
  return null;
};

const TARGET_TIER_BY_TASK: Record<AdaptiveTaskKind, AdaptiveEffortTier> = {
  interactive: "default",
  complex_worker: "default",
  heartbeat: "low",
  simple_wake: "low",
  routine: "medium",
  dream: "medium",
};

/**
 * Resolves bounded adaptive reasoning effort for background Bot work while preserving full
 * configured intelligence on interactive user turns, complex workers, and any escalated run
 * (prior failure, retry, low confidence, or sensitive/high-risk work).
 */
export function resolveAdaptiveInferencePolicy(
  input: AdaptiveInferenceInput,
): AdaptiveInferenceDecision {
  const baseTier = TARGET_TIER_BY_TASK[input.taskKind];
  if (baseTier === "default") {
    return {
      modelSelection: input.modelSelection,
      tier: "default",
      escalated: false,
      reason: `preserve_full_effort:${input.taskKind}`,
    };
  }

  const escalationReason = escalationReasonFor(input);
  if (escalationReason !== null) {
    return {
      modelSelection: input.modelSelection,
      tier: "default",
      escalated: true,
      reason: `escalated:${escalationReason}`,
    };
  }

  const hasExplicitEffort =
    input.modelSelection.options?.some((opt) => REASONING_OPTION_IDS.has(opt.id)) === true;
  if (input.preserveExplicitEffort === true && hasExplicitEffort) {
    return {
      modelSelection: input.modelSelection,
      tier: "default",
      escalated: false,
      reason: "preserved_explicit_option",
    };
  }

  const optionId = resolveReasoningOptionId(input.modelSelection, input.providerKind);
  if (optionId === null) {
    return {
      modelSelection: input.modelSelection,
      tier: "default",
      escalated: false,
      reason: "provider_has_no_standard_effort_option",
    };
  }

  return {
    modelSelection: withReasoningOption(input.modelSelection, optionId, baseTier),
    tier: baseTier,
    escalated: false,
    reason: `adaptive_${baseTier}:${input.taskKind}`,
  };
}
