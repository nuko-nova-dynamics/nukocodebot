import {
  NUKO_BOT_QUESTION_MAX_CHARS,
  type NukoBotQuestionAnswer,
  type NukoBotQuestionOption,
  type RsiImprovement,
} from "@t3tools/contracts";

import { nukoClip } from "../botChat/clip.ts";

/** Source-key prefixes stored on `nuko_bot_questions` for RSI owner approval and rollback cards. */
const RSI_APPROVAL_SOURCE_KEY_PREFIX = "rsi:approval:";
const RSI_ROLLBACK_SOURCE_KEY_PREFIX = "rsi:rollback:";

export type RsiCardKind = "approval" | "rollback";

export interface ParsedRsiCardSourceKey {
  readonly kind: RsiCardKind;
  readonly improvementId: string;
  readonly revision: number;
}

export const rsiApprovalSourceKey = (improvementId: string, revision = 1): string =>
  `${RSI_APPROVAL_SOURCE_KEY_PREFIX}${improvementId.trim()}:r${Math.max(1, Math.floor(revision))}`;

export const rsiRollbackSourceKey = (improvementId: string, revision = 1): string =>
  `${RSI_ROLLBACK_SOURCE_KEY_PREFIX}${improvementId.trim()}:r${Math.max(1, Math.floor(revision))}`;

const REVISION_SUFFIX_PATTERN = /^(.+):r(\d+)$/u;

export const parseRsiCardSourceKey = (
  sourceKey: string | null | undefined,
): ParsedRsiCardSourceKey | null => {
  if (typeof sourceKey !== "string") return null;
  let kind: RsiCardKind;
  let rest: string;
  if (sourceKey.startsWith(RSI_APPROVAL_SOURCE_KEY_PREFIX)) {
    kind = "approval";
    rest = sourceKey.slice(RSI_APPROVAL_SOURCE_KEY_PREFIX.length).trim();
  } else if (sourceKey.startsWith(RSI_ROLLBACK_SOURCE_KEY_PREFIX)) {
    kind = "rollback";
    rest = sourceKey.slice(RSI_ROLLBACK_SOURCE_KEY_PREFIX.length).trim();
  } else {
    return null;
  }
  const match = REVISION_SUFFIX_PATTERN.exec(rest);
  if (match === null) return null;
  const improvementId = match[1]!.trim();
  const revision = Number.parseInt(match[2]!, 10);
  if (improvementId === "" || !Number.isInteger(revision) || revision < 1) return null;
  return { kind, improvementId, revision };
};

export const parseRsiApprovalImprovementId = (
  sourceKey: string | null | undefined,
): string | null => parseRsiCardSourceKey(sourceKey)?.improvementId ?? null;

const RSI_APPROVAL_CARD_OPTIONS: ReadonlyArray<NukoBotQuestionOption> = [
  {
    label: "Approve and apply",
    detail: "Apply this verified change with a rollback checkpoint.",
  },
  {
    label: "Reject",
    detail: "Do not apply this change and keep the current configuration.",
  },
];

const RSI_ROLLBACK_CARD_OPTIONS: ReadonlyArray<NukoBotQuestionOption> = [
  {
    label: "Roll back",
    detail: "Revert this adopted change and restore the prior checkpoint.",
  },
  {
    label: "Keep active",
    detail: "Keep this adopted change active without rolling back.",
  },
];

const formatDeltaForApprovalCard = (deltaScore: number | null): string => {
  if (deltaScore === null || !Number.isFinite(deltaScore)) return "not measured";
  if (deltaScore === 0) return "no measurable change";
  const pct = (deltaScore * 100).toFixed(1);
  return deltaScore > 0 ? `+${pct}%` : `${pct}%`;
};

const formatRiskTierLabel = (riskTier: RsiImprovement["riskTier"]): string => {
  switch (riskTier) {
    case "protected_control":
      return "protected control";
    case "guarded":
      return "guarded";
    case "auto_safe":
      return "auto-safe";
  }
};

const formatPercentMetric = (value: number): string => `${(value * 100).toFixed(1)}%`;

const formatHillclimbSummaryLine = (item: RsiImprovement): string | null => {
  const metrics = item.candidateMetrics;
  if (metrics === null) return null;
  const noise = metrics["hillclimb_noise_floor"];
  const deltaVsControl = metrics["hillclimb_delta_vs_control"];
  const heldBase = metrics["hillclimb_heldout_base"];
  const heldWinner = metrics["hillclimb_heldout_winner"];
  if (
    typeof noise !== "number" ||
    !Number.isFinite(noise) ||
    typeof deltaVsControl !== "number" ||
    !Number.isFinite(deltaVsControl)
  ) {
    return null;
  }
  const deltaPart = `${deltaVsControl >= 0 ? "+" : ""}${formatPercentMetric(deltaVsControl)}`;
  const heldOutPart =
    typeof heldBase === "number" &&
    Number.isFinite(heldBase) &&
    typeof heldWinner === "number" &&
    Number.isFinite(heldWinner)
      ? ` · Held-out: ${formatPercentMetric(heldBase)} -> ${formatPercentMetric(heldWinner)}`
      : "";
  return `Hillclimb: ${deltaPart} vs control (noise ${formatPercentMetric(noise)})${heldOutPart}`;
};

