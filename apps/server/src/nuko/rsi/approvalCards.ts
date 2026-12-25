import {
  NUKO_BOT_QUESTION_MAX_CHARS,
  type NukoBotQuestionAnswer,
  type NukoBotQuestionOption,
} from "@t3tools/contracts/nuko/botChat";
import type { RsiImprovement } from "@t3tools/contracts/nuko/rsi";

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

export const RSI_APPROVAL_CARD_OPTIONS: ReadonlyArray<NukoBotQuestionOption> = [
  {
    label: "Yes, use them",
    detail: "The Bots named above follow them from now on.",
  },
  {
    label: "No",
    detail: "Nothing changes, and you are not asked again unless you correct the same thing again.",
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
