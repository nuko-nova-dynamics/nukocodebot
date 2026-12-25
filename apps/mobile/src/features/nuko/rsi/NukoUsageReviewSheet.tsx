import { buildUsageReviewChatMessage, formatRsiPercent } from "@t3tools/client-runtime/nuko/rsi";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { RsiFleetUsageReview, RsiTelemetryTriggerKind } from "@t3tools/contracts/nuko/rsi";
import { nukoUsageBotUnnamed } from "@t3tools/shared/nuko/usageReview";
import { formatCount, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import * as Haptics from "expo-haptics";
import { T, useGT, useLocale } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListSection } from "../../../components/ui/ListSection";
import { RefreshControl } from "../../../components/ui/RefreshControl";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { Sheet } from "../../../components/ui/Sheet";
import { SheetScrollView } from "../../../components/ui/SheetScrollView";
import { cn } from "../../../lib/cn";
import { uuidv4 } from "../../../lib/uuid";
import { useQuietThreadShell } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { readEnvironmentScope, useEnvironmentScope } from "../../../state/session";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { alertNukoBotFailure } from "../botFailure";
import { rsiEnvironment } from "./state";

type GtTranslator = ReturnType<typeof useGT>;

const WINDOW_OPTIONS = [
  { value: 24, label: "24h" },
  { value: 168, label: "7d" },
  { value: 720, label: "30d" },
] as const;
type WindowHours = (typeof WINDOW_OPTIONS)[number]["value"];

function triggerLabel(kind: RsiTelemetryTriggerKind, gt: GtTranslator): string {
  switch (kind) {
    case "user":
      return gt`User chat`;
    case "wake":
      return gt`Bot wakes & groups`;
    case "heartbeat":
      return gt`Heartbeat`;
    case "routine":
      return gt`Routines`;
    case "dream":
      return gt`Nightly dream`;
    case "compaction":
      return gt`Compaction`;
    case "worker":
      return gt`Workers`;
    case "rsi_experiment":
      return gt`RSI experiments`;
    case "rsi_verifier":
      return gt`RSI verification`;
    case "other":
      return gt`Other`;
  }
}

const share = (value: number) => `${Math.round(value * 100)}%`;

/** A value at the trailing edge of a row, with an optional second line under it. */
function RowValue(props: { readonly value: string; readonly detail?: string }) {
  return (
    <View className="items-end gap-0.5">
      <Text textRole="body" className="font-t3-medium tabular-nums text-foreground">
        {props.value}
      </Text>
      {props.detail === undefined ? null : (
        <Text textRole="footnote" className="tabular-nums text-foreground-muted">
          {props.detail}
        </Text>
      )}
    </View>
  );
}

function Divided(props: { readonly first: boolean; readonly children: React.ReactNode }) {
  return <View className={cn(!props.first && "border-t border-separator")}>{props.children}</View>;
}

