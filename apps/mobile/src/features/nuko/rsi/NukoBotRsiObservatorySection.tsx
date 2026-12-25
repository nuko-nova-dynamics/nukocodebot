import {
  formatRsiDelta,
  formatRsiPercent,
  partitionRsiImprovements,
  rsiRowCacheHitRate,
  summarizeRsiEfficiency,
  summarizeRsiSnapshot,
} from "@t3tools/client-runtime/nuko/rsi";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  RsiAvoidedWorkKind,
  RsiEvalSplit,
  RsiEvalSuite,
  RsiRecipeStatus,
  RsiTelemetryTriggerKind,
} from "@t3tools/contracts/nuko/rsi";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale } from "gt-react-native";
import type { ReactNode } from "react";
import { useWindowDimensions, View } from "react-native";

import { RelativeTime } from "../../../components/RelativeTime";
import { AppText as Text } from "../../../components/ui/AppText";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListSection } from "../../../components/ui/ListSection";
import { cn } from "../../../lib/cn";
import { useEnvironmentQuery } from "../../../state/query";
import { Badge, type BadgeTone, deltaTone, type GtTranslator } from "./NukoBotRsiSection";
import { rsiEnvironment } from "./state";

const MAX_EVALUATIONS = 5;

function evalSuiteLabel(suite: RsiEvalSuite, gt: GtTranslator): string {
  switch (suite) {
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
    case "all":
      return gt`All suites`;
  }
}

function evalSplitLabel(split: RsiEvalSplit, gt: GtTranslator): string {
  return split === "holdout" ? gt`Holdout` : gt`Train`;
}

