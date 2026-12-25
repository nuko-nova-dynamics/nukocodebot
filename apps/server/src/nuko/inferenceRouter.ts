import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";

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
  /** Live provider catalog used to verify advertised reasoning options & values before setting. */
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  /** Optional explicit advertised option descriptors for the selected model (alternative to `providers`). */
  readonly advertisedOptions?: ReadonlyArray<ProviderOptionDescriptor> | undefined;
  /** True when the immediately preceding run of this routine/task failed. */
  readonly priorFailure?: boolean | undefined;
  /** Consecutive failure streak count for this routine/task. */
  readonly consecutiveFailures?: number | undefined;
  /** Zero-based retry count; >= 1 escalates immediately. */
  readonly retryAttempt?: number | undefined;
  /** True when the previous check reported uncertainty, a `Gap:`, or low confidence. */
  readonly lowConfidence?: boolean | undefined;
  /** True when the task touches sensitive/high-risk areas (auth, prod deploy, merges, security). */
  readonly highRiskOrSensitive?: boolean | undefined;
  /** True when the task scope/risk is unknown (e.g., user-edited custom checklist). */
  readonly unknownRisk?: boolean | undefined;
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

const advertisedDescriptorsForSelection = (
  input: AdaptiveInferenceInput,
): ReadonlyArray<ProviderOptionDescriptor> | null => {
  if (input.advertisedOptions !== undefined) {
    return input.advertisedOptions;
  }
  if (input.providers === undefined) {
    return null;
  }
  const provider = input.providers.find(
    (entry) => entry.instanceId === input.modelSelection.instanceId,
  );
  if (provider === undefined) return null;
  const targetModel = input.modelSelection.model.trim();
  const model = provider.models.find(
    (entry) =>
      entry.slug === targetModel || entry.aliases?.some((alias) => alias === targetModel) === true,
  );
  return model?.capabilities?.optionDescriptors ?? null;
};

const findAdvertisedTierOption = (
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  targetTier: "low" | "medium",
): { readonly optionId: string; readonly value: "low" | "medium" } | null => {
  for (const descriptor of descriptors) {
    if (descriptor.type !== "select") continue;
    const isReasoningOption =
      descriptor.role === "reasoning" || REASONING_OPTION_IDS.has(descriptor.id);
    if (!isReasoningOption) continue;
    if (descriptor.options.some((choice) => choice.id === targetTier)) {
      return { optionId: descriptor.id, value: targetTier };
    }
  }
  return null;
};

const withReasoningOption = (
  selection: ModelSelection,
  optionId: string,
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
  if (input.unknownRisk === true) return "unknown_risk";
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
 * Resolves bounded background effort only when the provider model advertises that exact tier.
 * Interactive turns, complex workers, custom/unknown-risk work, and escalated retries keep default effort.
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

  const descriptors = advertisedDescriptorsForSelection(input);
  if (descriptors === null) {
    return {
      modelSelection: input.modelSelection,
      tier: "default",
      escalated: false,
      reason: "provider_options_unavailable",
    };
  }

  const advertisedMatch = findAdvertisedTierOption(descriptors, baseTier);
  if (advertisedMatch === null) {
    return {
      modelSelection: input.modelSelection,
      tier: "default",
      escalated: false,
      reason: "provider_model_does_not_advertise_tier",
    };
  }

  const hasExplicitEffort =
    input.modelSelection.options?.some(
      (opt) => opt.id === advertisedMatch.optionId || REASONING_OPTION_IDS.has(opt.id),
    ) === true;
  if (input.preserveExplicitEffort === true && hasExplicitEffort) {
    return {
      modelSelection: input.modelSelection,
      tier: "default",
      escalated: false,
      reason: "preserved_explicit_option",
    };
  }

  return {
    modelSelection: withReasoningOption(
      input.modelSelection,
      advertisedMatch.optionId,
      advertisedMatch.value,
    ),
    tier: baseTier,
    escalated: false,
    reason: `adaptive_${baseTier}:${input.taskKind}`,
  };
}
