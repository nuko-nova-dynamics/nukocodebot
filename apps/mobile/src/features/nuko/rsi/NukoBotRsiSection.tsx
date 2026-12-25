import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  canRollbackRsiImprovement,
  formatRsiDelta,
  formatRsiPercent,
  isRsiAwaitingOwnerDecision,
  summarizeRsiBehaviorRules,
  summarizeRsiEfficiency,
  summarizeRsiSnapshot,
} from "@t3tools/client-runtime/nuko/rsi";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  RsiDomain,
  RsiDreamReport,
  RsiImprovement,
  RsiKnowledgeEntry,
  RsiKnowledgeScope,
  RsiKnowledgeSourceType,
  RsiKnowledgeStatus,
  RsiRiskTier,
  RsiStage,
  RsiVerifierVerdict,
  RsiWeakness,
  RsiWeaknessSource,
} from "@t3tools/contracts/nuko/rsi";
import { getMessages, msg, T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../../components/RelativeTime";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListSection } from "../../../components/ui/ListSection";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { cn } from "../../../lib/cn";
import { useEnvironmentQuery } from "../../../state/query";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useAnswerGuard } from "../useAnswerGuard";
import { NukoUsageReviewSheet } from "./NukoUsageReviewSheet";
import { rsiEnvironment } from "./state";

export type GtTranslator = ReturnType<typeof useGT>;
export type BadgeTone = "neutral" | "info" | "positive" | "warning" | "danger";

const BADGE_CLASSES: Record<BadgeTone, readonly [string, string]> = {
  neutral: ["border border-border bg-subtle", "text-foreground-muted"],
  info: ["bg-update", "text-update-foreground"],
  positive: ["bg-adaptive-emerald-500-a12-a16", "text-adaptive-emerald-700-300"],
  warning: ["bg-warning", "text-warning-foreground"],
  danger: ["bg-danger", "text-danger-foreground"],
};

export function Badge(props: { readonly label: string; readonly tone?: BadgeTone }) {
  const [containerClass, textClass] = BADGE_CLASSES[props.tone ?? "neutral"];
  return (
    <View className={cn("rounded-full px-2 py-0.5", containerClass)}>
      <Text textRole="caption" className={cn("font-t3-medium", textClass)} numberOfLines={1}>
        {props.label}
      </Text>
    </View>
  );
}

export function alertOnFailure(title: string, result: AtomCommandResult<unknown, unknown>): void {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  void getMessages().then((m) =>
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("An error occurred."))),
  );
}

function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

export function deltaTone(delta: number | null | undefined): BadgeTone {
  if (
    delta === null ||
    delta === undefined ||
    !Number.isFinite(delta) ||
    Math.round(delta * 1000) === 0
  ) {
    return "neutral";
  }
  return delta > 0 ? "positive" : "danger";
}

export function domainLabel(domain: RsiDomain, gt: GtTranslator): string {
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
      return gt`Meta RSI`;
  }
}

export function stageLabel(stage: RsiStage, gt: GtTranslator): string {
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
      return gt`Rolled back`;
  }
}

export function stageTone(stage: RsiStage): BadgeTone {
  switch (stage) {
    case "adopted":
      return "positive";
    case "verified":
    case "evaluated":
    case "experimenting":
    case "hypothesized":
      return "info";
    case "rolled_back":
      return "warning";
    case "rejected":
      return "danger";
    case "observed":
    case "reflected":
    case "prioritized":
      return "neutral";
  }
}

export function riskTierLabel(tier: RsiRiskTier, gt: GtTranslator): string {
  switch (tier) {
    case "auto_safe":
      return gt`Auto safe`;
    case "guarded":
      return gt`Guarded`;
    case "protected_control":
      return gt`Protected`;
  }
}

export function riskTierTone(tier: RsiRiskTier): BadgeTone {
  switch (tier) {
    case "protected_control":
      return "danger";
    case "guarded":
      return "warning";
    case "auto_safe":
      return "neutral";
  }
}

export function verifierVerdictLabel(verdict: RsiVerifierVerdict, gt: GtTranslator): string {
  switch (verdict) {
    case "approved":
      return gt`Verifier approved`;
    case "rejected":
      return gt`Verifier rejected`;
    case "pending":
      return gt`Verifier pending`;
  }
}