function triggerLabel(kind: RsiTelemetryTriggerKind, gt: GtTranslator): string {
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

function avoidedWorkLabel(kind: RsiAvoidedWorkKind, gt: GtTranslator): string {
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

function recipeStatusLabel(status: RsiRecipeStatus, gt: GtTranslator): string {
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

function recipeStatusTone(status: RsiRecipeStatus): BadgeTone {
  switch (status) {
    case "adopted":
      return "positive";
    case "tested":
      return "info";
    case "draft":
      return "neutral";
    case "rolled_back":
      return "warning";
    case "invalidated":
      return "danger";
  }
}

interface Figure {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
  readonly tone?: "positive" | "negative" | "warning";
}

const FIGURE_VALUE_CLASS = {
  positive: "text-adaptive-emerald-700-300",
  negative: "text-danger-foreground",
  warning: "text-warning-foreground",
} as const;

/** Key numbers in two columns, one column at large text sizes so values never truncate. */
function FigureGrid(props: { readonly figures: ReadonlyArray<Figure> }) {
  const { fontScale } = useWindowDimensions();
  const columns = fontScale >= 1.35 ? 1 : 2;
  return (
    <View className="flex-row flex-wrap">
      {props.figures.map((figure, index) => {
        const row = Math.floor(index / columns);
        const column = index % columns;
        return (
          <View
            key={figure.label}
            accessible
            accessibilityLabel={`${figure.label}, ${figure.value}, ${figure.detail}`}
            className={cn(
              "gap-0.5 px-4 py-3",
              columns === 2 ? "w-1/2" : "w-full",
              row > 0 && "border-t border-separator",
              column > 0 && "border-l border-separator",
            )}
          >
            <Text textRole="footnote" className="text-foreground-muted">
              {figure.label}
            </Text>
            <Text
              textRole="title"
              className={cn(
                "font-t3-bold tabular-nums",
                figure.tone === undefined ? "text-foreground" : FIGURE_VALUE_CLASS[figure.tone],
              )}
            >
              {figure.value}
            </Text>
            <Text textRole="caption" className="text-foreground-muted tabular-nums">
              {figure.detail}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

function Divided(props: { readonly index: number; readonly children: ReactNode }) {
  return (
    <View className={cn(props.index > 0 && "border-t border-separator")}>{props.children}</View>
  );
}

/**
 * Phone version of the web RSI Observatory: the overview numbers, recent evaluations, efficiency
 * figures, deterministic recipes and model and trigger routing for one Bot.
 */
export function NukoBotRsiObservatorySection(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const locale = useLocale();
  const { environmentId, threadId } = props.threadRef;
  const live = useEnvironmentQuery(rsiEnvironment.live({ environmentId, input: { threadId } }));

  const snapshot = live.data;
  if (snapshot === null) {
    return (
      <ListSection title={gt`Overview`}>
        <Text textRole="footnote" className="p-4 text-foreground-muted">
          {live.error ?? <T>Loading…</T>}
        </Text>
      </ListSection>
    );
  }

  const { telemetry } = snapshot;
  const badges = summarizeRsiSnapshot(snapshot);
  const partitioned = partitionRsiImprovements(snapshot.improvements);
  const efficiency = summarizeRsiEfficiency(snapshot);
  const evaluations = snapshot.evaluations.slice(0, MAX_EVALUATIONS);
  const avoidedByKind = telemetry.avoidedWork?.byKind ?? [];
  const recipes = snapshot.recipes ?? [];
  const byModel = telemetry.byModel ?? [];
  const byTrigger = telemetry.byTrigger ?? [];
  const scoreTone =
    badges.scoreDelta === null ||
    !Number.isFinite(badges.scoreDelta) ||
    Math.round(badges.scoreDelta * 1000) === 0
      ? undefined
      : badges.scoreDelta > 0
        ? ("positive" as const)
        : ("negative" as const);
  const cacheTone =
    efficiency.cacheHitRate === null
      ? undefined
      : efficiency.cacheHitRate >= 0.75
        ? ("positive" as const)
        : efficiency.cacheHitRate < 0.55
          ? ("warning" as const)
          : undefined;

  const overview: Figure[] = [
    {
      label: gt`Eval score`,
      value: formatRsiPercent(badges.latestScore),
      detail:
        badges.scoreDelta === null
          ? gt`No eval delta yet`
          : Math.round(badges.scoreDelta * 1000) === 0
            ? gt`No measurable change`
            : gt`Delta ${{ delta: formatRsiDelta(badges.scoreDelta) }}`,
      ...(scoreTone === undefined ? {} : { tone: scoreTone }),
    },
    {
      label: gt`Active experiments`,
      value: String(badges.activeExperiments),
      detail:
        badges.awaitingApproval > 0
          ? gt`${{ count: badges.awaitingApproval }} awaiting approval`
          : gt`${{ count: badges.openWeaknesses }} open weaknesses`,
    },
    {
      label: gt`Adopted / Reverted`,
      value: `${partitioned.adopted.length} / ${partitioned.rolledBack.length}`,
      detail: gt`${{ count: partitioned.rejected.length }} rejected`,
    },
    {
      label: gt`7d est. spend`,
      value: formatUsd(telemetry.totalUsdCost, locale),
      detail: gt`${{ tokens: formatTokens(telemetry.totalTokens, locale) }} tokens · list-price est.`,
    },
  ];

  const efficiencyFigures: Figure[] = [
    {
      label: gt`24h est. spend`,
      value: formatUsd(telemetry.todayUsdCost, locale),
      detail: gt`${{ tokens: formatTokens(telemetry.todayTokens, locale) }} tokens · list-price est.`,
    },
    {
      label: gt`Cache hit rate`,
      value: formatRsiPercent(efficiency.cacheHitRate),
      detail: gt`${{ cached: formatTokens(efficiency.cachedTokens, locale) }} cached · ${{ created: formatTokens(efficiency.cacheCreationTokens, locale) }} write`,
      ...(cacheTone === undefined ? {} : { tone: cacheTone }),
    },
    {
      label: gt`Est. cache savings`,
      value: formatUsd(efficiency.cacheSavingsUsd, locale),
      detail: gt`List-price prompt-cache discount`,
      ...(efficiency.cacheSavingsUsd > 0 ? { tone: "positive" as const } : {}),
    },
    {
      label: gt`Avoided work`,
      value: String(efficiency.avoidedWorkCount),
      detail: gt`${{ measured: formatTokens(efficiency.measuredTokensSaved, locale) }} measured · ${{ est: formatTokens(efficiency.estimatedTokensSaved, locale) }} est.`,
      ...(efficiency.avoidedWorkCount > 0 ? { tone: "positive" as const } : {}),
    },
    {
      label: gt`Est. avoided spend`,
      value: formatUsd(efficiency.estimatedUsdSaved, locale),
      detail: gt`Skipped runs & deduped wakes`,
    },
    {
      label: gt`Tool error rate`,
      value: formatRsiPercent(telemetry.toolErrorRate),
      detail: gt`${{ turns: telemetry.totalTurns }} turns · ${{ stalls: telemetry.stallCount }} stalls · ${{ compactions: telemetry.compactionCount }} compact`,
    },
  ];

  return (
    <>
      <ListSection title={gt`Overview`}>
        <FigureGrid figures={overview} />
      </ListSection>

      <ListSection title={gt`Recent evaluations`}>
        {evaluations.length === 0 ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            <T>No evaluation runs recorded yet.</T>
          </Text>
        ) : (
          evaluations.map((run, index) => (
            <Divided key={run.id} index={index}>
              <ListRowLayout
                label={evalSuiteLabel(run.suite, gt)}
                description={gt`${{ baseline: formatRsiPercent(run.baselineScore) }} -> ${{ candidate: formatRsiPercent(run.candidateScore) }}, ${{ passed: run.casesPassed }}/${{ total: run.casesTotal }} cases`}
                meta={
                  <Text textRole="caption" className="text-foreground-muted">
                    <RelativeTime timestamp={run.createdAt} />
                    {gt` · ${{ split: evalSplitLabel(run.split, gt) }} · ${{ cost: formatUsd(run.usdCost, locale) }} est. list`}
                  </Text>
                }
                accessory={
                  <View className="items-end gap-1">
                    <Badge
                      label={formatRsiDelta(run.deltaScore, gt`no measurable change`)}
                      tone={deltaTone(run.deltaScore)}
                    />
                    <Badge
                      label={run.passed ? gt`Passed` : gt`Failed`}
                      tone={run.passed ? "positive" : "danger"}
                    />
                  </View>
                }
              />
            </Divided>
          ))
        )}
      </ListSection>

      <ListSection title={gt`Efficiency`} footer={gt`Last ${{ hours: telemetry.windowHours }}h`}>
        <FigureGrid figures={efficiencyFigures} />
      </ListSection>

      {avoidedByKind.length === 0 ? null : (
        <ListSection
          title={gt`Avoided work breakdown`}
          footer={gt`Measured token cuts separated from estimated skipped-turn savings`}
        >
          {avoidedByKind.map((entry, index) => {
            const measured = entry.measuredTokensSaved > 0;
            return (
              <Divided key={entry.kind} index={index}>
                <ListRowLayout
                  label={avoidedWorkLabel(entry.kind, gt)}
                  description={
                    measured
                      ? gt`${{ tokens: formatTokens(entry.measuredTokensSaved, locale) }} measured tokens`
                      : gt`~${{ tokens: formatTokens(entry.estimatedTokensSaved, locale) }} est. · ${{ usd: formatUsd(entry.estimatedUsdSaved, locale) }}`
                  }
                  accessory={
                    <Badge label={`${entry.count}×`} tone={measured ? "positive" : "info"} />
                  }
                />
              </Divided>
            );
          })}
        </ListSection>
      )}

      <ListSection
        title={gt`Deterministic recipes`}
        trailing={
          recipes.length === 0 ? undefined : (
            <Text textRole="footnote" className="px-2 text-foreground-muted tabular-nums">
              {gt`${{ count: efficiency.activeRecipesCount }} adopted · ${{ total: efficiency.totalRecipesCount }} total`}
            </Text>
          )
        }
      >
        {recipes.length === 0 ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            <T>No recipes yet. The Bot saves repeated read-and-diff steps as recipes.</T>
          </Text>
        ) : (
          recipes.map((recipe, index) => (
            <Divided key={recipe.id} index={index}>
              <ListRowLayout
                label={recipe.name}
                description={recipe.description.trim() === "" ? undefined : recipe.description}
                meta={
                  <View className="flex-row flex-wrap items-center gap-1.5">
                    <Badge
                      label={recipeStatusLabel(recipe.status, gt)}
                      tone={recipeStatusTone(recipe.status)}
                    />
                    <Text textRole="caption" className="text-foreground-muted tabular-nums">
                      {gt`v${{ version: recipe.version }}, ${{ runs: recipe.runCount }} runs, ${{ unchanged: recipe.unchangedCount }} unchanged`}
                    </Text>
                  </View>
                }
                detail={gt`${{ tokens: formatTokens(recipe.estimatedTokensSaved, locale) }} saved`}
              />
            </Divided>
          ))
        )}
      </ListSection>

      {byModel.length === 0 ? null : (
        <ListSection title={gt`Est. spend by model (list)`}>
          {byModel.map((row, index) => (
            <Divided key={row.model} index={index}>
              <ListRowLayout
                label={row.model}
                description={gt`${{ turns: row.turns }} turns, cache ${{ hit: formatRsiPercent(rsiRowCacheHitRate(row)) }}`}
                detail={formatUsd(row.usdCost, locale)}
              />
            </Divided>
          ))}
        </ListSection>
      )}

      {byTrigger.length === 0 ? null : (
        <ListSection title={gt`Est. spend by trigger (list)`}>
          {byTrigger.map((row, index) => (
            <Divided key={row.triggerKind} index={index}>
              <ListRowLayout
                label={triggerLabel(row.triggerKind, gt)}
                description={gt`${{ turns: row.turns }} turns, cache ${{ hit: formatRsiPercent(rsiRowCacheHitRate(row)) }}`}
                detail={formatUsd(row.usdCost, locale)}
              />
            </Divided>
          ))}
        </ListSection>
      )}
    </>
  );
}