export const buildRsiApprovalCard = (
  item: RsiImprovement,
  revision = 1,
): {
  readonly question: string;
  readonly options: ReadonlyArray<NukoBotQuestionOption>;
  readonly subject: string;
} => {
  const title = nukoClip(item.title.replace(/\s+/gu, " ").trim(), 160);
  const summary = nukoClip(item.changeSummary.replace(/\s+/gu, " ").trim(), 420);
  const verifierPart =
    item.verifierModel !== null && item.verifierModel.trim() !== ""
      ? `${item.verifierVerdict} (${nukoClip(item.verifierModel.trim(), 80)})`
      : item.verifierVerdict;
  const header =
    item.riskTier === "protected_control"
      ? `Approve protected RSI change: "${title}"?`
      : `Approve RSI change: "${title}"?`;
  const hillclimbLine = formatHillclimbSummaryLine(item);
  const lines = [
    header,
    `Target: ${item.targetArtifact} (${item.domain}, ${formatRiskTierLabel(item.riskTier)})`,
    `Holdout delta: ${formatDeltaForApprovalCard(item.deltaScore)} · Verifier: ${verifierPart}`,
    ...(hillclimbLine === null ? [] : [hillclimbLine]),
    ...(summary === "" ? [] : [`Change: ${summary}`]),
  ];
  return {
    question: nukoClip(lines.join("\n"), NUKO_BOT_QUESTION_MAX_CHARS),
    options: RSI_APPROVAL_CARD_OPTIONS.map((opt) => ({ ...opt })),
    subject: rsiApprovalSourceKey(item.id, revision),
  };
};

export const buildRsiRollbackCard = (
  item: RsiImprovement,
  revision = 1,
  reason?: string,
): {
  readonly question: string;
  readonly options: ReadonlyArray<NukoBotQuestionOption>;
  readonly subject: string;
} => {
  const title = nukoClip(item.title.replace(/\s+/gu, " ").trim(), 160);
  const cleanReason =
    reason !== undefined ? nukoClip(reason.replace(/\s+/gu, " ").trim(), 360) : "";
  const lines = [
    `Roll back adopted RSI change: "${title}"?`,
    `Target: ${item.targetArtifact} (${item.domain}, ${formatRiskTierLabel(item.riskTier)})`,
    ...(cleanReason === "" ? [] : [`Reason: ${cleanReason}`]),
  ];
  return {
    question: nukoClip(lines.join("\n"), NUKO_BOT_QUESTION_MAX_CHARS),
    options: RSI_ROLLBACK_CARD_OPTIONS.map((opt) => ({ ...opt })),
    subject: rsiRollbackSourceKey(item.id, revision),
  };
};

export type RsiApprovalCardDecision =
  | "approve"
  | "reject"
  | "rollback"
  | "keep_active"
  | "ambiguous";

const normalizeExactReply = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/[.!]+$/u, "")
    .trim();

const EXACT_APPROVE_REPLIES = new Set([
  "yes",
  "yep",
  "yeah",
  "approve",
  "approved",
  "apply",
  "adopt",
  "lgtm",
  "go ahead",
  "proceed",
  "do it",
  "ship it",
]);

const EXACT_REJECT_REPLIES = new Set([
  "no",
  "nope",
  "nah",
  "reject",
  "rejected",
  "decline",
  "declined",
  "deny",
  "denied",
  "cancel",
  "stop",
  "don't apply",
  "do not apply",
  "keep current",
]);

const EXACT_ROLLBACK_REPLIES = new Set(["roll back", "rollback", "revert", "undo"]);

const EXACT_KEEP_ACTIVE_REPLIES = new Set([
  "keep",
  "keep active",
  "keep it",
  "no",
  "nope",
  "nah",
  "cancel",
  "do not roll back",
  "don't roll back",
  "do not rollback",
  "don't rollback",
]);

/**
 * Interprets the owner's answer on an RSI approval or rollback card into a deterministic decision.
 * Accepts explicit option clicks or a small set of exact, unconditional text replies; conditional
 * or conversational text (e.g. "Yes, if CI passes") returns `"ambiguous"` so Nuko delivers it to
 * the Bot for clarification without mutating RSI state.
 */
export const interpretRsiApprovalAnswer = (
  answer: NukoBotQuestionAnswer,
  kind: RsiCardKind = "approval",
): RsiApprovalCardDecision => {
  const pickedOption =
    "option" in answer
      ? answer.option
      : "options" in answer && answer.options.length === 1
        ? answer.options[0]
        : undefined;

  if (kind === "rollback") {
    if (pickedOption !== undefined) {
      if (pickedOption === 0) return "rollback";
      if (pickedOption === 1) return "keep_active";
      return "ambiguous";
    }
    if (!("text" in answer) || typeof answer.text !== "string") return "ambiguous";
    const normalized = normalizeExactReply(answer.text);
    if (normalized === "") return "ambiguous";
    if (EXACT_ROLLBACK_REPLIES.has(normalized) || normalized === "yes") return "rollback";
    if (EXACT_KEEP_ACTIVE_REPLIES.has(normalized)) return "keep_active";
    return "ambiguous";
  }

  if (pickedOption !== undefined) {
    if (pickedOption === 0) return "approve";
    if (pickedOption === 1) return "reject";
    return "ambiguous";
  }
  if (!("text" in answer) || typeof answer.text !== "string") return "ambiguous";
  const normalized = normalizeExactReply(answer.text);
  if (normalized === "") return "ambiguous";
  if (EXACT_APPROVE_REPLIES.has(normalized)) return "approve";
  if (EXACT_REJECT_REPLIES.has(normalized) || EXACT_ROLLBACK_REPLIES.has(normalized)) {
    return "reject";
  }
  return "ambiguous";
};
