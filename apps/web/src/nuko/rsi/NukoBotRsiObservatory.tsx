import {
  formatRsiDelta,
  formatRsiPercent,
  isRsiAwaitingOwnerDecision,
  summarizeRsiEfficiency,
  summarizeRsiSnapshot,
} from "@t3tools/client-runtime/nuko/rsi";
import type {
  EnvironmentId,
  NukoRsiUpdateBudgetInput,
  RsiAvoidedWorkKind,
  RsiBotSnapshot,
  RsiBudgetConfig,
  RsiDomain,
  RsiDreamReport,
  RsiEvalSplit,
  RsiEvalSuite,
  RsiImprovement,
  RsiKnowledgeEntry,
  RsiKnowledgeScope,
  RsiKnowledgeSourceType,
  RsiKnowledgeStatus,
  RsiPolicyCheckpoint,
  RsiPolicyKind,
  RsiRecipeStatus,
  RsiRiskTier,
  RsiStage,
  RsiTelemetryCategory,
  RsiTelemetryCategorySummary,
  RsiTelemetryDailyPoint,
  RsiTelemetryTriggerKind,
  RsiVerifierVerdict,
  RsiWeakness,
  RsiWeaknessSource,
  RsiWeaknessStatus,
} from "@t3tools/contracts";
import { nukoKeyedLines } from "@t3tools/shared/nuko/chatCards";
import {
  formatCount,
  formatDateTimeShort,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { Tabs } from "@base-ui/react/tabs";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  CheckIcon,
  ExternalLinkIcon,
  FlaskConicalIcon,
  GaugeIcon,
  MoonIcon,
  PlayIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { RsiHillClimbChart } from "./RsiHillClimbChart";
import { rsiEnvironment } from "./state";

export type RsiObservatoryTab = "overview" | "dreaming" | "knowledge" | "improvements" | "costs";
export type RsiKnowledgeFilter = "all" | RsiKnowledgeScope;
export type RsiImprovementFilter =
  | "all"
  | "active"
  | "awaiting"
  | "adopted"
  | "rejected"
  | "rolled_back";

export interface RsiPermissions {
  readonly canDecide: boolean;
  readonly canDismiss: boolean;
  readonly canRollback: boolean;
  readonly canRunEval: boolean;
  readonly canUpdateBudget: boolean;
}

export interface RsiActions {
  readonly decideImprovement: (
    improvementId: string,
    decision: "approve" | "reject" | "rollback",
    reason?: string,
  ) => Promise<boolean>;
  readonly dismissWeakness: (weaknessId: string, reopen?: boolean) => Promise<boolean>;
  readonly rollbackPolicy: (policyKind: RsiPolicyKind, version: number) => Promise<boolean>;
  readonly runEval: (suite: RsiEvalSuite) => Promise<boolean>;
  readonly updateBudget: (patch: Omit<NukoRsiUpdateBudgetInput, "threadId">) => Promise<boolean>;
  readonly busyIds: ReadonlySet<string>;
  readonly runningEval: boolean;
  readonly savingBudget: boolean;
}

const RSI_EVAL_SUITES: ReadonlyArray<RsiEvalSuite> = [
  "all",
  "memory",
  "dreaming",
  "knowledge",
  "behavior",
  "software",
  "autonomy",
  "efficiency",
];

export const RSI_POLICY_KINDS: ReadonlyArray<RsiPolicyKind> = ["memory", "dream", "behavior"];

const RSI_TELEMETRY_CATEGORIES: ReadonlyArray<RsiTelemetryCategory> = [
  "chat",
  "dream",
  "experiment",
  "eval",
  "routine",
  "worker",
];

const ACTIVE_IMPROVEMENT_STAGES: ReadonlySet<RsiStage> = new Set([
  "observed",
  "reflected",
  "prioritized",
  "hypothesized",
  "experimenting",
  "evaluated",
  "verified",
]);

const PENDING_DOT_STAGES: ReadonlySet<RsiStage> = new Set([
  "hypothesized",
  "experimenting",
  "evaluated",
  "verified",
]);

export function isSafeExternalUrl(url: string | null | undefined): url is string {
  if (url === null || url === undefined) return false;
  return /^https?:\/\//i.test(url.trim());
}

export function collectPendingImprovementIds(
  improvements: ReadonlyArray<RsiImprovement>,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const item of improvements) {
    if (PENDING_DOT_STAGES.has(item.stage) || isRsiAwaitingOwnerDecision(item)) {
      ids.add(item.id);
    }
  }
  return ids;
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

export function filterRsiImprovements(
  improvements: ReadonlyArray<RsiImprovement>,
  filter: RsiImprovementFilter,
): readonly RsiImprovement[] {
  switch (filter) {
    case "all":
      return improvements;
    case "awaiting":
      return improvements.filter(isRsiAwaitingOwnerDecision);
    case "active":
      return improvements.filter((item) => ACTIVE_IMPROVEMENT_STAGES.has(item.stage));
    case "adopted":
      return improvements.filter((item) => item.stage === "adopted");
    case "rejected":
      return improvements.filter((item) => item.stage === "rejected");
    case "rolled_back":
      return improvements.filter((item) => item.stage === "rolled_back");
  }
}

export function canApproveOrRejectImprovement(item: RsiImprovement): boolean {
  return item.stage === "verified";
}

export function sortRsiWeaknesses(weaknesses: ReadonlyArray<RsiWeakness>): {
  readonly open: readonly RsiWeakness[];
  readonly settled: readonly RsiWeakness[];
  readonly allOrdered: readonly RsiWeakness[];
} {
  const compare = (left: RsiWeakness, right: RsiWeakness) =>
    right.priorityScore - left.priorityScore ||
    right.severity - left.severity ||
    right.frequency - left.frequency ||
    right.updatedAt.localeCompare(left.updatedAt);

  const open = weaknesses
    .filter((item) => item.status === "open" || item.status === "targeted")
    .toSorted(compare);
  const settled = weaknesses
    .filter((item) => item.status === "resolved" || item.status === "dismissed")
    .toSorted(compare);
  return { open, settled, allOrdered: [...open, ...settled] };
}

export function summarizeKnowledgeCounts(entries: ReadonlyArray<RsiKnowledgeEntry>): {
  readonly total: number;
  readonly active: number;
  readonly stale: number;
  readonly contradicted: number;
  readonly retracted: number;
  readonly byScope: Record<RsiKnowledgeScope, number>;
} {
  let active = 0;
  let stale = 0;
  let contradicted = 0;
  let retracted = 0;
  const byScope: Record<RsiKnowledgeScope, number> = {
    private: 0,
    project: 0,
    shared: 0,
  };
  for (const entry of entries) {
    byScope[entry.scope] += 1;
    if (entry.status === "active") active += 1;
    else if (entry.status === "stale") stale += 1;
    else if (entry.status === "contradicted") contradicted += 1;
    else retracted += 1;
  }
  return { total: entries.length, active, stale, contradicted, retracted, byScope };
}

export function filterRsiKnowledge(
  entries: ReadonlyArray<RsiKnowledgeEntry>,
  scope: RsiKnowledgeFilter,
): readonly RsiKnowledgeEntry[] {
  const filtered = scope === "all" ? entries : entries.filter((entry) => entry.scope === scope);
  return filtered.toSorted(
    (left, right) =>
      (left.status === "active" ? 0 : 1) - (right.status === "active" ? 0 : 1) ||
      right.effectiveConfidence - left.effectiveConfidence ||
      right.updatedAt.localeCompare(left.updatedAt),
  );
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
      .toSorted((left, right) => right.version - left.version);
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

export interface TelemetryCategoryShare {
  readonly category: RsiTelemetryCategory;
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly totalTokens: number;
  readonly usdCost: number;
  readonly toolErrors: number;
  readonly tokenShare: number;
  readonly costShare: number;
}

export function buildRsiTelemetryShares(byCategory: ReadonlyArray<RsiTelemetryCategorySummary>): {
  readonly rows: readonly TelemetryCategoryShare[];
  readonly totalTokens: number;
  readonly totalUsdCost: number;
} {
  const byKey = new Map(byCategory.map((item) => [item.category, item]));
  const raw = RSI_TELEMETRY_CATEGORIES.map((category) => {
    const entry = byKey.get(category);
    const inputTokens = entry?.inputTokens ?? 0;
    const outputTokens = entry?.outputTokens ?? 0;
    const cachedTokens = entry?.cachedTokens ?? 0;
    const totalTokens = inputTokens + outputTokens;
    return {
      category,
      turns: entry?.turns ?? 0,
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens,
      usdCost: entry?.usdCost ?? 0,
      toolErrors: entry?.toolErrors ?? 0,
    };
  });
  const totalTokens = raw.reduce((sum, item) => sum + item.totalTokens, 0);
  const totalUsdCost = raw.reduce((sum, item) => sum + item.usdCost, 0);
  const rows: TelemetryCategoryShare[] = raw.map((item) => ({
    ...item,
    tokenShare: totalTokens > 0 ? item.totalTokens / totalTokens : 0,
    costShare: totalUsdCost > 0 ? item.usdCost / totalUsdCost : 0,
  }));
  return { rows, totalTokens, totalUsdCost };
}

export interface RsiBudgetDraft {
  readonly autonomousEnabled: boolean;
  readonly autoApplyMemoryKnowledge: boolean;
  readonly dailyTokenBudget: string;
  readonly dailyUsdBudget: string;
  readonly maxConcurrentExperiments: string;
  readonly maxDailyAdoptions: string;
  readonly maxRecursionDepth: string;
  readonly maxBotPingPongPerHour: string;
}

export type RsiBudgetField =
  | "dailyTokenBudget"
  | "dailyUsdBudget"
  | "maxConcurrentExperiments"
  | "maxDailyAdoptions"
  | "maxRecursionDepth"
  | "maxBotPingPongPerHour";

export type RsiBudgetValidationResult =
  | {
      readonly ok: true;
      readonly value: Omit<NukoRsiUpdateBudgetInput, "threadId">;
    }
  | {
      readonly ok: false;
      readonly field: RsiBudgetField;
      readonly min: number;
      readonly max: number;
      readonly integer: boolean;
    };

export function createBudgetDraft(budget: RsiBudgetConfig): RsiBudgetDraft {
  return {
    autonomousEnabled: budget.autonomousEnabled,
    autoApplyMemoryKnowledge: budget.autoApplyMemoryKnowledge,
    dailyTokenBudget: String(budget.dailyTokenBudget),
    dailyUsdBudget: String(budget.dailyUsdBudget),
    maxConcurrentExperiments: String(budget.maxConcurrentExperiments),
    maxDailyAdoptions: String(budget.maxDailyAdoptions),
    maxRecursionDepth: String(budget.maxRecursionDepth),
    maxBotPingPongPerHour: String(budget.maxBotPingPongPerHour),
  };
}

function parseBoundedNumber(
  raw: string,
  min: number,
  max: number,
  integer: boolean,
): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  if (integer && !Number.isInteger(parsed)) return null;
  if (parsed < min || parsed > max) return null;
  return parsed;
}

export function validateRsiBudgetDraft(draft: RsiBudgetDraft): RsiBudgetValidationResult {
  const dailyTokenBudget = parseBoundedNumber(draft.dailyTokenBudget, 10_000, 50_000_000, true);
  if (dailyTokenBudget === null) {
    return { ok: false, field: "dailyTokenBudget", min: 10_000, max: 50_000_000, integer: true };
  }
  const dailyUsdBudget = parseBoundedNumber(draft.dailyUsdBudget, 0.05, 500, false);
  if (dailyUsdBudget === null) {
    return { ok: false, field: "dailyUsdBudget", min: 0.05, max: 500, integer: false };
  }
  const maxConcurrentExperiments = parseBoundedNumber(draft.maxConcurrentExperiments, 1, 10, true);
  if (maxConcurrentExperiments === null) {
    return { ok: false, field: "maxConcurrentExperiments", min: 1, max: 10, integer: true };
  }
  const maxDailyAdoptions = parseBoundedNumber(draft.maxDailyAdoptions, 1, 50, true);
  if (maxDailyAdoptions === null) {
    return { ok: false, field: "maxDailyAdoptions", min: 1, max: 50, integer: true };
  }
  const maxRecursionDepth = parseBoundedNumber(draft.maxRecursionDepth, 1, 12, true);
  if (maxRecursionDepth === null) {
    return { ok: false, field: "maxRecursionDepth", min: 1, max: 12, integer: true };
  }
  const maxBotPingPongPerHour = parseBoundedNumber(draft.maxBotPingPongPerHour, 2, 60, true);
  if (maxBotPingPongPerHour === null) {
    return { ok: false, field: "maxBotPingPongPerHour", min: 2, max: 60, integer: true };
  }
  return {
    ok: true,
    value: {
      autonomousEnabled: draft.autonomousEnabled,
      autoApplyMemoryKnowledge: draft.autoApplyMemoryKnowledge,
      dailyTokenBudget,
      dailyUsdBudget,
      maxConcurrentExperiments,
      maxDailyAdoptions,
      maxRecursionDepth,
      maxBotPingPongPerHour,
    },
  };
}

export function isBudgetDraftDirty(draft: RsiBudgetDraft, budget: RsiBudgetConfig): boolean {
  const baseline = createBudgetDraft(budget);
  return (
    draft.autonomousEnabled !== baseline.autonomousEnabled ||
    draft.autoApplyMemoryKnowledge !== baseline.autoApplyMemoryKnowledge ||
    draft.dailyTokenBudget.trim() !== baseline.dailyTokenBudget ||
    draft.dailyUsdBudget.trim() !== baseline.dailyUsdBudget ||
    draft.maxConcurrentExperiments.trim() !== baseline.maxConcurrentExperiments ||
    draft.maxDailyAdoptions.trim() !== baseline.maxDailyAdoptions ||
    draft.maxRecursionDepth.trim() !== baseline.maxRecursionDepth ||
    draft.maxBotPingPongPerHour.trim() !== baseline.maxBotPingPongPerHour
  );
}

type GT = ReturnType<typeof useGT>;

export function rsiStageLabel(stage: RsiStage, gt: GT): string {
  switch (stage) {
    case "observed":
      return gt`Observed`;
    case "reflected":
      return gt`Reflected`;
    case "prioritized":
      return gt`Prioritized`;
    case "hypothesized":
      return gt`Hypothesized`;
    case "experimenting":
      return gt`Experimenting`;
    case "evaluated":
      return gt`Evaluated`;
    case "verified":
      return gt`Verified`;
    case "adopted":
      return gt`Adopted`;
    case "rejected":
      return gt`Rejected`;
    case "rolled_back":
      return gt`Reverted`;
  }
}

export function rsiDomainLabel(domain: RsiDomain, gt: GT): string {
  switch (domain) {
    case "software":
      return gt`Software`;
    case "memory":
      return gt`Memory`;
    case "dreaming":
      return gt`Dreaming`;
    case "knowledge":
      return gt`Knowledge`;
    case "behavior":
      return gt`Behavior`;
    case "meta_rsi":
      return gt`Meta-RSI`;
  }
}

export function rsiRiskTierLabel(tier: RsiRiskTier, gt: GT): string {
  switch (tier) {
    case "auto_safe":
      return gt`Auto-safe`;
    case "guarded":
      return gt`Guarded`;
    case "protected_control":
      return gt`Protected`;
  }
}

export function rsiEvalSuiteLabel(suite: RsiEvalSuite, gt: GT): string {
  switch (suite) {
    case "all":
      return gt`All suites`;
    case "memory":
      return gt`Memory`;
    case "dreaming":
      return gt`Dreaming`;
    case "knowledge":
      return gt`Knowledge`;
    case "behavior":
      return gt`Behavior`;
    case "software":
      return gt`Software`;
    case "autonomy":
      return gt`Autonomy`;
    case "efficiency":
      return gt`Efficiency`;
  }
}

function rsiEvalSplitLabel(split: RsiEvalSplit, gt: GT): string {
  return split === "holdout" ? gt`Holdout` : gt`Train`;
}

export function rsiWeaknessSourceLabel(source: RsiWeaknessSource, gt: GT): string {
  switch (source) {
    case "telemetry":
      return gt`Telemetry`;
    case "dream":
      return gt`Dream`;
    case "correction":
      return gt`Correction`;
    case "eval":
      return gt`Eval`;
    case "pr_rejection":
      return gt`PR rejection`;
    case "bot_reflection":
      return gt`Reflection`;
  }
}

function rsiWeaknessStatusLabel(status: RsiWeaknessStatus, gt: GT): string {
  switch (status) {
    case "open":
      return gt`Open`;
    case "targeted":
      return gt`Targeted`;
    case "resolved":
      return gt`Resolved`;
    case "dismissed":
      return gt`Dismissed`;
  }
}

function rsiKnowledgeScopeLabel(scope: RsiKnowledgeScope, gt: GT): string {
  switch (scope) {
    case "private":
      return gt`Private`;
    case "project":
      return gt`Project`;
    case "shared":
      return gt`Shared`;
  }
}

function rsiKnowledgeSourceLabel(sourceType: RsiKnowledgeSourceType, gt: GT): string {
  switch (sourceType) {
    case "owner":
      return gt`Owner`;
    case "research":
      return gt`Research`;
    case "experience":
      return gt`Experience`;
    case "dream":
      return gt`Dream`;
    case "peer_bot":
      return gt`Peer Bot`;
  }
}

function rsiKnowledgeStatusLabel(status: RsiKnowledgeStatus, gt: GT): string {
  switch (status) {
    case "active":
      return gt`Active`;
    case "stale":
      return gt`Stale`;
    case "contradicted":
      return gt`Contradicted`;
    case "retracted":
      return gt`Retracted`;
  }
}

export function rsiPolicyKindLabel(kind: RsiPolicyKind, gt: GT): string {
  switch (kind) {
    case "memory":
      return gt`Memory policy`;
    case "dream":
      return gt`Dream policy`;
    case "behavior":
      return gt`Behavior policy`;
  }
}

function rsiTelemetryCategoryLabel(category: RsiTelemetryCategory, gt: GT): string {
  switch (category) {
    case "chat":
      return gt`Chat`;
    case "dream":
      return gt`Dream`;
    case "experiment":
      return gt`Experiments`;
    case "eval":
      return gt`Evaluations`;
    case "routine":
      return gt`Routines`;
    case "worker":
      return gt`Workers`;
  }
}

export function rsiVerifierVerdictLabel(verdict: RsiVerifierVerdict, gt: GT): string {
  switch (verdict) {
    case "approved":
      return gt`Approved`;
    case "rejected":
      return gt`Rejected`;
    case "pending":
      return gt`Pending`;
  }
}

export function rsiDreamStatusLabel(status: RsiDreamReport["status"], gt: GT): string {
  switch (status) {
    case "completed":
      return gt`Completed`;
    case "skipped":
      return gt`Skipped`;
    case "failed":
      return gt`Failed`;
  }
}

export function rsiStageDotClass(stage: RsiStage, awaitingApproval = false): string {
  if (awaitingApproval) return "bg-warning";
  switch (stage) {
    case "adopted":
      return "bg-success";
    case "rejected":
    case "rolled_back":
      return "bg-destructive";
    case "verified":
    case "evaluated":
      return "bg-warning";
    case "experimenting":
    case "hypothesized":
      return "bg-info";
    default:
      return "bg-muted-foreground/50";
  }
}

export function rsiDeltaToneClass(delta: number | null | undefined): string {
  if (delta === null || delta === undefined || delta === 0) return "text-muted-foreground";
  return delta > 0 ? "text-success-foreground" : "text-destructive-foreground";
}

function stageBadgeVariant(
  stage: RsiStage,
  awaitingApproval: boolean,
): "success" | "warning" | "error" | "info" | "secondary" {
  if (awaitingApproval) return "warning";
  switch (stage) {
    case "adopted":
      return "success";
    case "rejected":
    case "rolled_back":
      return "error";
    case "experimenting":
    case "hypothesized":
      return "info";
    case "verified":
    case "evaluated":
      return "warning";
    default:
      return "secondary";
  }
}

function riskBadgeVariant(tier: RsiRiskTier): "warning" | "info" | "secondary" {
  switch (tier) {
    case "protected_control":
      return "warning";
    case "guarded":
      return "info";
    case "auto_safe":
      return "secondary";
  }
}

function knowledgeStatusVariant(
  status: RsiKnowledgeStatus,
): "success" | "warning" | "error" | "secondary" {
  switch (status) {
    case "active":
      return "success";
    case "stale":
      return "warning";
    case "contradicted":
      return "error";
    case "retracted":
      return "secondary";
  }
}

const TELEMETRY_CATEGORY_BAR_CLASS: Record<RsiTelemetryCategory, string> = {
  chat: "bg-info",
  dream: "bg-primary",
  experiment: "bg-warning",
  eval: "bg-success",
  routine: "bg-muted-foreground/65",
  worker: "bg-destructive/75",
};

function KpiCard(props: {
  label: string;
  value: string;
  detail: string;
  valueToneClass?: string | undefined;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-xl border border-border/55 bg-foreground/[0.02] px-3 py-2.5 dark:bg-white/[0.025]">
      <span className="truncate text-2xs text-muted-foreground">{props.label}</span>
      <span className={cn("truncate text-lg font-semibold tabular-nums", props.valueToneClass)}>
        {props.value}
      </span>
      <span className="truncate text-2xs text-muted-foreground tabular-nums">{props.detail}</span>
    </div>
  );
}

function OverviewPanel(props: {
  snapshot: RsiBotSnapshot;
  actions: RsiActions;
  permissions: RsiPermissions;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [selectedSuite, setSelectedSuite] = useState<RsiEvalSuite>("all");
  const { snapshot, actions, permissions } = props;
  const badges = summarizeRsiSnapshot(snapshot);
  const partitioned = partitionRsiImprovements(snapshot.improvements);
  const pendingIds = collectPendingImprovementIds(snapshot.improvements);

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <KpiCard
          label={gt`Eval score`}
          value={formatRsiPercent(badges.latestScore)}
          detail={
            badges.scoreDelta === null
              ? gt`No eval delta yet`
              : gt`Delta ${{ delta: formatRsiDelta(badges.scoreDelta) }}`
          }
          valueToneClass={rsiDeltaToneClass(badges.scoreDelta)}
        />
        <KpiCard
          label={gt`Active experiments`}
          value={formatCount(badges.activeExperiments, locale)}
          detail={
            badges.awaitingApproval > 0
              ? gt`${{ count: badges.awaitingApproval }} awaiting approval`
              : gt`${{ count: badges.openWeaknesses }} open weaknesses`
          }
        />
        <KpiCard
          label={gt`Adopted / Reverted`}
          value={`${formatCount(partitioned.adopted.length, locale)} / ${formatCount(partitioned.rolledBack.length, locale)}`}
          detail={gt`${{ count: partitioned.rejected.length }} rejected`}
        />
        <KpiCard
          label={gt`7d spend`}
          value={formatUsd(snapshot.telemetry.totalUsdCost, locale)}
          detail={gt`${{ tokens: formatTokens(snapshot.telemetry.totalTokens, locale) }} tokens`}
        />
      </div>

      <RsiHillClimbChart points={snapshot.hillClimb} pendingImprovementIds={pendingIds} />

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] px-3.5 py-2.5 dark:bg-white/[0.025]">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-xs font-medium text-foreground">
            <T>Run on-demand evaluation</T>
          </span>
          <span className="text-2xs text-muted-foreground">
            <T>Score current behavior, memory, and policy quality against benchmark suites.</T>
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Select
            value={selectedSuite}
            onValueChange={(value) => {
              const found = RSI_EVAL_SUITES.find((suite) => suite === value);
              if (found) setSelectedSuite(found);
            }}
          >
            <SelectTrigger
              aria-label={gt`Evaluation suite`}
              size="compact"
              className="w-36 min-w-0"
            >
              <SelectValue>{rsiEvalSuiteLabel(selectedSuite, gt)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {RSI_EVAL_SUITES.map((suite) => (
                <SelectItem key={suite} value={suite}>
                  {rsiEvalSuiteLabel(suite, gt)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            size="xs"
            disabled={!permissions.canRunEval || actions.runningEval}
            onClick={() => void actions.runEval(selectedSuite)}
          >
            <PlayIcon className="size-3" />
            {actions.runningEval ? <T>Running...</T> : <T>Run eval</T>}
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <h4 className="text-xs font-semibold text-foreground">
          <T>Recent evaluations</T>
        </h4>
        {snapshot.evaluations.length === 0 ? (
          <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3.5 py-3 text-xs text-muted-foreground dark:bg-white/[0.025]">
            <T>No evaluation runs recorded yet.</T>
          </p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border/55">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="border-b border-border/55 bg-foreground/[0.025] text-2xs text-muted-foreground dark:bg-white/[0.03]">
                <tr>
                  <th className="px-3 py-2 font-medium">
                    <T>When</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Suite</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Split</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Score</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Delta</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Cases</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Status</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Cost</T>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/40">
                {snapshot.evaluations.map((run) => (
                  <tr
                    key={run.id}
                    className="align-top hover:bg-foreground/[0.02] dark:hover:bg-white/[0.025]"
                  >
                    <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                      <div>{formatDateTimeShort(run.createdAt, undefined, true, locale)}</div>
                      {run.summary !== "" ? (
                        <div className="mt-0.5 max-w-xs truncate text-2xs text-muted-foreground/85">
                          {run.summary}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap font-medium text-foreground">
                      {rsiEvalSuiteLabel(run.suite, gt)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <Badge size="sm" variant={run.split === "holdout" ? "info" : "secondary"}>
                        {rsiEvalSplitLabel(run.split, gt)}
                      </Badge>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap tabular-nums">
                      <span className="text-muted-foreground">
                        {formatRsiPercent(run.baselineScore)}
                      </span>
                      {" -> "}
                      <span className="font-medium text-foreground">
                        {formatRsiPercent(run.candidateScore)}
                      </span>
                    </td>
                    <td
                      className={cn(
                        "px-3 py-2 whitespace-nowrap font-medium tabular-nums",
                        rsiDeltaToneClass(run.deltaScore),
                      )}
                    >
                      {formatRsiDelta(run.deltaScore)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap tabular-nums text-muted-foreground">
                      {run.casesPassed}/{run.casesTotal}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <Badge size="sm" variant={run.passed ? "success" : "error"}>
                        {run.passed ? gt`Passed` : gt`Failed`}
                      </Badge>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap tabular-nums text-muted-foreground">
                      {formatTokens(run.tokenCost, locale)} · {formatUsd(run.usdCost, locale)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function DreamingPanel(props: {
  snapshot: RsiBotSnapshot;
  actions: RsiActions;
  permissions: RsiPermissions;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { snapshot, actions, permissions } = props;
  const weaknesses = sortRsiWeaknesses(snapshot.weaknesses);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-semibold text-foreground">
            <T>Dream runs</T>
          </h4>
          <span className="text-2xs text-muted-foreground tabular-nums">
            {gt`${{ count: snapshot.dreamReports.length }} runs`}
          </span>
        </div>

        {snapshot.dreamReports.length === 0 ? (
          <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3.5 py-3 text-xs text-muted-foreground dark:bg-white/[0.025]">
            <T>No dream consolidation runs recorded yet.</T>
          </p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border/55">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="border-b border-border/55 bg-foreground/[0.025] text-2xs text-muted-foreground dark:bg-white/[0.03]">
                <tr>
                  <th className="px-3 py-2 font-medium">
                    <T>Run</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Status</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Reviewed</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Yield</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Rejected</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Usefulness</T>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <T>Cost</T>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/40">
                {snapshot.dreamReports.map((report) => (
                  <tr
                    key={report.occurrenceId}
                    className="align-top hover:bg-foreground/[0.02] dark:hover:bg-white/[0.025]"
                  >
                    <td className="px-3 py-2">
                      <div className="whitespace-nowrap font-medium text-foreground">
                        {formatDateTimeShort(report.createdAt, undefined, true, locale)}
                      </div>
                      {report.summary !== "" ? (
                        <p className="mt-0.5 max-w-xs text-2xs leading-snug text-muted-foreground">
                          {report.summary}
                        </p>
                      ) : null}
                      {report.skipReason !== null ? (
                        <p className="mt-0.5 text-2xs text-warning-foreground">
                          {gt`Skipped: ${{ reason: report.skipReason }}`}
                        </p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <Badge
                        size="sm"
                        variant={
                          report.status === "completed"
                            ? "success"
                            : report.status === "failed"
                              ? "error"
                              : "secondary"
                        }
                      >
                        {rsiDreamStatusLabel(report.status, gt)}
                      </Badge>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-2xs tabular-nums text-muted-foreground">
                      <div>{gt`${{ count: report.exchangesReviewed }} exchanges`}</div>
                      <div>{gt`${{ count: report.workerThreadsReviewed }} workers`}</div>
                    </td>
                    <td className="px-3 py-2 text-2xs tabular-nums text-muted-foreground">
                      <div className="flex flex-wrap gap-1.5">
                        <span>{gt`Learned: ${{ count: report.learnedCount }}`}</span>
                        <span>{gt`Outdated: ${{ count: report.outdatedCount }}`}</span>
                        <span>{gt`Ideas: ${{ count: report.ideasCount }}`}</span>
                        <span>{gt`Hypotheses: ${{ count: report.hypothesesCount }}`}</span>
                        <span>{gt`Weaknesses: ${{ count: report.weaknessesCount }}`}</span>
                        <span>{gt`Applied: ${{ count: report.appliedCount }}`}</span>
                      </div>
                    </td>
                    <td className="px-3 py-2 text-2xs">
                      <div className="font-medium tabular-nums text-foreground">
                        {report.rejectedCount}
                      </div>
                      {report.rejectedReasons.length > 0 ? (
                        <ul className="mt-0.5 m-0 list-none space-y-0.5 p-0 text-muted-foreground">
                          {nukoKeyedLines(
                            `${report.occurrenceId}:reason`,
                            report.rejectedReasons,
                          ).map(({ key, line }) => (
                            <li key={key}>{line}</li>
                          ))}
                        </ul>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap font-medium tabular-nums text-foreground">
                      {formatRsiPercent(report.usefulnessScore)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap tabular-nums text-muted-foreground">
                      <div>{formatTokens(report.tokenCost, locale)}</div>
                      <div className="text-2xs">{formatUsd(report.usdCost, locale)}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-semibold text-foreground">
            <T>Prioritized weakness backlog</T>
          </h4>
          <span className="text-2xs text-muted-foreground tabular-nums">
            {gt`${{ open: weaknesses.open.length }} open · ${{ total: snapshot.weaknesses.length }} total`}
          </span>
        </div>

        {weaknesses.allOrdered.length === 0 ? (
          <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3.5 py-3 text-xs text-muted-foreground dark:bg-white/[0.025]">
            <T>No recurring weaknesses identified yet.</T>
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {weaknesses.allOrdered.map((weakness) => {
              const busy = actions.busyIds.has(weakness.id);
              const isDismissed = weakness.status === "dismissed";
              const isResolved = weakness.status === "resolved";
              return (
                <li
                  key={weakness.id}
                  className={cn(
                    "flex flex-col gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] p-3 dark:bg-white/[0.025]",
                    (isDismissed || isResolved) && "opacity-75",
                  )}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          size="sm"
                          variant={
                            weakness.severity >= 4
                              ? "error"
                              : weakness.severity >= 3
                                ? "warning"
                                : "secondary"
                          }
                        >
                          S{weakness.severity}
                        </Badge>
                        <Badge size="sm" variant="secondary">
                          {rsiDomainLabel(weakness.domain, gt)}
                        </Badge>
                        <Badge size="sm" variant="outline">
                          {rsiWeaknessSourceLabel(weakness.source, gt)}
                        </Badge>
                        <Badge
                          size="sm"
                          variant={
                            weakness.status === "open"
                              ? "warning"
                              : weakness.status === "targeted"
                                ? "info"
                                : weakness.status === "resolved"
                                  ? "success"
                                  : "secondary"
                          }
                        >
                          {rsiWeaknessStatusLabel(weakness.status, gt)}
                        </Badge>
                      </div>
                      <p className="text-xs font-medium text-foreground">{weakness.title}</p>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-2xs text-muted-foreground tabular-nums">
                        {gt`${{ count: weakness.frequency }}x · priority ${{ score: weakness.priorityScore.toFixed(1) }}`}
                      </span>
                      {isDismissed ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!permissions.canDismiss || busy}
                          onClick={() => void actions.dismissWeakness(weakness.id, true)}
                        >
                          <RotateCcwIcon className="size-3" />
                          <T>Reopen</T>
                        </Button>
                      ) : !isResolved ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!permissions.canDismiss || busy}
                          onClick={() => void actions.dismissWeakness(weakness.id, false)}
                        >
                          <XIcon className="size-3" />
                          <T>Dismiss</T>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  {weakness.evidence !== "" ? (
                    <p className="rounded-lg border border-border/40 bg-background/50 px-2.5 py-2 text-2xs leading-relaxed text-foreground/85">
                      {weakness.evidence}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-3 text-2xs text-muted-foreground tabular-nums">
                    <span>{gt`Failures: ${{ count: weakness.failureCount }}`}</span>
                    <span>
                      <T>
                        Updated <RelativeTime timestamp={weakness.updatedAt} />
                      </T>
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

function PolicyParametersSummary(props: { snapshot: RsiBotSnapshot; policyKind: RsiPolicyKind }) {
  const gt = useGT();
  const { snapshot, policyKind } = props;

  if (policyKind === "memory") {
    const policy = snapshot.memoryPolicy;
    const rows: ReadonlyArray<{ label: string; value: string }> = [
      { label: gt`Prompt budget`, value: `${policy.promptBudgetChars} chars` },
      { label: gt`Owner profile budget`, value: `${policy.aboutJulioBudgetChars} chars` },
      { label: gt`Max recalled lines`, value: String(policy.maxLines) },
      { label: gt`Min relevance`, value: policy.minRelevanceScore.toFixed(2) },
      { label: gt`Recency weight`, value: policy.recencyWeight.toFixed(2) },
      { label: gt`Confidence weight`, value: policy.confidenceWeight.toFixed(2) },
      { label: gt`Stale window`, value: `${policy.stalenessWindowHours}h` },
      { label: gt`Dedup threshold`, value: policy.dedupThreshold.toFixed(2) },
      { label: gt`Skip trivial queries`, value: policy.skipTrivialQueries ? gt`On` : gt`Off` },
    ];
    return (
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-2xs sm:grid-cols-3">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-2">
            <dt className="truncate text-muted-foreground">{row.label}</dt>
            <dd className="shrink-0 font-mono tabular-nums text-foreground">{row.value}</dd>
          </div>
        ))}
      </dl>
    );
  }

  if (policyKind === "dream") {
    const policy = snapshot.dreamPolicy;
    const rows: ReadonlyArray<{ label: string; value: string }> = [
      { label: gt`Min owner messages`, value: String(policy.minOwnerMessages) },
      { label: gt`Max learned`, value: String(policy.maxLearned) },
      { label: gt`Max outdated`, value: String(policy.maxOutdated) },
      { label: gt`Max ideas`, value: String(policy.maxIdeas) },
      { label: gt`Max hypotheses`, value: String(policy.maxHypotheses) },
      { label: gt`Min confidence`, value: formatRsiPercent(policy.minConfidence) },
      { label: gt`Repeat cooldown`, value: `${policy.repeatCooldownHours}h` },
      { label: gt`Max token budget`, value: formatTokens(policy.maxTokenBudgetPerDream) },
      {
        label: gt`Worker summaries`,
        value: policy.includeWorkerSummaries ? gt`On` : gt`Off`,
      },
      { label: gt`Knowledge gaps`, value: policy.includeKnowledgeGaps ? gt`On` : gt`Off` },
    ];
    return (
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-2xs sm:grid-cols-3">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-2">
            <dt className="truncate text-muted-foreground">{row.label}</dt>
            <dd className="shrink-0 font-mono tabular-nums text-foreground">{row.value}</dd>
          </div>
        ))}
      </dl>
    );
  }

  const policy = snapshot.behaviorPolicy;
  const activeCount = policy.strategies.filter((s) => !s.retiredAt).length;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-3 text-2xs text-muted-foreground tabular-nums">
        <span>
          {gt`Active strategies: ${{ count: activeCount }} / ${{ max: policy.maxActiveStrategies }}`}
        </span>
        <span>{gt`Char cap: ${{ count: policy.maxTotalStrategyChars }}`}</span>
      </div>
      {policy.strategies.length === 0 ? (
        <p className="text-2xs text-muted-foreground">
          <T>No learned behavioral strategies active yet.</T>
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {policy.strategies.map((strategy) => {
            const retired = Boolean(strategy.retiredAt);
            const helpful = strategy.helpfulCount ?? 0;
            const harmful = strategy.harmfulCount ?? 0;
            return (
              <li
                key={strategy.id}
                className={cn(
                  "flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border/40 bg-background/50 px-2.5 py-1.5 text-2xs",
                  retired && "opacity-60",
                )}
              >
                <div className="flex min-w-0 flex-1 items-start gap-1.5">
                  <Badge size="sm" variant="outline">
                    {strategy.area}
                  </Badge>
                  <span className={cn("text-foreground/90", retired && "line-through")}>
                    {strategy.rule}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5 text-muted-foreground tabular-nums">
                  {helpful > 0 || harmful > 0 ? (
                    <span className="font-mono">
                      +{helpful}/-{harmful}
                    </span>
                  ) : null}
                  <span>{gt`${{ count: strategy.evidenceCount }}x`}</span>
                  {retired ? (
                    <Badge size="sm" variant="outline">
                      retired
                    </Badge>
                  ) : strategy.verified ? (
                    <Badge size="sm" variant="success">
                      <T>Verified</T>
                    </Badge>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function KnowledgePanel(props: {
  snapshot: RsiBotSnapshot;
  actions: RsiActions;
  permissions: RsiPermissions;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [scopeFilter, setScopeFilter] = useState<RsiKnowledgeFilter>("all");
  const { snapshot, actions, permissions } = props;
  const counts = summarizeKnowledgeCounts(snapshot.knowledge);
  const filtered = filterRsiKnowledge(snapshot.knowledge, scopeFilter);
  const checkpointsByKind = groupPolicyCheckpoints(snapshot.policyCheckpoints);

  const scopePills: ReadonlyArray<{ value: RsiKnowledgeFilter; label: string; count: number }> = [
    { value: "all", label: gt`All`, count: counts.total },
    { value: "private", label: gt`Private`, count: counts.byScope.private },
    { value: "project", label: gt`Project`, count: counts.byScope.project },
    { value: "shared", label: gt`Shared`, count: counts.byScope.shared },
  ];

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-xs font-semibold text-foreground">
              <T>Knowledge ledger</T>
            </h4>
            <span className="text-2xs text-muted-foreground tabular-nums">
              {gt`${{ active: counts.active }} active · ${{ stale: counts.stale }} stale · ${{ contradicted: counts.contradicted }} contradicted`}
            </span>
          </div>

          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label={gt`Filter knowledge by scope`}
          >
            {scopePills.map((pill) => (
              <button
                key={pill.value}
                type="button"
                aria-pressed={scopeFilter === pill.value}
                onClick={() => setScopeFilter(pill.value)}
                className={cn(
                  "h-6 cursor-pointer rounded-full px-2.5 text-2xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  scopeFilter === pill.value
                    ? "bg-input/75 text-foreground"
                    : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground",
                )}
              >
                {pill.label} <span className="tabular-nums opacity-75">{pill.count}</span>
              </button>
            ))}
          </div>
        </div>

        {filtered.length === 0 ? (
          <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3.5 py-3 text-xs text-muted-foreground dark:bg-white/[0.025]">
            <T>No knowledge entries match this filter.</T>
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {filtered.map((entry) => {
              const freshnessPct = Math.round(
                Math.min(1, Math.max(0, entry.effectiveConfidence)) * 100,
              );
              const freshnessTone =
                entry.effectiveConfidence >= 0.7
                  ? "bg-success"
                  : entry.effectiveConfidence >= 0.4
                    ? "bg-warning"
                    : "bg-destructive";
              return (
                <li
                  key={entry.id}
                  className="flex flex-col gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] p-3 dark:bg-white/[0.025]"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-foreground">{entry.topic}</span>
                        <Badge size="sm" variant="outline">
                          {rsiKnowledgeScopeLabel(entry.scope, gt)}
                        </Badge>
                        <Badge size="sm" variant="secondary">
                          {rsiKnowledgeSourceLabel(entry.sourceType, gt)}
                        </Badge>
                        <Badge size="sm" variant={knowledgeStatusVariant(entry.status)}>
                          {rsiKnowledgeStatusLabel(entry.status, gt)}
                        </Badge>
                      </div>
                      <p className="text-xs leading-relaxed text-foreground/90">{entry.claim}</p>
                    </div>

                    <div className="flex w-36 shrink-0 flex-col gap-1">
                      <div className="flex items-center justify-between text-2xs tabular-nums">
                        <span className="text-muted-foreground">
                          <T>Freshness</T>
                        </span>
                        <span className="font-medium text-foreground">
                          {formatRsiPercent(entry.effectiveConfidence)} /{" "}
                          {formatRsiPercent(entry.confidence)}
                        </span>
                      </div>
                      <div
                        aria-hidden
                        className="h-1.5 w-full overflow-hidden rounded-full bg-border/60"
                      >
                        <div
                          className={cn("h-full rounded-full transition-all", freshnessTone)}
                          style={{ width: `${freshnessPct}%` }}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground">
                    <span>{gt`v${{ version: entry.version }}`}</span>
                    <span>
                      {gt`Verified ${{ date: formatDateTimeShort(entry.verifiedAt, undefined, true, locale) }}`}
                    </span>
                    <span>{gt`TTL ${{ days: entry.freshnessDays }}d`}</span>
                    {entry.sharedFromBotId !== null ? (
                      <span className="font-mono">
                        {gt`From bot: ${{ botId: entry.sharedFromBotId }}`}
                      </span>
                    ) : null}
                    {entry.sourceRef !== null ? (
                      <span className="max-w-xs truncate font-mono">
                        {gt`Source: ${{ ref: entry.sourceRef }}`}
                      </span>
                    ) : null}
                  </div>

                  {entry.evidence.length > 0 ? (
                    <ul className="m-0 list-none space-y-1 border-l-2 border-border/60 p-0 pl-2.5">
                      {nukoKeyedLines(`${entry.id}:ev`, entry.evidence).map(({ key, line }) => (
                        <li key={key} className="text-2xs leading-relaxed text-muted-foreground">
                          {line}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-3">
        <h4 className="text-xs font-semibold text-foreground">
          <T>Active policies & checkpoints</T>
        </h4>
        <div className="flex flex-col gap-3">
          {RSI_POLICY_KINDS.map((kind) => {
            const group = checkpointsByKind[kind];
            return (
              <div
                key={kind}
                className="flex flex-col gap-2.5 rounded-xl border border-border/55 bg-foreground/[0.02] p-3.5 dark:bg-white/[0.025]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      {rsiPolicyKindLabel(kind, gt)}
                    </span>
                    {group.activeCheckpoint !== null ? (
                      <Badge size="sm" variant="info">
                        v{group.activeCheckpoint.version}
                      </Badge>
                    ) : (
                      <Badge size="sm" variant="secondary">
                        <T>Default</T>
                      </Badge>
                    )}
                  </div>
                  {group.activeCheckpoint !== null ? (
                    <span className="text-2xs text-muted-foreground">
                      {group.activeCheckpoint.reason} ·{" "}
                      <RelativeTime timestamp={group.activeCheckpoint.createdAt} />
                    </span>
                  ) : null}
                </div>

                <PolicyParametersSummary snapshot={snapshot} policyKind={kind} />

                {group.allCheckpoints.length > 0 ? (
                  <div className="flex flex-col gap-1 border-t border-border/45 pt-2.5">
                    <span className="text-2xs font-medium text-muted-foreground">
                      <T>Checkpoint history</T>
                    </span>
                    <ul className="m-0 list-none divide-y divide-border/35 p-0">
                      {group.allCheckpoints.map((checkpoint) => {
                        const key = `policy:${kind}:${checkpoint.version}`;
                        const busy = actions.busyIds.has(key);
                        const isActive = group.activeCheckpoint?.version === checkpoint.version;
                        return (
                          <li
                            key={key}
                            className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-2xs"
                          >
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                              <span className="font-mono font-medium text-foreground">
                                v{checkpoint.version}
                              </span>
                              {isActive ? (
                                <Badge size="sm" variant="success">
                                  <T>Active</T>
                                </Badge>
                              ) : null}
                              <span className="min-w-0 truncate text-muted-foreground">
                                {checkpoint.reason}
                              </span>
                              <span className="text-muted-foreground/80">
                                {formatDateTimeShort(checkpoint.createdAt, undefined, true, locale)}
                              </span>
                            </div>
                            {!isActive ? (
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={!permissions.canRollback || busy}
                                onClick={() =>
                                  void actions.rollbackPolicy(kind, checkpoint.version)
                                }
                              >
                                <RotateCcwIcon className="size-3" />
                                <T>Rollback</T>
                              </Button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function ImprovementsPanel(props: {
  snapshot: RsiBotSnapshot;
  actions: RsiActions;
  permissions: RsiPermissions;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [filter, setFilter] = useState<RsiImprovementFilter>("all");
  const { snapshot, actions, permissions } = props;
  const filtered = filterRsiImprovements(snapshot.improvements, filter);
  const filters: ReadonlyArray<{ value: RsiImprovementFilter; label: string; count: number }> = [
    { value: "all", label: gt`All`, count: snapshot.improvements.length },
    {
      value: "active",
      label: gt`Active`,
      count: filterRsiImprovements(snapshot.improvements, "active").length,
    },
    {
      value: "awaiting",
      label: gt`Awaiting`,
      count: filterRsiImprovements(snapshot.improvements, "awaiting").length,
    },
    {
      value: "adopted",
      label: gt`Adopted`,
      count: filterRsiImprovements(snapshot.improvements, "adopted").length,
    },
    {
      value: "rejected",
      label: gt`Rejected`,
      count: filterRsiImprovements(snapshot.improvements, "rejected").length,
    },
    {
      value: "rolled_back",
      label: gt`Reverted`,
      count: filterRsiImprovements(snapshot.improvements, "rolled_back").length,
    },
  ];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-foreground">
          <T>Improvements ledger</T>
        </h4>
        <div
          className="flex flex-wrap items-center gap-1"
          role="group"
          aria-label={gt`Filter improvements`}
        >
          {filters.map((pill) => (
            <button
              key={pill.value}
              type="button"
              aria-pressed={filter === pill.value}
              onClick={() => setFilter(pill.value)}
              className={cn(
                "h-6 cursor-pointer rounded-full px-2.5 text-2xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                filter === pill.value
                  ? "bg-input/75 text-foreground"
                  : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground",
              )}
            >
              {pill.label} <span className="tabular-nums opacity-75">{pill.count}</span>
            </button>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3.5 py-3 text-xs text-muted-foreground dark:bg-white/[0.025]">
          <T>No improvements match this filter.</T>
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
          {filtered.map((item) => {
            const awaiting = isRsiAwaitingOwnerDecision(item);
            const busy = actions.busyIds.has(item.id);
            const canDecideItem = canApproveOrRejectImprovement(item);
            const canRollbackItem = item.stage === "adopted";
            return (
              <li
                key={item.id}
                className={cn(
                  "flex flex-col gap-2.5 rounded-xl border p-3.5",
                  awaiting
                    ? "border-warning/40 bg-warning-surface/30"
                    : "border-border/55 bg-foreground/[0.02] dark:bg-white/[0.025]",
                )}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge size="sm" variant={stageBadgeVariant(item.stage, awaiting)}>
                        {awaiting ? gt`Awaiting approval` : rsiStageLabel(item.stage, gt)}
                      </Badge>
                      <Badge size="sm" variant="secondary">
                        {rsiDomainLabel(item.domain, gt)}
                      </Badge>
                      <Badge size="sm" variant={riskBadgeVariant(item.riskTier)}>
                        {rsiRiskTierLabel(item.riskTier, gt)}
                      </Badge>
                      {item.holdoutPassed !== null ? (
                        <Badge size="sm" variant={item.holdoutPassed ? "success" : "error"}>
                          {item.holdoutPassed ? gt`Holdout passed` : gt`Holdout failed`}
                        </Badge>
                      ) : null}
                    </div>
                    <h5 className="text-xs font-semibold text-foreground">{item.title}</h5>
                  </div>

                  <div className="flex shrink-0 flex-col items-end gap-0.5 text-right">
                    <span className="text-xs tabular-nums">
                      <span className="text-muted-foreground">
                        {formatRsiPercent(item.baselineScore)}
                      </span>
                      {" -> "}
                      <span className="font-semibold text-foreground">
                        {formatRsiPercent(item.candidateScore)}
                      </span>
                    </span>
                    <span
                      className={cn(
                        "text-2xs font-medium tabular-nums",
                        rsiDeltaToneClass(item.deltaScore),
                      )}
                    >
                      {formatRsiDelta(item.deltaScore)}
                    </span>
                  </div>
                </div>

                <div className="grid gap-2 text-2xs sm:grid-cols-2">
                  <div className="flex flex-col gap-0.5">
                    <span className="text-muted-foreground">
                      <T>Hypothesis</T>
                    </span>
                    <p className="leading-relaxed text-foreground/90">{item.hypothesis}</p>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-muted-foreground">
                      <T>Change & target</T>
                    </span>
                    <code className="w-fit rounded bg-foreground/[0.05] px-1.5 py-0.5 font-mono text-2xs text-foreground/90 dark:bg-white/[0.06]">
                      {item.targetArtifact}
                    </code>
                    {item.changeSummary !== "" ? (
                      <p className="leading-relaxed text-foreground/85">{item.changeSummary}</p>
                    ) : null}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-border/45 bg-background/50 px-2.5 py-1.5 text-2xs">
                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <ShieldCheckIcon aria-hidden className="size-3.5 text-icon-muted" />
                    <T>Verifier:</T>
                    <Badge
                      size="sm"
                      variant={
                        item.verifierVerdict === "approved"
                          ? "success"
                          : item.verifierVerdict === "rejected"
                            ? "error"
                            : "secondary"
                      }
                    >
                      {rsiVerifierVerdictLabel(item.verifierVerdict, gt)}
                    </Badge>
                  </span>
                  {item.verifierModel !== null ? (
                    <span className="font-mono text-foreground/85">{item.verifierModel}</span>
                  ) : null}
                  {item.verifierThreadId !== null ? (
                    <span className="font-mono text-muted-foreground">
                      {gt`Thread ${{ id: item.verifierThreadId }}`}
                    </span>
                  ) : null}
                  {item.verifierNotes !== null ? (
                    <span className="text-muted-foreground">{item.verifierNotes}</span>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/45 pt-2 text-2xs">
                  <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
                    <span>{formatDateTimeShort(item.updatedAt, undefined, true, locale)}</span>
                    {isSafeExternalUrl(item.prUrl) ? (
                      <a
                        href={item.prUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-medium text-info-foreground hover:underline"
                      >
                        <T>View PR</T>
                        <ExternalLinkIcon aria-hidden className="size-3" />
                      </a>
                    ) : null}
                    {item.commitSha !== null ? (
                      <code className="font-mono text-muted-foreground">
                        {item.commitSha.slice(0, 8)}
                      </code>
                    ) : null}
                    {item.decisionReason !== null ? (
                      <span className="text-foreground/80">
                        {gt`Reason: ${{ reason: item.decisionReason }}`}
                      </span>
                    ) : null}
                  </div>

                  <div className="flex items-center gap-1.5">
                    {canDecideItem ? (
                      <>
                        <Button
                          size="xs"
                          disabled={!permissions.canDecide || busy}
                          onClick={() => void actions.decideImprovement(item.id, "approve")}
                        >
                          <CheckIcon className="size-3" />
                          <T>Approve</T>
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!permissions.canDecide || busy}
                          onClick={() => void actions.decideImprovement(item.id, "reject")}
                        >
                          <XIcon className="size-3" />
                          <T>Reject</T>
                        </Button>
                      </>
                    ) : null}
                    {canRollbackItem ? (
                      <Button
                        size="xs"
                        variant="destructive-outline"
                        disabled={!permissions.canDecide || busy}
                        onClick={() => void actions.decideImprovement(item.id, "rollback")}
                      >
                        <RotateCcwIcon className="size-3" />
                        <T>Rollback</T>
                      </Button>
                    ) : null}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function budgetErrorMessage(
  result: Extract<RsiBudgetValidationResult, { ok: false }>,
  gt: GT,
): string {
  const fieldLabel = (field: RsiBudgetField): string => {
    switch (field) {
      case "dailyTokenBudget":
        return gt`Daily token budget`;
      case "dailyUsdBudget":
        return gt`Daily USD budget`;
      case "maxConcurrentExperiments":
        return gt`Max concurrent experiments`;
      case "maxDailyAdoptions":
        return gt`Max daily adoptions`;
      case "maxRecursionDepth":
        return gt`Max recursion depth`;
      case "maxBotPingPongPerHour":
        return gt`Max Bot ping-pong per hour`;
    }
  };
  return result.integer
    ? gt`${{ field: fieldLabel(result.field) }} must be a whole number between ${{ min: result.min }} and ${{ max: result.max }}.`
    : gt`${{ field: fieldLabel(result.field) }} must be a number between ${{ min: result.min }} and ${{ max: result.max }}.`;
}

function RsiBudgetEditorForm(props: {
  budget: RsiBudgetConfig;
  canUpdateBudget: boolean;
  saving: boolean;
  onSave: (patch: Omit<NukoRsiUpdateBudgetInput, "threadId">) => Promise<boolean>;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<RsiBudgetDraft>(() => createBudgetDraft(props.budget));
  const validation = validateRsiBudgetDraft(draft);
  const dirty = isBudgetDraftDirty(draft, props.budget);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!props.canUpdateBudget || props.saving || !dirty || !validation.ok) return;
    void props.onSave(validation.value);
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="flex flex-col gap-3.5 rounded-xl border border-border/55 bg-foreground/[0.02] p-3.5 dark:bg-white/[0.025]"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h4 className="text-xs font-semibold text-foreground">
            <T>Protected controls & budgets</T>
          </h4>
          <p className="text-2xs text-muted-foreground">
            <T>
              Owner-controlled safety limits. The Bot cannot raise its own budgets or bypass these
              caps.
            </T>
          </p>
        </div>
        {!props.canUpdateBudget ? (
          <Badge size="sm" variant="secondary">
            <T>Read-only</T>
          </Badge>
        ) : null}
      </div>

      <div className="grid gap-2.5 sm:grid-cols-2">
        <label className="flex items-start justify-between gap-3 rounded-lg border border-border/45 bg-background/50 p-2.5">
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-xs font-medium text-foreground">
              <T>Autonomous RSI</T>
            </span>
            <span className="text-2xs text-muted-foreground">
              <T>Allow background experiments, dreaming, and auto-safe improvements.</T>
            </span>
          </span>
          <Switch
            size="sm"
            checked={draft.autonomousEnabled}
            disabled={!props.canUpdateBudget || props.saving}
            onCheckedChange={(checked) =>
              setDraft((current) => ({ ...current, autonomousEnabled: checked }))
            }
          />
        </label>

        <label className="flex items-start justify-between gap-3 rounded-lg border border-border/45 bg-background/50 p-2.5">
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-xs font-medium text-foreground">
              <T>Auto-apply memory & knowledge</T>
            </span>
            <span className="text-2xs text-muted-foreground">
              <T>Apply verified low-risk memory and knowledge updates without waiting.</T>
            </span>
          </span>
          <Switch
            size="sm"
            checked={draft.autoApplyMemoryKnowledge}
            disabled={!props.canUpdateBudget || props.saving}
            onCheckedChange={(checked) =>
              setDraft((current) => ({ ...current, autoApplyMemoryKnowledge: checked }))
            }
          />
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="flex flex-col gap-1">
          <Label htmlFor="rsi-daily-token-budget">
            <T>Daily token budget</T>
          </Label>
          <Input
            id="rsi-daily-token-budget"
            size="compact"
            font="mono"
            type="number"
            min={10_000}
            max={50_000_000}
            step={10_000}
            disabled={!props.canUpdateBudget || props.saving}
            value={draft.dailyTokenBudget}
            onChange={(event) =>
              setDraft((current) => ({ ...current, dailyTokenBudget: event.target.value }))
            }
          />
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor="rsi-daily-usd-budget">
            <T>Daily USD budget</T>
          </Label>
          <Input
            id="rsi-daily-usd-budget"
            size="compact"
            font="mono"
            type="number"
            min={0.05}
            max={500}
            step={0.25}
            disabled={!props.canUpdateBudget || props.saving}
            value={draft.dailyUsdBudget}
            onChange={(event) =>
              setDraft((current) => ({ ...current, dailyUsdBudget: event.target.value }))
            }
          />
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor="rsi-max-experiments">
            <T>Max concurrent experiments</T>
          </Label>
          <Input
            id="rsi-max-experiments"
            size="compact"
            font="mono"
            type="number"
            min={1}
            max={10}
            step={1}
            disabled={!props.canUpdateBudget || props.saving}
            value={draft.maxConcurrentExperiments}
            onChange={(event) =>
              setDraft((current) => ({ ...current, maxConcurrentExperiments: event.target.value }))
            }
          />
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor="rsi-max-adoptions">
            <T>Max daily adoptions</T>
          </Label>
          <Input
            id="rsi-max-adoptions"
            size="compact"
            font="mono"
            type="number"
            min={1}
            max={50}
            step={1}
            disabled={!props.canUpdateBudget || props.saving}
            value={draft.maxDailyAdoptions}
            onChange={(event) =>
              setDraft((current) => ({ ...current, maxDailyAdoptions: event.target.value }))
            }
          />
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor="rsi-max-recursion">
            <T>Max recursion depth</T>
          </Label>
          <Input
            id="rsi-max-recursion"
            size="compact"
            font="mono"
            type="number"
            min={1}
            max={12}
            step={1}
            disabled={!props.canUpdateBudget || props.saving}
            value={draft.maxRecursionDepth}
            onChange={(event) =>
              setDraft((current) => ({ ...current, maxRecursionDepth: event.target.value }))
            }
          />
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor="rsi-max-ping-pong">
            <T>Max Bot ping-pong / hr</T>
          </Label>
          <Input
            id="rsi-max-ping-pong"
            size="compact"
            font="mono"
            type="number"
            min={2}
            max={60}
            step={1}
            disabled={!props.canUpdateBudget || props.saving}
            value={draft.maxBotPingPongPerHour}
            onChange={(event) =>
              setDraft((current) => ({ ...current, maxBotPingPongPerHour: event.target.value }))
            }
          />
        </div>
      </div>

      {!validation.ok ? (
        <p role="alert" className="text-2xs text-destructive-foreground">
          {budgetErrorMessage(validation, gt)}
        </p>
      ) : null}

      <div className="flex items-center justify-between gap-2 border-t border-border/45 pt-2.5">
        <span className="text-2xs text-muted-foreground">
          <T>
            Updated <RelativeTime timestamp={props.budget.updatedAt} />
          </T>
        </span>
        <div className="flex items-center gap-2">
          {dirty ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={props.saving}
              onClick={() => setDraft(createBudgetDraft(props.budget))}
            >
              <T>Reset</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            type="submit"
            disabled={!props.canUpdateBudget || !dirty || !validation.ok || props.saving}
          >
            {props.saving ? <T>Saving...</T> : <T>Save controls</T>}
          </Button>
        </div>
      </div>
    </form>
  );
}

function triggerKindLabel(kind: RsiTelemetryTriggerKind, gt: GT): string {
  switch (kind) {
    case "user":
      return gt`Interactive user`;
    case "wake":
      return gt`Wake notification`;
    case "heartbeat":
      return gt`Heartbeat`;
    case "routine":
      return gt`Routine`;
    case "dream":
      return gt`Dream`;
    case "compaction":
      return gt`Compaction flush`;
    case "worker":
      return gt`Worker`;
    case "rsi_experiment":
      return gt`RSI experiment`;
    case "rsi_verifier":
      return gt`RSI verifier`;
    case "other":
      return gt`Other`;
  }
}

function avoidedWorkKindLabel(kind: RsiAvoidedWorkKind, gt: GT): string {
  switch (kind) {
    case "heartbeat_skip":
      return gt`Heartbeat skipped`;
    case "voice_skip":
      return gt`Voice check skipped`;
    case "dream_skip":
      return gt`Dream skipped`;
    case "wake_coalesced":
      return gt`Wake coalesced`;
    case "wake_superseded":
      return gt`Wake superseded`;
    case "routine_dedup":
      return gt`Routine wake deduped`;
    case "recall_dedup":
      return gt`Recall lines deduped`;
    case "skills_note_dedup":
      return gt`Skills note deduped`;
    case "graphiti_dedup":
      return gt`Graphiti save deduped`;
    case "recipe_unchanged":
      return gt`Recipe unchanged`;
  }
}

function recipeStatusVariant(
  status: RsiRecipeStatus,
): "success" | "info" | "warning" | "error" | "secondary" {
  switch (status) {
    case "adopted":
      return "success";
    case "tested":
      return "info";
    case "draft":
      return "secondary";
    case "rolled_back":
      return "warning";
    case "invalidated":
      return "error";
  }
}

function recipeStatusLabel(status: RsiRecipeStatus, gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "draft":
      return gt`Draft`;
    case "tested":
      return gt`Tested`;
    case "adopted":
      return gt`Adopted`;
    case "rolled_back":
      return gt`Rolled back`;
    case "invalidated":
      return gt`Invalidated`;
  }
}

function DailyEfficiencyChart(props: {
  readonly points: ReadonlyArray<RsiTelemetryDailyPoint>;
  readonly locale: string;
}) {
  const { points, locale } = props;
  if (points.length === 0) return null;
  const maxUsd = Math.max(0.01, ...points.map((p) => p.usdCost + p.cacheSavingsUsd));
  const width = 520;
  const height = 112;
  const padX = 24;
  const padY = 14;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;
  const slotW = innerW / Math.max(1, points.length);
  const barW = Math.min(28, Math.max(8, slotW * 0.45));
  const measuredCachePoints = points
    .map((p, idx) =>
      p.cacheHitRate === undefined
        ? null
        : {
            day: p.day,
            cx: padX + idx * slotW + slotW / 2,
            cy: padY + innerH * (1 - Math.min(1, Math.max(0, p.cacheHitRate))),
          },
    )
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  const cacheLinePoints = measuredCachePoints
    .map((p) => `${p.cx.toFixed(1)},${p.cy.toFixed(1)}`)
    .join(" ");

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] p-3.5 dark:bg-white/[0.025]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-foreground">
          <T>Daily spend vs cache hit rate</T>
        </h4>
        <div className="flex items-center gap-3 text-2xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-2 rounded-xs bg-info" />
            <T>Spend (USD)</T>
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-2 rounded-xs bg-success opacity-75" />
            <T>Cache discount</T>
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="h-0.5 w-3 bg-warning" />
            <T>Cache hit %</T>
          </span>
        </div>
      </div>
      <svg
        aria-hidden="true"
        viewBox={`0 0 ${width} ${height + 18}`}
        className="h-32 w-full overflow-visible"
      >
        <line
          x1={padX}
          y1={padY + innerH}
          x2={width - padX}
          y2={padY + innerH}
          stroke="var(--border)"
          strokeWidth="1"
        />
        {points.map((point, idx) => {
          const cx = padX + idx * slotW + slotW / 2;
          const spendH = (point.usdCost / maxUsd) * innerH;
          const saveH = (point.cacheSavingsUsd / maxUsd) * innerH;
          return (
            <g key={point.day}>
              <rect
                x={cx - barW / 2}
                y={padY + innerH - spendH}
                width={barW}
                height={Math.max(1, spendH)}
                rx="2"
                fill="var(--info)"
                fillOpacity={0.85}
              />
              {saveH > 0.5 ? (
                <rect
                  x={cx - barW / 2}
                  y={padY + innerH - spendH - saveH}
                  width={barW}
                  height={saveH}
                  rx="2"
                  fill="var(--success)"
                  fillOpacity={0.65}
                />
              ) : null}
              <text
                x={cx}
                y={height + 12}
                textAnchor="middle"
                fill="var(--muted-foreground)"
                className="text-3xs tabular-nums"
              >
                {point.day.slice(5)}
              </text>
            </g>
          );
        })}
        {measuredCachePoints.length > 1 ? (
          <polyline
            fill="none"
            points={cacheLinePoints}
            stroke="var(--warning)"
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ) : null}
        {measuredCachePoints.map((point) => (
          <circle
            key={`${point.day}-dot`}
            cx={point.cx}
            cy={point.cy}
            r="3"
            fill="var(--warning)"
            stroke="var(--background)"
            strokeWidth="1"
          />
        ))}
      </svg>
      <div className="overflow-x-auto border-t border-border/45 pt-2">
        <table className="w-full text-left text-2xs">
          <caption className="sr-only">
            <T>Daily spend and prompt cache hit trend</T>
          </caption>
          <thead>
            <tr className="border-b border-border/45 text-muted-foreground">
              <th scope="col" className="pb-1 pr-2 font-medium">
                <T>Day</T>
              </th>
              <th scope="col" className="px-1.5 pb-1 text-right font-medium">
                <T>Spend</T>
              </th>
              <th scope="col" className="px-1.5 pb-1 text-right font-medium">
                <T>Cache discount</T>
              </th>
              <th scope="col" className="px-1.5 pb-1 text-right font-medium">
                <T>Cache hit</T>
              </th>
              <th scope="col" className="pb-1 pl-1.5 text-right font-medium">
                <T>Avoided</T>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/30 tabular-nums">
            {points.map((point) => (
              <tr key={point.day}>
                <th scope="row" className="py-1 pr-2 font-mono font-normal text-foreground">
                  {point.day}
                </th>
                <td className="px-1.5 py-1 text-right text-foreground">
                  {formatUsd(point.usdCost, locale)}
                </td>
                <td className="px-1.5 py-1 text-right text-success-foreground">
                  {formatUsd(point.cacheSavingsUsd, locale)}
                </td>
                <td className="px-1.5 py-1 text-right text-muted-foreground">
                  {formatRsiPercent(point.cacheHitRate)}
                </td>
                <td className="py-1 pl-1.5 text-right text-muted-foreground">
                  {formatCount(point.avoidedCount, locale)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CostsPanel(props: {
  snapshot: RsiBotSnapshot;
  actions: RsiActions;
  permissions: RsiPermissions;
  environmentId?: EnvironmentId | undefined;
  onOpenUsageReview?: (() => void) | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const { snapshot, actions, permissions, environmentId } = props;
  const { telemetry } = snapshot;
  const shares = buildRsiTelemetryShares(telemetry.byCategory);
  const efficiency = summarizeRsiEfficiency(snapshot);
  const byTrigger = telemetry.byTrigger ?? [];
  const byModel = telemetry.byModel ?? [];
  const dailyTrend = telemetry.dailyTrend ?? [];
  const avoidedWork = telemetry.avoidedWork;
  const recipes = snapshot.recipes ?? [];

  const fleetQuery = useEnvironmentQuery(
    environmentId === undefined ? null : rsiEnvironment.fleetOverview({ environmentId, input: {} }),
    m,
  );
  const fleetRefresh = fleetQuery.refresh;
  const lastFleetRefreshSnapshotRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refreshes the mounted fleet overview RPC atom when a newer live RSI snapshot arrives.
  useEffect(() => {
    if (environmentId === undefined) return;
    if (
      lastFleetRefreshSnapshotRef.current !== null &&
      lastFleetRefreshSnapshotRef.current !== snapshot.generatedAt
    ) {
      fleetRefresh();
    }
    lastFleetRefreshSnapshotRef.current = snapshot.generatedAt;
  }, [environmentId, snapshot.generatedAt, fleetRefresh]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Holds a 15s polling timer while the Costs panel is mounted so fleet telemetry stays fresh.
  useEffect(() => {
    if (environmentId === undefined) return;
    const timer = window.setInterval(() => {
      fleetRefresh();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [environmentId, fleetRefresh]);
  const fleetBots = fleetQuery.data?.bots ?? [];

  return (
    <div className="flex flex-col gap-5">
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <KpiCard
          label={gt`24h spend`}
          value={formatUsd(telemetry.todayUsdCost, locale)}
          detail={gt`${{ tokens: formatTokens(telemetry.todayTokens, locale) }} tokens`}
        />
        <KpiCard
          label={gt`7d spend`}
          value={formatUsd(telemetry.totalUsdCost, locale)}
          detail={gt`${{ tokens: formatTokens(telemetry.totalTokens, locale) }} tokens`}
        />
        <KpiCard
          label={gt`Cache hit rate`}
          value={formatRsiPercent(efficiency.cacheHitRate)}
          detail={gt`${{ cached: formatTokens(efficiency.cachedTokens, locale) }} cached · ${{ created: formatTokens(efficiency.cacheCreationTokens, locale) }} write`}
          valueToneClass={
            efficiency.cacheHitRate !== null && efficiency.cacheHitRate >= 0.75
              ? "text-success-foreground"
              : efficiency.cacheHitRate !== null && efficiency.cacheHitRate < 0.55
                ? "text-warning-foreground"
                : undefined
          }
        />
        <KpiCard
          label={gt`Cache billing savings`}
          value={formatUsd(efficiency.cacheSavingsUsd, locale)}
          detail={gt`Provider prompt-cache discount`}
          valueToneClass={efficiency.cacheSavingsUsd > 0 ? "text-success-foreground" : undefined}
        />
      </div>

      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <KpiCard
          label={gt`Avoided work`}
          value={formatCount(efficiency.avoidedWorkCount, locale)}
          detail={gt`${{ measured: formatTokens(efficiency.measuredTokensSaved, locale) }} measured · ${{ est: formatTokens(efficiency.estimatedTokensSaved, locale) }} est.`}
          valueToneClass={efficiency.avoidedWorkCount > 0 ? "text-success-foreground" : undefined}
        />
        <KpiCard
          label={gt`Est. avoided spend`}
          value={formatUsd(efficiency.estimatedUsdSaved, locale)}
          detail={gt`Skipped runs & deduped wakes`}
        />
        <KpiCard
          label={gt`Tool error rate`}
          value={formatRsiPercent(telemetry.toolErrorRate)}
          detail={gt`${{ turns: formatCount(telemetry.totalTurns, locale) }} turns · ${{ stalls: telemetry.stallCount }} stalls · ${{ compactions: telemetry.compactionCount }} compact`}
        />
        <KpiCard
          label={gt`Active recipes`}
          value={formatCount(efficiency.activeRecipesCount, locale)}
          detail={gt`${{ unchanged: formatCount(efficiency.recipeUnchangedCount, locale) }} unchanged skips · ${{ total: efficiency.totalRecipesCount }} total`}
        />
      </div>

      <DailyEfficiencyChart points={dailyTrend} locale={locale} />

      {avoidedWork !== undefined && avoidedWork.byKind.length > 0 ? (
        <div className="flex flex-col gap-2.5 rounded-xl border border-border/55 bg-foreground/[0.02] p-3.5 dark:bg-white/[0.025]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-xs font-semibold text-foreground">
              <T>Avoided work breakdown</T>
            </h4>
            <span className="text-2xs text-muted-foreground">
              <T>Measured token cuts separated from estimated skipped-turn savings</T>
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {avoidedWork.byKind.map((entry) => {
              const isMeasured = entry.measuredTokensSaved > 0;
              return (
                <div
                  key={entry.kind}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/45 bg-background/50 px-2.5 py-2 text-2xs"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate font-medium text-foreground">
                      {avoidedWorkKindLabel(entry.kind, gt)}
                    </span>
                    <span className="text-3xs text-muted-foreground tabular-nums">
                      {isMeasured
                        ? gt`${{ tokens: formatTokens(entry.measuredTokensSaved, locale) }} measured tokens`
                        : gt`~${{ tokens: formatTokens(entry.estimatedTokensSaved, locale) }} est. · ${{ usd: formatUsd(entry.estimatedUsdSaved, locale) }}`}
                    </span>
                  </div>
                  <Badge size="sm" variant={isMeasured ? "success" : "info"}>
                    {`${formatCount(entry.count, locale)}×`}
                  </Badge>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-3 rounded-xl border border-border/55 bg-foreground/[0.02] p-3.5 dark:bg-white/[0.025]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-xs font-semibold text-foreground">
            <T>Spend by category</T>
          </h4>
          <span className="text-2xs text-muted-foreground tabular-nums">
            {gt`Last ${{ hours: telemetry.windowHours }}h`}
          </span>
        </div>

        <div
          aria-label={gt`Category token spend proportion`}
          className="flex h-3 w-full overflow-hidden rounded-full bg-border/50"
        >
          {shares.totalTokens === 0
            ? null
            : shares.rows
                .filter((row) => row.totalTokens > 0)
                .map((row) => (
                  <div
                    key={row.category}
                    className={cn(
                      "h-full transition-all",
                      TELEMETRY_CATEGORY_BAR_CLASS[row.category],
                    )}
                    style={{ width: `${Math.max(1, row.tokenShare * 100)}%` }}
                  />
                ))}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="border-b border-border/45 text-2xs text-muted-foreground">
              <tr>
                <th className="py-1.5 pr-3 font-medium">
                  <T>Category</T>
                </th>
                <th className="px-2 py-1.5 text-right font-medium">
                  <T>Turns</T>
                </th>
                <th className="px-2 py-1.5 text-right font-medium">
                  <T>Tokens</T>
                </th>
                <th className="px-2 py-1.5 text-right font-medium">
                  <T>Share</T>
                </th>
                <th className="px-2 py-1.5 text-right font-medium">
                  <T>USD</T>
                </th>
                <th className="py-1.5 pl-2 text-right font-medium">
                  <T>Errors</T>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/35 tabular-nums">
              {shares.rows.map((row) => (
                <tr key={row.category}>
                  <td className="py-1.5 pr-3">
                    <span className="inline-flex items-center gap-2 font-medium text-foreground">
                      <span
                        aria-hidden
                        className={cn(
                          "size-2 rounded-full",
                          TELEMETRY_CATEGORY_BAR_CLASS[row.category],
                        )}
                      />
                      {rsiTelemetryCategoryLabel(row.category, gt)}
                    </span>
                  </td>
                  <td className="px-2 py-1.5 text-right text-muted-foreground">
                    {formatCount(row.turns, locale)}
                  </td>
                  <td className="px-2 py-1.5 text-right text-foreground">
                    {formatTokens(row.totalTokens, locale)}
                  </td>
                  <td className="px-2 py-1.5 text-right text-muted-foreground">
                    {formatRsiPercent(row.tokenShare)}
                  </td>
                  <td className="px-2 py-1.5 text-right text-foreground">
                    {formatUsd(row.usdCost, locale)}
                  </td>
                  <td className="py-1.5 pl-2 text-right text-muted-foreground">
                    {formatCount(row.toolErrors, locale)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {byTrigger.length > 0 || byModel.length > 0 ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {byTrigger.length > 0 ? (
            <div className="flex flex-col gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] p-3.5 dark:bg-white/[0.025]">
              <h4 className="text-xs font-semibold text-foreground">
                <T>Trigger attribution</T>
              </h4>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-2xs">
                  <thead className="border-b border-border/45 text-muted-foreground">
                    <tr>
                      <th className="py-1 pr-2 font-medium">
                        <T>Trigger</T>
                      </th>
                      <th className="px-1.5 py-1 text-right font-medium">
                        <T>Turns</T>
                      </th>
                      <th className="px-1.5 py-1 text-right font-medium">
                        <T>Cache %</T>
                      </th>
                      <th className="py-1 pl-1.5 text-right font-medium">
                        <T>USD</T>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/35 tabular-nums">
                    {byTrigger.map((row) => {
                      const hit =
                        row.cacheHitRate !== undefined
                          ? row.cacheHitRate
                          : row.cachedTokens > 0 && row.inputTokens > 0
                            ? Math.min(1, row.cachedTokens / row.inputTokens)
                            : null;
                      return (
                        <tr key={row.triggerKind}>
                          <td className="py-1.5 pr-2 font-medium text-foreground">
                            {triggerKindLabel(row.triggerKind, gt)}
                          </td>
                          <td className="px-1.5 py-1.5 text-right text-muted-foreground">
                            {formatCount(row.turns, locale)}
                          </td>
                          <td className="px-1.5 py-1.5 text-right text-muted-foreground">
                            {formatRsiPercent(hit)}
                          </td>
                          <td className="py-1.5 pl-1.5 text-right font-medium text-foreground">
                            {formatUsd(row.usdCost, locale)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {byModel.length > 0 ? (
            <div className="flex flex-col gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] p-3.5 dark:bg-white/[0.025]">
              <h4 className="text-xs font-semibold text-foreground">
                <T>Spend by model</T>
              </h4>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-2xs">
                  <thead className="border-b border-border/45 text-muted-foreground">
                    <tr>
                      <th className="py-1 pr-2 font-medium">
                        <T>Model</T>
                      </th>
                      <th className="px-1.5 py-1 text-right font-medium">
                        <T>Turns</T>
                      </th>
                      <th className="px-1.5 py-1 text-right font-medium">
                        <T>Cache %</T>
                      </th>
                      <th className="py-1 pl-1.5 text-right font-medium">
                        <T>USD</T>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/35 tabular-nums">
                    {byModel.map((row) => {
                      const hit =
                        row.cacheHitRate !== undefined
                          ? row.cacheHitRate
                          : row.cachedTokens > 0 && row.inputTokens > 0
                            ? Math.min(1, row.cachedTokens / row.inputTokens)
                            : null;
                      return (
                        <tr key={row.model}>
                          <td className="max-w-[11rem] truncate py-1.5 pr-2 font-mono text-foreground">
                            {row.model}
                          </td>
                          <td className="px-1.5 py-1.5 text-right text-muted-foreground">
                            {formatCount(row.turns, locale)}
                          </td>
                          <td className="px-1.5 py-1.5 text-right text-muted-foreground">
                            {formatRsiPercent(hit)}
                          </td>
                          <td className="py-1.5 pl-1.5 text-right font-medium text-foreground">
                            {formatUsd(row.usdCost, locale)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {recipes.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] p-3.5 dark:bg-white/[0.025]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-xs font-semibold text-foreground">
              <T>Deterministic recipes</T>
            </h4>
            <span className="text-2xs text-muted-foreground tabular-nums">
              {gt`${{ count: efficiency.activeRecipesCount }} adopted · ${{ total: efficiency.totalRecipesCount }} total`}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-2xs">
              <thead className="border-b border-border/45 text-muted-foreground">
                <tr>
                  <th className="py-1 pr-2 font-medium">
                    <T>Recipe</T>
                  </th>
                  <th className="px-1.5 py-1 font-medium">
                    <T>Status</T>
                  </th>
                  <th className="px-1.5 py-1 text-right font-medium">
                    <T>Ver.</T>
                  </th>
                  <th className="px-1.5 py-1 text-right font-medium">
                    <T>Runs</T>
                  </th>
                  <th className="px-1.5 py-1 text-right font-medium">
                    <T>Unchanged</T>
                  </th>
                  <th className="py-1 pl-1.5 text-right font-medium">
                    <T>Tokens saved</T>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/35 tabular-nums">
                {recipes.map((recipe) => (
                  <tr key={recipe.id}>
                    <td className="py-1.5 pr-2">
                      <div className="flex flex-col">
                        <span className="font-medium text-foreground">{recipe.name}</span>
                        <span className="max-w-xs truncate text-3xs text-muted-foreground">
                          {recipe.description}
                        </span>
                      </div>
                    </td>
                    <td className="px-1.5 py-1.5">
                      <Badge size="sm" variant={recipeStatusVariant(recipe.status)}>
                        {recipeStatusLabel(recipe.status, gt)}
                      </Badge>
                    </td>
                    <td className="px-1.5 py-1.5 text-right font-mono text-muted-foreground">
                      {`v${recipe.version}`}
                    </td>
                    <td className="px-1.5 py-1.5 text-right text-muted-foreground">
                      {formatCount(recipe.runCount, locale)}
                    </td>
                    <td className="px-1.5 py-1.5 text-right text-success-foreground">
                      {formatCount(recipe.unchangedCount, locale)}
                    </td>
                    <td className="py-1.5 pl-1.5 text-right font-medium text-foreground">
                      {formatTokens(recipe.estimatedTokensSaved, locale)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {fleetBots.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] p-3.5 dark:bg-white/[0.025]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-xs font-semibold text-foreground">
              <T>Fleet efficiency overview</T>
            </h4>
            <span className="text-2xs text-muted-foreground tabular-nums">
              {gt`${{ count: fleetBots.length }} bot(s)`}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-2xs">
              <thead className="border-b border-border/45 text-muted-foreground">
                <tr>
                  <th className="py-1 pr-2 font-medium">
                    <T>Bot</T>
                  </th>
                  <th className="px-1.5 py-1 text-right font-medium">
                    <T>24h USD</T>
                  </th>
                  <th className="px-1.5 py-1 text-right font-medium">
                    <T>Cache %</T>
                  </th>
                  <th className="px-1.5 py-1 text-right font-medium">
                    <T>Cache saved</T>
                  </th>
                  <th className="px-1.5 py-1 text-right font-medium">
                    <T>Avoided</T>
                  </th>
                  <th className="py-1 pl-1.5 text-right font-medium">
                    <T>Recipes</T>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/35 tabular-nums">
                {fleetBots.map((bot) => (
                  <tr
                    key={bot.botThreadId}
                    className={
                      bot.botThreadId === snapshot.botThreadId ? "bg-foreground/[0.03]" : undefined
                    }
                  >
                    <td className="max-w-[10rem] truncate py-1.5 pr-2 font-mono text-foreground">
                      {bot.botThreadId}
                    </td>
                    <td className="px-1.5 py-1.5 text-right text-foreground">
                      {formatUsd(bot.todayUsdCost, locale)}
                    </td>
                    <td className="px-1.5 py-1.5 text-right text-muted-foreground">
                      {formatRsiPercent(bot.cacheHitRate ?? null)}
                    </td>
                    <td className="px-1.5 py-1.5 text-right text-success-foreground">
                      {formatUsd(bot.cacheSavingsUsd ?? 0, locale)}
                    </td>
                    <td className="px-1.5 py-1.5 text-right text-muted-foreground">
                      {formatCount(bot.avoidedWorkCount ?? 0, locale)}
                    </td>
                    <td className="py-1.5 pl-1.5 text-right text-muted-foreground">
                      {formatCount(bot.activeRecipesCount ?? 0, locale)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      <RsiBudgetEditorForm
        key={snapshot.budget.updatedAt}
        budget={snapshot.budget}
        canUpdateBudget={permissions.canUpdateBudget}
        saving={actions.savingBudget}
        onSave={actions.updateBudget}
      />
    </div>
  );
}

/**
 * Wide RSI Observatory modal for deep inspection of hill-climbing trajectory, dreaming runs,
 * knowledge ledger, policy checkpoints, improvement verification, and protected budget controls.
 */
export function NukoBotRsiObservatory(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeTab: RsiObservatoryTab;
  onActiveTabChange: (tab: RsiObservatoryTab) => void;
  botName: string;
  snapshot: RsiBotSnapshot | null;
  actions: RsiActions;
  permissions: RsiPermissions;
  environmentId?: EnvironmentId | undefined;
  onOpenUsageReview?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { snapshot } = props;
  const badges = summarizeRsiSnapshot(snapshot);

  const tabs: ReadonlyArray<{
    value: RsiObservatoryTab;
    label: string;
    icon: React.ReactNode;
    badge?: number;
  }> = [
    {
      value: "overview",
      label: gt`Overview & Hill-Climbing`,
      icon: <GaugeIcon aria-hidden className="size-3.5" />,
    },
    {
      value: "dreaming",
      label: gt`Dreaming & Weaknesses`,
      icon: <MoonIcon aria-hidden className="size-3.5" />,
      ...(badges.openWeaknesses > 0 ? { badge: badges.openWeaknesses } : {}),
    },
    {
      value: "knowledge",
      label: gt`Memory & Knowledge`,
      icon: <BookOpenIcon aria-hidden className="size-3.5" />,
      ...(badges.activeKnowledge > 0 ? { badge: badges.activeKnowledge } : {}),
    },
    {
      value: "improvements",
      label: gt`Improvements Ledger`,
      icon: <FlaskConicalIcon aria-hidden className="size-3.5" />,
      ...(badges.awaitingApproval > 0 ? { badge: badges.awaitingApproval } : {}),
    },
    {
      value: "costs",
      label: gt`Costs & Controls`,
      icon: <SlidersHorizontalIcon aria-hidden className="size-3.5" />,
    },
  ];

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="flex max-h-[85vh] w-[min(64rem,calc(100vw-2rem))] max-w-5xl flex-col overflow-hidden">
        <DialogHeader className="shrink-0">
          <div className="flex flex-wrap items-center gap-2 pr-8">
            <DialogTitle>
              <T>
                <Var>{props.botName}</Var> RSI Observatory
              </T>
            </DialogTitle>
            {snapshot !== null ? (
              <Badge
                size="sm"
                variant={snapshot.budget.autonomousEnabled ? "success" : "secondary"}
              >
                {snapshot.budget.autonomousEnabled ? gt`Autonomous on` : gt`Autonomous paused`}
              </Badge>
            ) : null}
            {props.onOpenUsageReview !== undefined ? (
              <Button
                size="xs"
                variant="outline"
                className="ml-auto"
                onClick={props.onOpenUsageReview}
              >
                <T>Review my usage</T>
              </Button>
            ) : null}
          </div>
          <DialogDescription>
            <T>
              Live evaluation trajectory, dream consolidation, knowledge provenance, improvement
              verification, and protected safety budgets.
            </T>
          </DialogDescription>
        </DialogHeader>

        {snapshot === null ? (
          <div className="flex flex-1 items-center justify-center border-t border-border/55 p-8 text-xs text-muted-foreground">
            <AlertTriangleIcon aria-hidden className="mr-2 size-4 text-icon-muted" />
            <T>Waiting for live RSI telemetry from this Bot.</T>
          </div>
        ) : (
          <Tabs.Root
            value={props.activeTab}
            onValueChange={(value: RsiObservatoryTab) => props.onActiveTabChange(value)}
            className="flex min-h-0 flex-1 flex-col"
          >
            <Tabs.List
              aria-label={gt`RSI Observatory sections`}
              className="flex shrink-0 items-center gap-1 overflow-x-auto border-y border-border/55 px-6 py-2"
            >
              {tabs.map((tab) => (
                <Tabs.Tab
                  key={tab.value}
                  value={tab.value}
                  className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium whitespace-nowrap text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-active:bg-input/75 data-active:text-foreground"
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {tab.badge !== undefined ? (
                    <span className="rounded-full bg-foreground/[0.08] px-1.5 text-3xs tabular-nums dark:bg-white/[0.12]">
                      {tab.badge}
                    </span>
                  ) : null}
                </Tabs.Tab>
              ))}
            </Tabs.List>

            <ScrollArea scrollFade className="min-h-0 flex-1">
              <div className="p-6">
                <Tabs.Panel value="overview">
                  <OverviewPanel
                    snapshot={snapshot}
                    actions={props.actions}
                    permissions={props.permissions}
                  />
                </Tabs.Panel>
                <Tabs.Panel value="dreaming">
                  <DreamingPanel
                    snapshot={snapshot}
                    actions={props.actions}
                    permissions={props.permissions}
                  />
                </Tabs.Panel>
                <Tabs.Panel value="knowledge">
                  <KnowledgePanel
                    snapshot={snapshot}
                    actions={props.actions}
                    permissions={props.permissions}
                  />
                </Tabs.Panel>
                <Tabs.Panel value="improvements">
                  <ImprovementsPanel
                    snapshot={snapshot}
                    actions={props.actions}
                    permissions={props.permissions}
                  />
                </Tabs.Panel>
                <Tabs.Panel value="costs">
                  <CostsPanel
                    snapshot={snapshot}
                    actions={props.actions}
                    permissions={props.permissions}
                    environmentId={props.environmentId}
                  />
                </Tabs.Panel>
              </div>
            </ScrollArea>
          </Tabs.Root>
        )}
      </DialogPopup>
    </Dialog>
  );
}