export function verifierVerdictTone(verdict: RsiVerifierVerdict): BadgeTone {
  switch (verdict) {
    case "approved":
      return "positive";
    case "rejected":
      return "danger";
    case "pending":
      return "neutral";
  }
}

function weaknessSourceLabel(source: RsiWeaknessSource, gt: GtTranslator): string {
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

function dreamStatusLabel(status: RsiDreamReport["status"], gt: GtTranslator): string {
  switch (status) {
    case "completed":
      return gt`Completed`;
    case "skipped":
      return gt`Skipped`;
    case "failed":
      return gt`Failed`;
  }
}

function dreamStatusTone(status: RsiDreamReport["status"]): BadgeTone {
  switch (status) {
    case "completed":
      return "positive";
    case "skipped":
      return "neutral";
    case "failed":
      return "danger";
  }
}

function knowledgeScopeLabel(scope: RsiKnowledgeScope, gt: GtTranslator): string {
  switch (scope) {
    case "private":
      return gt({ context: "knowledge visibility scope" })`Private`;
    case "project":
      return gt({ context: "knowledge visibility scope" })`Project`;
    case "shared":
      return gt({ context: "knowledge visibility scope" })`Shared`;
  }
}

function knowledgeScopeTone(scope: RsiKnowledgeScope): BadgeTone {
  switch (scope) {
    case "shared":
      return "positive";
    case "project":
      return "info";
    case "private":
      return "neutral";
  }
}

function knowledgeStatusLabel(status: RsiKnowledgeStatus, gt: GtTranslator): string {
  switch (status) {
    case "active":
      return gt({ context: "knowledge item status" })`Active`;
    case "stale":
      return gt({ context: "knowledge item status" })`Stale`;
    case "contradicted":
      return gt({ context: "knowledge item status" })`Contradicted`;
    case "retracted":
      return gt({ context: "knowledge item status" })`Retracted`;
  }
}

function knowledgeStatusTone(status: RsiKnowledgeStatus): BadgeTone {
  switch (status) {
    case "active":
      return "positive";
    case "stale":
      return "warning";
    case "contradicted":
      return "danger";
    case "retracted":
      return "neutral";
  }
}

function knowledgeSourceLabel(source: RsiKnowledgeSourceType, gt: GtTranslator): string {
  switch (source) {
    case "owner":
      return gt({ context: "knowledge provenance" })`Owner`;
    case "research":
      return gt({ context: "knowledge provenance" })`Research`;
    case "experience":
      return gt({ context: "knowledge provenance" })`Experience`;
    case "dream":
      return gt({ context: "knowledge provenance" })`Dream`;
    case "peer_bot":
      return gt({ context: "knowledge provenance" })`Peer Bot`;
  }
}

const MAX_RECENT_IMPROVEMENTS = 20;
const MAX_DREAM_REPORTS = 5;
const MAX_KNOWLEDGE_ITEMS = 20;

/** The RSI pages the Growth & learning page links to. */
export type NukoRsiPage = "behaviorRules" | "observatory";

/** Recursive self-improvement observability and owner controls for a Bot. */
export function NukoBotRsiSection(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenPage: (page: NukoRsiPage) => void;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props.threadRef;
  const live = useEnvironmentQuery(rsiEnvironment.live({ environmentId, input: { threadId } }));
  const canOperate = useAtomValue(rsiEnvironment.updateBudget.permissionAtom(environmentId));

  const decideImprovement = useAtomCommand(rsiEnvironment.decideImprovement, {
    label: "rsi decide improvement",
    reportFailure: false,
  });
  const dismissWeakness = useAtomCommand(rsiEnvironment.dismissWeakness, {
    label: "rsi dismiss weakness",
    reportFailure: false,
  });
  const runEval = useAtomCommand(rsiEnvironment.runEval, {
    label: "rsi run eval",
    reportFailure: false,
  });
  const updateBudget = useAtomCommand(rsiEnvironment.updateBudget, {
    label: "rsi update budget",
    reportFailure: false,
  });

  const [pendingAutonomous, setPendingAutonomous] = useState<boolean | null>(null);
  const [runningEval, setRunningEval] = useState(false);
  const [busyDecisions, setBusyDecisions] = useState<
    Record<string, "approve" | "reject" | "rollback">
  >({});
  const [busyWeaknesses, setBusyWeaknesses] = useState<Record<string, boolean>>({});
  const [usageReviewOpen, setUsageReviewOpen] = useState(false);

  const snapshot = live.data;
  if (snapshot === null) {
    return (
      <ListSection title={gt`Growth & learning`}>
        <Text textRole="footnote" className="p-4 text-foreground-muted">
          {live.error ?? <T>Loading…</T>}
        </Text>
      </ListSection>
    );
  }

  const summary = summarizeRsiSnapshot(snapshot);
  const efficiency = summarizeRsiEfficiency(snapshot);
  const latestEval = snapshot.evaluations[0] ?? null;
  const awaiting = snapshot.improvements.filter(isRsiAwaitingOwnerDecision);
  const awaitingIds = new Set(awaiting.map((item) => item.id));
  const recentImprovements = snapshot.improvements
    .filter((item) => !awaitingIds.has(item.id))
    .slice(0, MAX_RECENT_IMPROVEMENTS);
  const recentDreams = snapshot.dreamReports.slice(0, MAX_DREAM_REPORTS);
  const openWeaknesses = snapshot.weaknesses.filter((item) => item.status === "open");
  const knowledge = snapshot.knowledge
    .filter(
      (entry) =>
        entry.status === "active" || entry.status === "contradicted" || entry.status === "stale",
    )
    .slice(0, MAX_KNOWLEDGE_ITEMS);

  const handleToggleAutonomous = async (next: boolean) => {
    if (
      pendingAutonomous !== null ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    setPendingAutonomous(next);
    const result = await updateBudget({
      environmentId,
      input: { threadId, autonomousEnabled: next },
    });
    setPendingAutonomous(null);
    alertOnFailure(gt`Could not update Autonomous RSI`, result);
  };

  const handleRunEval = async () => {
    if (runningEval || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setRunningEval(true);
    const result = await runEval({
      environmentId,
      input: { threadId, suite: "all" },
    });
    setRunningEval(false);
    alertOnFailure(gt`Could not run evaluation`, result);
  };

  const handleDecide = async (
    item: RsiImprovement,
    decision: "approve" | "reject" | "rollback",
  ) => {
    if (
      busyDecisions[item.id] !== undefined ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return false;
    }
    setBusyDecisions((prev) => ({ ...prev, [item.id]: decision }));
    const result = await decideImprovement({
      environmentId,
      input: { threadId, improvementId: item.id, decision },
    });
    setBusyDecisions((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    const title =
      decision === "approve"
        ? gt`Could not approve improvement`
        : decision === "reject"
          ? gt`Could not reject improvement`
          : gt`Could not roll back improvement`;
    alertOnFailure(title, result);
    return result;
  };

  const confirmRollback = (item: RsiImprovement) => {
    Dialog.confirm({
      title: gt`Roll back "${{ title: item.title }}"?`,
      message: gt`This reverts the adopted change to its previous snapshot.`,
      confirmText: gt`Rollback`,
      destructive: true,
      onConfirm: () => void handleDecide(item, "rollback"),
    });
  };

  const handleDismissWeakness = async (weakness: RsiWeakness) => {
    if (
      busyWeaknesses[weakness.id] === true ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    setBusyWeaknesses((prev) => ({ ...prev, [weakness.id]: true }));
    const result = await dismissWeakness({
      environmentId,
      input: { threadId, weaknessId: weakness.id },
    });
    setBusyWeaknesses((prev) => {
      const next = { ...prev };
      delete next[weakness.id];
      return next;
    });
    alertOnFailure(gt`Could not dismiss weakness`, result);
  };

  const autonomousEnabled = pendingAutonomous ?? snapshot.budget.autonomousEnabled;

  const onOpenPage = props.onOpenPage;
  const activeRules = summarizeRsiBehaviorRules(snapshot.behaviorPolicy).active.length;

  return (
    <>
      <ListSection>
        <ListRow
          icon="chart.bar.xaxis"
          label={gt`Observatory`}
          description={gt`Scores, recipes, routing and efficiency.`}
          onPress={() => onOpenPage("observatory")}
        />
        <View className="border-t border-separator">
          <ListRow
            icon="list.number"
            label={gt`Behavior rules`}
            detail={gt({
              context: "count of active behavior rules",
            })`${{ count: activeRules }} active`}
            onPress={() => onOpenPage("behaviorRules")}
          />
        </View>
        <View className="border-t border-separator">
          <ListRow
            icon="magnifyingglass"
            label={gt`Review my usage`}
            description={gt`What's using the most across your Bots and routines, and how to use less.`}
            onPress={() => setUsageReviewOpen(true)}
          />
        </View>
      </ListSection>
      <ListSection title={gt`Summary & eval`}>
        <ListRowLayout
          icon="chart.bar.xaxis"
          label={gt`Eval score`}
          description={
            latestEval === null
              ? gt`No evaluation runs yet.`
              : gt`${{ passed: latestEval.casesPassed }}/${{ total: latestEval.casesTotal }} cases · ${{ suite: latestEval.suite }}`
          }
          meta={
            <Text textRole="footnote" className="text-foreground-muted">
              {latestEval === null ? (
                gt`${{ adopted: summary.adopted }} adopted · ${{ active: summary.activeExperiments }} active · ${{ weaknesses: summary.openWeaknesses }} open`
              ) : (
                <>
                  <RelativeTime timestamp={latestEval.createdAt} />
                  {" · "}
                  {gt`${{ adopted: summary.adopted }} adopted · ${{ active: summary.activeExperiments }} active`}
                </>
              )}
            </Text>
          }
          accessory={
            <View className="items-end gap-1">
              <Text textRole="headline" className="font-t3-bold text-foreground">
                {formatRsiPercent(summary.latestScore)}
              </Text>
              {summary.scoreDelta === null ? null : (
                <Badge
                  label={formatRsiDelta(summary.scoreDelta, gt`no measurable change`)}
                  tone={deltaTone(summary.scoreDelta)}
                />
              )}
            </View>
          }
        />
        <View className="border-t border-separator">
          <ListRowLayout
            icon="bolt.circle"
            label={gt`Est. spend (list price)`}
            description={gt`24h: ${{ tokens24h: formatTokens(snapshot.telemetry.todayTokens) }} tokens (${{ usd24h: formatUsd(snapshot.telemetry.todayUsdCost) }})`}
            meta={
              <View className="gap-0.5">
                <Text textRole="footnote" className="text-foreground-muted">
                  {gt`7d: ${{ tokens7d: formatTokens(snapshot.telemetry.totalTokens) }} tokens (${{ usd7d: formatUsd(snapshot.telemetry.totalUsdCost) }})`}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Cache ${{ hit: formatRsiPercent(efficiency.cacheHitRate) }} (${{ saved: formatUsd(efficiency.cacheSavingsUsd) }} est. discount) · ${{ avoided: efficiency.avoidedWorkCount }} avoided`}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Daily RSI experiment limit: ${{ tokens: formatTokens(snapshot.budget.dailyTokenBudget) }} tokens / ${{ usd: formatUsd(snapshot.budget.dailyUsdBudget) }} est. list`}
                </Text>
              </View>
            }
          />
        </View>
        <View className="border-t border-separator">
          <ListToggleRow
            icon="brain"
            label={gt`Autonomous RSI`}
            description={
              autonomousEnabled
                ? gt`Runs self-improvement loops within daily limits.`
                : gt`Paused. Manual evals and reviews stay available.`
            }
            value={autonomousEnabled}
            disabled={!canOperate || pendingAutonomous !== null}
            onValueChange={(next) => void handleToggleAutonomous(next)}
          />
        </View>
        <View className="border-t border-separator">
          <ListActionRow
            icon="play"
            label={gt`Run eval`}
            description={gt`Run all evaluation suites and update hill climbing.`}
            disabled={!canOperate || runningEval}
            loading={runningEval}
            onPress={() => void handleRunEval()}
          />
        </View>
      </ListSection>
      {usageReviewOpen ? (
        <NukoUsageReviewSheet
          environmentId={environmentId}
          botThreadRef={props.threadRef}
          onClose={() => setUsageReviewOpen(false)}
        />
      ) : null}

      {awaiting.length === 0 ? null : (
        <ListSection
          title={gt`Awaiting approval`}
          trailing={<Badge label={String(awaiting.length)} tone="warning" />}
        >
          {awaiting.map((item, index) => (
            <PendingApprovalRow
              key={item.id}
              item={item}
              first={index === 0}
              canOperate={canOperate}
              busyAction={busyDecisions[item.id]}
              onApprove={() => handleDecide(item, "approve")}
              onReject={() => handleDecide(item, "reject")}
            />
          ))}
        </ListSection>
      )}

      <ListSection title={gt`Active & recent improvements`}>
        {recentImprovements.length === 0 ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            {awaiting.length === 0 ? (
              <T>No self-improvement experiments yet.</T>
            ) : (
              <T>No other recent improvements.</T>
            )}
          </Text>
        ) : (
          recentImprovements.map((item, index) => (
            <ImprovementRow
              key={item.id}
              item={item}
              first={index === 0}
              canRollback={canOperate && canRollbackRsiImprovement(item, snapshot)}
              busyAction={busyDecisions[item.id]}
              onRollback={() => confirmRollback(item)}
            />
          ))
        )}
      </ListSection>

      <ListSection title={gt`Dreaming & weaknesses`}>
        <View className="px-4 pt-3 pb-1">
          <Text textRole="caption" className="font-t3-medium text-foreground-muted">
            {gt`Recent dreams`}
          </Text>
        </View>
        {recentDreams.length === 0 ? (
          <Text textRole="footnote" className="px-4 pb-3 text-foreground-muted">
            <T>No dream reports yet.</T>
          </Text>
        ) : (
          recentDreams.map((report, index) => (
            <DreamReportRow key={report.occurrenceId} report={report} first={index === 0} />
          ))
        )}
        <View className="border-t border-separator px-4 pt-3 pb-1">
          <Text textRole="caption" className="font-t3-medium text-foreground-muted">
            {openWeaknesses.length === 0
              ? gt`Open weaknesses`
              : gt`Open weaknesses (${{ count: openWeaknesses.length }})`}
          </Text>
        </View>
        {openWeaknesses.length === 0 ? (
          <Text textRole="footnote" className="px-4 pb-3 text-foreground-muted">
            <T>No open weaknesses.</T>
          </Text>
        ) : (
          openWeaknesses.map((weakness, index) => (
            <View key={weakness.id} className={cn(index > 0 && "border-t border-separator")}>
              <ListRowLayout
                label={weakness.title}
                description={[
                  domainLabel(weakness.domain, gt),
                  weaknessSourceLabel(weakness.source, gt),
                  gt`Severity ${{ severity: weakness.severity }}`,
                  `${weakness.frequency}x`,
                ].join(" · ")}
                meta={
                  weakness.evidence.trim() === "" ? undefined : (
                    <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
                      {weakness.evidence}
                    </Text>
                  )
                }
                accessory={
                  canOperate ? (
                    <Button
                      size="compact"
                      tone="text"
                      label={gt`Dismiss`}
                      accessibilityLabel={gt`Dismiss ${{ title: weakness.title }}`}
                      disabled={busyWeaknesses[weakness.id] === true}
                      loading={busyWeaknesses[weakness.id] === true}
                      onPress={() => void handleDismissWeakness(weakness)}
                    />
                  ) : undefined
                }
              />
            </View>
          ))
        )}
      </ListSection>

      <ListSection title={gt`Evolving knowledge`}>
        {knowledge.length === 0 ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            <T>No evolving knowledge recorded yet.</T>
          </Text>
        ) : (
          knowledge.map((entry, index) => (
            <KnowledgeRow key={entry.id} entry={entry} first={index === 0} />
          ))
        )}
      </ListSection>
    </>
  );
}

function PendingApprovalRow(props: {
  readonly item: RsiImprovement;
  readonly first: boolean;
  readonly canOperate: boolean;
  readonly busyAction: "approve" | "reject" | "rollback" | undefined;
  readonly onApprove: () => Promise<unknown>;
  readonly onReject: () => Promise<unknown>;
}) {
  const gt = useGT();
  const { item } = props;
  const guard = useAnswerGuard(item.id);
  const scoreRange =
    item.baselineScore !== null && item.candidateScore !== null
      ? `${formatRsiPercent(item.baselineScore)} -> ${formatRsiPercent(item.candidateScore)}`
      : null;
  const metaParts = [
    scoreRange,
    item.targetArtifact.trim() === "" ? null : item.targetArtifact,
    verifierVerdictLabel(item.verifierVerdict, gt),
    item.verifierModel,
    item.holdoutPassed === true
      ? gt`Holdout passed`
      : item.holdoutPassed === false
        ? gt`Holdout failed`
        : null,
  ].filter((part): part is string => part !== null && part !== "");

  return (
    <View className={cn("gap-2 px-4 py-3", !props.first && "border-t border-separator")}>
      <Text textRole="body" className="font-t3-medium text-foreground">
        {item.title}
      </Text>
      <View className="flex-row flex-wrap items-center gap-1.5">
        <Badge label={riskTierLabel(item.riskTier, gt)} tone={riskTierTone(item.riskTier)} />
        <Badge label={domainLabel(item.domain, gt)} />
        <Badge label={stageLabel(item.stage, gt)} tone={stageTone(item.stage)} />
        {item.deltaScore === null ? null : (
          <Badge
            label={formatRsiDelta(item.deltaScore, gt`no measurable change`)}
            tone={deltaTone(item.deltaScore)}
          />
        )}
      </View>
      {item.changeSummary.trim() !== "" || item.hypothesis.trim() !== "" ? (
        <Text textRole="footnote" className="text-foreground" numberOfLines={3}>
          {item.changeSummary.trim() !== "" ? item.changeSummary : item.hypothesis}
        </Text>
      ) : null}
      {metaParts.length === 0 ? null : (
        <Text textRole="footnote" className="text-foreground-muted">
          {metaParts.join(" · ")}
        </Text>
      )}
      {item.verifierNotes === null || item.verifierNotes.trim() === "" ? null : (
        <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
          {item.verifierNotes}
        </Text>
      )}
      <View className={cn("flex-row flex-wrap items-center gap-2 pt-1", guard.dimmed)}>
        <Button
          size="compact"
          tone="primary"
          label={gt`Approve`}
          accessibilityLabel={gt`Approve ${{ title: item.title }}`}
          disabled={!props.canOperate || props.busyAction !== undefined}
          loading={props.busyAction === "approve"}
          accessibilityHint={guard.hint}
          onPress={() => guard.press(props.onApprove)}
        />
        <Button
          size="compact"
          tone="secondary"
          label={gt`Reject`}
          accessibilityLabel={gt`Reject ${{ title: item.title }}`}
          disabled={!props.canOperate || props.busyAction !== undefined}
          loading={props.busyAction === "reject"}
          accessibilityHint={guard.hint}
          onPress={() => guard.press(props.onReject)}
        />
      </View>
    </View>
  );
}

function ImprovementRow(props: {
  readonly item: RsiImprovement;
  readonly first: boolean;
  readonly canRollback: boolean;
  readonly busyAction: "approve" | "reject" | "rollback" | undefined;
  readonly onRollback: () => void;
}) {
  const gt = useGT();
  const { item } = props;
  const metaParts = [
    item.verifierModel,
    item.holdoutPassed === true
      ? gt`Holdout passed`
      : item.holdoutPassed === false
        ? gt`Holdout failed`
        : null,
  ].filter((part): part is string => part !== null && part !== "");

  return (
    <View className={cn("gap-1.5 px-4 py-3", !props.first && "border-t border-separator")}>
      <Text textRole="body" className="text-foreground">
        {item.title}
      </Text>
      <View className="flex-row flex-wrap items-center gap-1.5">
        <Badge label={stageLabel(item.stage, gt)} tone={stageTone(item.stage)} />
        <Badge label={domainLabel(item.domain, gt)} />
        {item.deltaScore === null ? null : (
          <Badge
            label={formatRsiDelta(item.deltaScore, gt`no measurable change`)}
            tone={deltaTone(item.deltaScore)}
          />
        )}
        <Badge
          label={verifierVerdictLabel(item.verifierVerdict, gt)}
          tone={verifierVerdictTone(item.verifierVerdict)}
        />
      </View>
      {item.changeSummary.trim() === "" ? null : (
        <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
          {item.changeSummary}
        </Text>
      )}
      <Text textRole="footnote" className="text-foreground-muted">
        <RelativeTime timestamp={item.updatedAt} />
        {metaParts.length === 0 ? null : ` · ${metaParts.join(" · ")}`}
      </Text>
      {item.decisionReason === null || item.decisionReason.trim() === "" ? null : (
        <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
          {item.decisionReason}
        </Text>
      )}
      {props.canRollback ? (
        <View className="pt-1">
          <Button
            size="compact"
            tone="danger"
            icon="arrow.uturn.backward"
            label={gt`Rollback`}
            accessibilityLabel={gt`Roll back ${{ title: item.title }}`}
            disabled={props.busyAction !== undefined}
            loading={props.busyAction === "rollback"}
            onPress={props.onRollback}
          />
        </View>
      ) : null}
    </View>
  );
}

function DreamReportRow(props: { readonly report: RsiDreamReport; readonly first: boolean }) {
  const gt = useGT();
  const { report } = props;
  const summaryText =
    report.status === "skipped" && report.skipReason !== null && report.skipReason.trim() !== ""
      ? report.skipReason
      : report.summary;
  const counts = [
    gt`${{ verified: report.appliedCount }} verified`,
    gt`${{ rejected: report.rejectedCount }} rejected`,
    report.usefulnessScore === null
      ? null
      : gt`Usefulness ${{ score: formatRsiPercent(report.usefulnessScore) }}`,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");

  return (
    <View className={cn("gap-1 px-4 py-2.5", !props.first && "border-t border-separator")}>
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-row items-center gap-2">
          <Badge
            label={dreamStatusLabel(report.status, gt)}
            tone={dreamStatusTone(report.status)}
          />
          <Text textRole="footnote" className="text-foreground-muted">
            <RelativeTime timestamp={report.createdAt} />
          </Text>
        </View>
        <Text textRole="caption" className="text-foreground-muted">
          {`${formatTokens(report.tokenCost)} · ${formatUsd(report.usdCost)}`}
        </Text>
      </View>
      <Text textRole="footnote" className="text-foreground-muted">
        {counts}
      </Text>
      {summaryText.trim() === "" ? null : (
        <Text textRole="footnote" className="text-foreground" numberOfLines={2}>
          {summaryText}
        </Text>
      )}
    </View>
  );
}

function KnowledgeRow(props: { readonly entry: RsiKnowledgeEntry; readonly first: boolean }) {
  const gt = useGT();
  const { entry } = props;
  const provenance =
    entry.sourceRef !== null && entry.sourceRef.trim() !== ""
      ? `${knowledgeSourceLabel(entry.sourceType, gt)}: ${entry.sourceRef}`
      : knowledgeSourceLabel(entry.sourceType, gt);

  return (
    <View className={cn("gap-1.5 px-4 py-3", !props.first && "border-t border-separator")}>
      <View className="flex-row flex-wrap items-center gap-1.5">
        <Text textRole="body" className="font-t3-medium text-foreground">
          {entry.topic}
        </Text>
        <Badge
          label={knowledgeScopeLabel(entry.scope, gt)}
          tone={knowledgeScopeTone(entry.scope)}
        />
        <Badge
          label={knowledgeStatusLabel(entry.status, gt)}
          tone={knowledgeStatusTone(entry.status)}
        />
      </View>
      <Text textRole="footnote" className="text-foreground" numberOfLines={3}>
        {entry.claim}
      </Text>
      <Text textRole="footnote" className="text-foreground-muted">
        {gt`Confidence ${{ confidence: formatRsiPercent(entry.effectiveConfidence) }}`}
        {" · "}
        {provenance}
        {" · "}
        <RelativeTime timestamp={entry.verifiedAt} />
      </Text>
    </View>
  );
}