function AwayPauseBadge(props: {
  readonly pausedWhileAway: boolean;
  readonly pauseWhenAway: boolean;
}) {
  const gt = useGT();
  const [label, className, textClassName] = props.pausedWhileAway
    ? [gt`Paused while away`, "bg-warning", "text-warning-foreground"]
    : props.pauseWhenAway
      ? [gt`Pauses while away`, "bg-subtle", "text-foreground-muted"]
      : [gt`Stays on`, "border border-border", "text-foreground-muted"];
  return (
    <View className={cn("self-start rounded-full px-2 py-0.5", className)}>
      <Text textRole="caption" className={cn("font-t3-medium", textClassName)} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

function UsageReviewBody(props: {
  readonly review: RsiFleetUsageReview;
  readonly windowLabel: string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { review } = props;
  // A Bot the server could not name (archived, its thread gone) shows as one, not as its id.
  const nameOf = (row: { readonly botThreadId: string; readonly botName: string }) =>
    nukoUsageBotUnnamed(row)
      ? gt({
          context: "Review my usage: a Bot that was archived and whose name is unknown",
        })`Archived Bot`
      : row.botName;
  return (
    <>
      <ListSection>
        <ListRowLayout
          icon="bolt.circle"
          label={gt`Spend (${{ window: props.windowLabel }})`}
          accessory={
            <RowValue
              value={formatUsd(review.totalUsdCost, locale)}
              detail={gt`${{ tokens: formatTokens(review.totalTokens, locale) }} tokens`}
            />
          }
        />
        <Divided first={false}>
          <ListRowLayout
            icon="clock"
            label={gt`Last 24h`}
            accessory={
              <RowValue
                value={formatUsd(review.todayUsdCost, locale)}
                detail={gt`${{ tokens: formatTokens(review.todayTokens, locale) }} tokens`}
              />
            }
          />
        </Divided>
        <Divided first={false}>
          <ListRowLayout
            icon="arrow.triangle.2.circlepath"
            label={gt`Cache hit rate`}
            accessory={
              <RowValue
                value={formatRsiPercent(review.cacheHitRate)}
                detail={gt`${{ saved: formatUsd(review.cacheSavingsUsd, locale) }} saved`}
              />
            }
          />
        </Divided>
        <Divided first={false}>
          <ListRowLayout
            icon="person.2"
            label={gt`Fleet turns`}
            accessory={
              <RowValue
                value={formatCount(review.totalTurns, locale)}
                detail={gt`${{ bots: review.byBot.length }} Bots active`}
              />
            }
          />
        </Divided>
      </ListSection>

      {review.suggestions.length > 0 ? (
        <ListSection title={gt`Ways to use less`}>
          {review.suggestions.map((item, index) => (
            <Divided key={item.id} first={index === 0}>
              <ListRowLayout
                leading={
                  <SymbolView
                    name={item.severity === "warning" ? "exclamationmark.triangle" : "info.circle"}
                    size={20}
                    tintColorClassName={
                      item.severity === "warning" ? "accent-warning-foreground" : "accent-icon"
                    }
                    type="monochrome"
                  />
                }
                label={item.title}
                description={item.detail}
              />
            </Divided>
          ))}
        </ListSection>
      ) : null}

      {review.totalTurns === 0 ? (
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          <T>
            No Bot telemetry recorded in this window yet. Spend across Bots, routines, and models
            appears here automatically as turns finish.
          </T>
        </Text>
      ) : (
        <>
          <ListSection title={gt`Top Bots`}>
            {review.byBot.map((bot, index) => (
              <Divided key={bot.botThreadId} first={index === 0}>
                <ListRowLayout
                  label={nameOf(bot)}
                  description={gt`${{ turns: formatCount(bot.turns, locale) }} turns · ${{ tokens: formatTokens(bot.totalTokens, locale) }} tokens · cache ${{ cache: formatRsiPercent(bot.cacheHitRate) }}`}
                  accessory={
                    <RowValue
                      value={formatUsd(bot.usdCost, locale)}
                      detail={share(bot.shareOfSpend)}
                    />
                  }
                />
              </Divided>
            ))}
          </ListSection>

          {review.topRoutines.length > 0 ? (
            <ListSection title={gt`Top routines`}>
              {review.topRoutines.map((routine, index) => (
                <Divided key={routine.taskId} first={index === 0}>
                  <ListRowLayout
                    label={routine.title}
                    description={gt`${{ bot: nameOf(routine) }} · ${{ runs: formatCount(routine.runs, locale) }} runs`}
                    meta={
                      <AwayPauseBadge
                        pausedWhileAway={routine.pausedWhileAway}
                        pauseWhenAway={routine.pauseWhenAway}
                      />
                    }
                    accessory={<RowValue value={formatUsd(routine.usdCost, locale)} />}
                  />
                </Divided>
              ))}
            </ListSection>
          ) : null}

          <ListSection title={gt`By trigger`}>
            {review.byTrigger.slice(0, 6).map((row, index) => (
              <Divided key={row.triggerKind} first={index === 0}>
                <ListRowLayout
                  label={triggerLabel(row.triggerKind, gt)}
                  accessory={
                    <RowValue
                      value={formatUsd(row.usdCost, locale)}
                      detail={share(row.shareOfSpend)}
                    />
                  }
                />
              </Divided>
            ))}
          </ListSection>

          <ListSection title={gt`By model`}>
            {review.byModel.slice(0, 6).map((row, index) => (
              <Divided key={row.model} first={index === 0}>
                <ListRowLayout
                  label={row.model}
                  accessory={
                    <RowValue
                      value={formatUsd(row.usdCost, locale)}
                      detail={share(row.shareOfSpend)}
                    />
                  }
                />
              </Divided>
            ))}
          </ListSection>
        </>
      )}
    </>
  );
}

/**
 * The fleet-wide usage audit from `nuko_rsi_telemetry`, as the web's Review my usage dialog shows
 * it: spend, ways to use less, top Bots and routines, spend by trigger and model, and a tap that
 * asks the Bot about it in its chat. Mount it only while open.
 */
export function NukoUsageReviewSheet(props: {
  readonly environmentId: EnvironmentId;
  /** The Bot to ask in chat; without one the sheet only shows the audit. */
  readonly botThreadRef?: ScopedThreadRef | undefined;
  readonly botName?: string | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [windowHours, setWindowHours] = useState<WindowHours>(168);
  const [asking, setAsking] = useState(false);
  const query = useEnvironmentQuery(
    rsiEnvironment.usageReview({ environmentId: props.environmentId, input: { windowHours } }),
  );
  const botShell = useQuietThreadShell(props.botThreadRef ?? null);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const review = query.data;
  const botName = props.botName ?? (botShell?.title.trim() || gt`Bot`);
  const windowLabel = WINDOW_OPTIONS.find((option) => option.value === windowHours)?.label ?? "";

  const askBotInChat = async () => {
    const ref = props.botThreadRef;
    if (ref === undefined || botShell === null || asking) return;
    if (!readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)) return;
    setAsking(true);
    const result = await startTurn({
      environmentId: ref.environmentId,
      input: {
        creationSource: "mobile",
        threadId: ref.threadId,
        modelSelection: botShell.modelSelection,
        message: {
          messageId: MessageId.make(uuidv4()),
          role: "user",
          text: buildUsageReviewChatMessage(review),
          attachments: [],
        },
        runtimeMode: botShell.runtimeMode,
        interactionMode: botShell.interactionMode,
        dispatchMode: "start",
      },
    });
    setAsking(false);
    if (result._tag === "Success") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      props.onClose();
      return;
    }
    // No resend: a second start could ask the Bot twice.
    alertNukoBotFailure({
      title: gt`Could not send usage review request`,
      environmentId: ref.environmentId,
      result,
    });
  };

  return (
    <Sheet title={gt`Review my usage`} onClose={props.onClose} dismissDisabled={asking}>
      <SheetScrollView
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 12, gap: 24 }}
        refreshControl={
          <RefreshControl
            refreshing={query.isPending && review !== null}
            onRefresh={query.refresh}
          />
        }
      >
        <View className="gap-3">
          <Text textRole="footnote" className="px-2 text-foreground-muted">
            <T>What's using the most, and how could my Bots and routines use less?</T>
          </Text>
          <SegmentedControl
            size="compact"
            options={WINDOW_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
            selected={windowHours}
            onSelect={setWindowHours}
          />
        </View>

        {query.error !== null ? (
          <View className="flex-row items-start gap-3 rounded-2xl border border-danger-border bg-danger px-3.5 py-3">
            <SymbolView
              name="exclamationmark.triangle"
              size={16}
              tintColorClassName="accent-danger-foreground"
            />
            <Text selectable textRole="footnote" className="min-w-0 flex-1 text-danger-foreground">
              {query.error}
            </Text>
          </View>
        ) : review === null ? (
          <Text textRole="footnote" className="px-2 text-foreground-muted">
            <T>Loading fleet usage telemetry…</T>
          </Text>
        ) : (
          <UsageReviewBody review={review} windowLabel={windowLabel} />
        )}

        {props.botThreadRef !== undefined && botShell !== null && canOperate ? (
          <Button
            tone="primary"
            fullWidth
            icon="bubble.left"
            loading={asking}
            label={gt`Ask ${{ bot: botName }} in chat`}
            onPress={() => void askBotInChat()}
          />
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}
