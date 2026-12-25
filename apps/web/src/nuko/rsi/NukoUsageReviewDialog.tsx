import { buildUsageReviewChatMessage, formatRsiPercent } from "@t3tools/client-runtime/nuko/rsi";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { RsiTelemetryTriggerKind } from "@t3tools/contracts/nuko/rsi";
import { formatCount, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BarChart3Icon,
  InfoIcon,
  MessageSquareIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { toastManager } from "~/components/ui/toast";
import { cn, newMessageId } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { rsiEnvironment } from "./state";

const WINDOW_OPTIONS = [
  { hours: 24, label: "24h" },
  { hours: 168, label: "7d" },
  { hours: 720, label: "30d" },
] as const;

function triggerLabel(kind: RsiTelemetryTriggerKind, gt: ReturnType<typeof useGT>): string {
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

/**
 * One-click fleet-wide usage audit dialog backed directly by `nuko_rsi_telemetry`.
 * Shows top Bots, routines, triggers, models, actionable ways to use less, and a one-click
 * action to ask the active Bot in chat.
 */
export function NukoUsageReviewDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  /** Optional active Bot thread so the user can ask it to review usage in chat. */
  readonly botThreadRef?: ScopedThreadRef | undefined;
  readonly botName?: string | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [windowHours, setWindowHours] = useState<number>(168);
  const [asking, setAsking] = useState(false);

  const query = useEnvironmentQuery(
    props.open
      ? rsiEnvironment.usageReview({
          environmentId: props.environmentId,
          input: { windowHours },
        })
      : null,
    m,
  );
  const botShell = useQuietThreadShell(props.botThreadRef ?? null);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  const review = query.data;
  const botName = props.botName ?? botShell?.title.trim() ?? gt`Bot`;

  const askBotInChat = async () => {
    if (props.botThreadRef === undefined || botShell === null) return;
    setAsking(true);
    const result = await startTurn({
      environmentId: props.botThreadRef.environmentId,
      input: {
        threadId: props.botThreadRef.threadId,
        modelSelection: botShell.modelSelection,
        message: {
          messageId: newMessageId(),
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
      props.onOpenChange(false);
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`Could not send usage review request`,
    });
  };

  const windowLabel = windowHours === 168 ? "7d" : windowHours === 720 ? "30d" : `${windowHours}h`;

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex items-center gap-2">
                <BarChart3Icon aria-hidden className="size-4 text-muted-foreground" />
                <DialogTitle>
                  <T>Review my usage</T>
                </DialogTitle>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>What's using the most, and how could my Bots and routines use less?</T>
              </p>
            </div>
            <div className="flex items-center gap-1">
              {WINDOW_OPTIONS.map((option) => (
                <Button
                  key={option.hours}
                  size="xs"
                  variant={windowHours === option.hours ? "secondary" : "ghost"}
                  onClick={() => setWindowHours(option.hours)}
                >
                  {option.label}
                </Button>
              ))}
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Refresh usage review`}
                onClick={query.refresh}
              >
                <RefreshCwIcon className="size-3.5" />
              </Button>
            </div>
          </div>
        </DialogHeader>

        <DialogPanel>
          {query.error !== null ? (
            <div className="flex flex-col gap-2 rounded-xl border border-destructive/35 bg-destructive/5 p-3 text-xs">
              <div className="flex items-start gap-2 text-destructive-foreground">
                <AlertTriangleIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{query.error}</span>
              </div>
            </div>
          ) : review === null ? (
            <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3 py-4 text-xs text-muted-foreground">
              <T>Loading fleet usage telemetry…</T>
            </p>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-xl border border-border/50 bg-foreground/[0.025] p-2.5 dark:bg-white/[0.03]">
                  <p className="text-3xs text-muted-foreground">
                    <T>
                      Spend (<Var>{windowLabel}</Var>)
                    </T>
                  </p>
                  <p className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                    {formatUsd(review.totalUsdCost, locale)}
                  </p>
                  <p className="text-2xs tabular-nums text-muted-foreground">
                    {gt`${{ tokens: formatTokens(review.totalTokens, locale) }} tokens`}
                  </p>
                </div>
                <div className="rounded-xl border border-border/50 bg-foreground/[0.025] p-2.5 dark:bg-white/[0.03]">
                  <p className="text-3xs text-muted-foreground">
                    <T>Last 24h</T>
                  </p>
                  <p className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                    {formatUsd(review.todayUsdCost, locale)}
                  </p>
                  <p className="text-2xs tabular-nums text-muted-foreground">
                    {gt`${{ tokens: formatTokens(review.todayTokens, locale) }} tokens`}
                  </p>
                </div>
                <div className="rounded-xl border border-border/50 bg-foreground/[0.025] p-2.5 dark:bg-white/[0.03]">
                  <p className="text-3xs text-muted-foreground">
                    <T>Cache hit rate</T>
                  </p>
                  <p className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                    {formatRsiPercent(review.cacheHitRate)}
                  </p>
                  <p className="text-2xs tabular-nums text-success-foreground">
                    {gt`${{ saved: formatUsd(review.cacheSavingsUsd, locale) }} saved`}
                  </p>
                </div>
                <div className="rounded-xl border border-border/50 bg-foreground/[0.025] p-2.5 dark:bg-white/[0.03]">
                  <p className="text-3xs text-muted-foreground">
                    <T>Fleet turns</T>
                  </p>
                  <p className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                    {formatCount(review.totalTurns, locale)}
                  </p>
                  <p className="text-2xs tabular-nums text-muted-foreground">
                    {gt`${{ bots: review.byBot.length }} Bots active`}
                  </p>
                </div>
              </div>

              {review.suggestions.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <h4 className="text-xs font-semibold text-foreground">
                    <T>Ways to use less</T>
                  </h4>
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {review.suggestions.map((item) => (
                      <li
                        key={item.id}
                        className={cn(
                          "flex items-start gap-2 rounded-xl border px-3 py-2 text-xs",
                          item.severity === "warning"
                            ? "border-warning/40 bg-warning-surface/30"
                            : "border-border/50 bg-foreground/[0.02] dark:bg-white/[0.025]",
                        )}
                      >
                        {item.severity === "warning" ? (
                          <AlertTriangleIcon
                            aria-hidden
                            className="mt-0.5 size-3.5 shrink-0 text-warning"
                          />
                        ) : (
                          <InfoIcon
                            aria-hidden
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                          />
                        )}
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="font-medium text-foreground">{item.title}</span>
                          <span className="text-2xs leading-relaxed text-muted-foreground">
                            {item.detail}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {review.totalTurns === 0 ? (
                <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3 py-3 text-xs text-muted-foreground">
                  <T>
                    No Bot telemetry recorded in this window yet. Spend across Bots, routines, and
                    models appears here automatically as turns finish.
                  </T>
                </p>
              ) : (
                <>
                  <div className="flex flex-col gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] p-3 dark:bg-white/[0.025]">
                    <h4 className="text-xs font-semibold text-foreground">
                      <T>Top Bots</T>
                    </h4>
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead className="border-b border-border/45 text-2xs text-muted-foreground">
                          <tr>
                            <th className="py-1 pr-3 font-medium">
                              <T>Bot</T>
                            </th>
                            <th className="px-2 py-1 text-right font-medium">
                              <T>Turns</T>
                            </th>
                            <th className="px-2 py-1 text-right font-medium">
                              <T>Tokens</T>
                            </th>
                            <th className="px-2 py-1 text-right font-medium">
                              <T>Cache</T>
                            </th>
                            <th className="py-1 pl-2 text-right font-medium">
                              <T>Spend</T>
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border/30 tabular-nums">
                          {review.byBot.map((bot) => (
                            <tr key={bot.botThreadId}>
                              <td className="py-1.5 pr-3 font-medium text-foreground">
                                {bot.botName}
                              </td>
                              <td className="px-2 py-1.5 text-right text-muted-foreground">
                                {formatCount(bot.turns, locale)}
                              </td>
                              <td className="px-2 py-1.5 text-right text-muted-foreground">
                                {formatTokens(bot.totalTokens, locale)}
                              </td>
                              <td className="px-2 py-1.5 text-right text-muted-foreground">
                                {formatRsiPercent(bot.cacheHitRate)}
                              </td>
                              <td className="py-1.5 pl-2 text-right font-medium text-foreground">
                                {formatUsd(bot.usdCost, locale)}{" "}
                                <span className="text-2xs font-normal text-muted-foreground">
                                  ({Math.round(bot.shareOfSpend * 100)}%)
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {review.topRoutines.length > 0 ? (
                    <div className="flex flex-col gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] p-3 dark:bg-white/[0.025]">
                      <h4 className="text-xs font-semibold text-foreground">
                        <T>Top routines</T>
                      </h4>
                      <div className="overflow-x-auto">
                        <table className="w-full border-collapse text-left text-xs">
                          <thead className="border-b border-border/45 text-2xs text-muted-foreground">
                            <tr>
                              <th className="py-1 pr-3 font-medium">
                                <T>Routine</T>
                              </th>
                              <th className="px-2 py-1 font-medium">
                                <T>Away pause</T>
                              </th>
                              <th className="px-2 py-1 text-right font-medium">
                                <T>Runs</T>
                              </th>
                              <th className="py-1 pl-2 text-right font-medium">
                                <T>Spend</T>
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border/30 tabular-nums">
                            {review.topRoutines.map((routine) => (
                              <tr key={routine.taskId}>
                                <td className="py-1.5 pr-3">
                                  <div className="flex flex-col">
                                    <span className="font-medium text-foreground">
                                      {routine.title}
                                    </span>
                                    <span className="text-2xs text-muted-foreground">
                                      {routine.botName}
                                    </span>
                                  </div>
                                </td>
                                <td className="px-2 py-1.5">
                                  {routine.pausedWhileAway ? (
                                    <Badge size="sm" variant="warning">
                                      <T>Paused while away</T>
                                    </Badge>
                                  ) : routine.pauseWhenAway ? (
                                    <Badge size="sm" variant="secondary">
                                      <T>Pauses while away</T>
                                    </Badge>
                                  ) : (
                                    <Badge size="sm" variant="outline">
                                      <T>Stays on</T>
                                    </Badge>
                                  )}
                                </td>
                                <td className="px-2 py-1.5 text-right text-muted-foreground">
                                  {formatCount(routine.runs, locale)}
                                </td>
                                <td className="py-1.5 pl-2 text-right font-medium text-foreground">
                                  {formatUsd(routine.usdCost, locale)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ) : null}

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] p-3 dark:bg-white/[0.025]">
                      <h4 className="text-xs font-semibold text-foreground">
                        <T>By trigger</T>
                      </h4>
                      <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs tabular-nums">
                        {review.byTrigger.slice(0, 6).map((row) => (
                          <li
                            key={row.triggerKind}
                            className="flex items-center justify-between gap-2"
                          >
                            <span className="truncate text-foreground/90">
                              {triggerLabel(row.triggerKind, gt)}
                            </span>
                            <span className="shrink-0 text-muted-foreground">
                              {formatUsd(row.usdCost, locale)} ({Math.round(row.shareOfSpend * 100)}
                              %)
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <div className="flex flex-col gap-2 rounded-xl border border-border/55 bg-foreground/[0.02] p-3 dark:bg-white/[0.025]">
                      <h4 className="text-xs font-semibold text-foreground">
                        <T>By model</T>
                      </h4>
                      <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs tabular-nums">
                        {review.byModel.slice(0, 6).map((row) => (
                          <li key={row.model} className="flex items-center justify-between gap-2">
                            <span className="min-w-0 truncate font-mono text-2xs text-foreground/90">
                              {row.model}
                            </span>
                            <span className="shrink-0 text-muted-foreground">
                              {formatUsd(row.usdCost, locale)} ({Math.round(row.shareOfSpend * 100)}
                              %)
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </DialogPanel>

        <DialogFooter>
          {props.botThreadRef !== undefined && botShell !== null && canOperate ? (
            <Button
              size="sm"
              variant="default"
              className="sm:mr-auto"
              disabled={asking}
              onClick={() => void askBotInChat()}
            >
              <MessageSquareIcon className="size-3.5" />
              <T>
                Ask <Var>{botName}</Var> in chat
              </T>
            </Button>
          ) : null}
          <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
            <T>Close</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
