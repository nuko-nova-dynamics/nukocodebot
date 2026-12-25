import { useAtomValue } from "@effect/atom-react";
import {
  canApproveOrRejectImprovement,
  canRollbackRsiImprovement,
  formatRsiDelta,
  formatRsiPercent,
  groupPolicyCheckpoints,
  isRsiAwaitingOwnerDecision,
  partitionRsiImprovements,
  summarizeRsiEfficiency,
  summarizeRsiSnapshot,
  type PolicyCheckpointSummary,
} from "@t3tools/client-runtime/nuko/rsi";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  NukoRsiUpdateBudgetInput,
  RsiDreamReport,
  RsiEvalSuite,
  RsiImprovement,
  RsiPolicyKind,
  RsiWeakness,
} from "@t3tools/contracts/nuko/rsi";
import { formatCount, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  BarChart3Icon,
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  Maximize2Icon,
  MoonIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import { RelativeTime } from "~/components/RelativeTime";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "~/components/ui/popover";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  isSafeExternalUrl,
  NukoBotRsiObservatory,
  RSI_POLICY_KINDS,
  rsiDeltaToneClass,
  rsiDomainLabel,
  rsiDreamStatusLabel,
  rsiEvalSuiteLabel,
  rsiPolicyKindLabel,
  rsiRiskTierLabel,
  rsiStageDotClass,
  rsiStageLabel,
  rsiVerifierVerdictLabel,
  rsiWeaknessSourceLabel,
  sortRsiWeaknesses,
  summarizeKnowledgeCounts,
  type RsiActions,
  type RsiObservatoryTab,
  type RsiPermissions,
} from "./NukoBotRsiObservatory";
import { NukoUsageReviewDialog } from "./NukoUsageReviewDialog";
import { rsiEnvironment } from "./state";

const PANEL_EXPERIMENT_LIMIT = 5;
const PANEL_WEAKNESS_LIMIT = 5;

/**
 * Live attention check for the Bot panel's Growth tab indicator dot.
 * Shares the same subscription atom family as `NukoBotRsiTab`.
 */
export function useRsiNeedsAttention(threadRef: ScopedThreadRef | null): boolean {
  const m = useMessages();
  const query = useEnvironmentQuery(
    threadRef === null
      ? null
      : rsiEnvironment.live({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        }),
    m,
  );
  return summarizeRsiSnapshot(query.data).needsAttention;
}

function useRsiActionsAndPermissions(threadRef: ScopedThreadRef): {
  readonly actions: RsiActions;
  readonly permissions: RsiPermissions;
} {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;

  const decideCmd = useAtomCommand(rsiEnvironment.decideImprovement, {
    label: "rsi decide improvement",
  });
  const dismissCmd = useAtomCommand(rsiEnvironment.dismissWeakness, {
    label: "rsi dismiss weakness",
  });
  const rollbackCmd = useAtomCommand(rsiEnvironment.rollbackPolicy, {
    label: "rsi rollback policy",
  });
  const runEvalCmd = useAtomCommand(rsiEnvironment.runEval, {
    label: "rsi run eval",
  });
  const updateBudgetCmd = useAtomCommand(rsiEnvironment.updateBudget, {
    label: "rsi update budget",
  });

  const canDecide = useAtomValue(rsiEnvironment.decideImprovement.permissionAtom(environmentId));
  const canDismiss = useAtomValue(rsiEnvironment.dismissWeakness.permissionAtom(environmentId));
  const canRollback = useAtomValue(rsiEnvironment.rollbackPolicy.permissionAtom(environmentId));
  const canRunEval = useAtomValue(rsiEnvironment.runEval.permissionAtom(environmentId));
  const canUpdateBudget = useAtomValue(rsiEnvironment.updateBudget.permissionAtom(environmentId));

  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [runningEval, setRunningEval] = useState(false);
  const [savingBudget, setSavingBudget] = useState(false);

  const clearBusyKey = (key: string) => {
    setBusyIds((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  };

  const trackBusy = <T,>(key: string, work: () => Promise<T>): Promise<T> => {
    setBusyIds((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
    return work().finally(() => clearBusyKey(key));
  };

  const decideImprovement = (
    improvementId: string,
    decision: "approve" | "reject" | "rollback",
    reason?: string,
  ): Promise<boolean> =>
    trackBusy(improvementId, async () => {
      const result = await decideCmd({
        environmentId,
        input: {
          threadId,
          improvementId,
          decision,
          ...(reason === undefined ? {} : { reason }),
        },
      });
      if (result._tag !== "Success") return false;
      toastManager.add({
        type: "success",
        title:
          decision === "approve"
            ? gt`Improvement approved`
            : decision === "reject"
              ? gt`Improvement rejected`
              : gt`Improvement rolled back`,
      });
      return true;
    });

  const dismissWeakness = (weaknessId: string, reopen?: boolean): Promise<boolean> =>
    trackBusy(weaknessId, async () => {
      const result = await dismissCmd({
        environmentId,
        input: {
          threadId,
          weaknessId,
          ...(reopen === undefined ? {} : { reopen }),
        },
      });
      if (result._tag !== "Success") return false;
      toastManager.add({
        type: "success",
        title: reopen === true ? gt`Weakness reopened` : gt`Weakness dismissed`,
      });
      return true;
    });

  const rollbackPolicy = (policyKind: RsiPolicyKind, version: number): Promise<boolean> =>
    trackBusy(`policy:${policyKind}:${version}`, async () => {
      const result = await rollbackCmd({
        environmentId,
        input: { threadId, policyKind, version },
      });
      if (result._tag !== "Success") return false;
      toastManager.add({
        type: "success",
        title: gt`Rolled back ${{ policy: rsiPolicyKindLabel(policyKind, gt) }} to v${{ version }}`,
      });
      return true;
    });

  const runEval = (suite: RsiEvalSuite): Promise<boolean> => {
    setRunningEval(true);
    return runEvalCmd({
      environmentId,
      input: { threadId, suite },
    })
      .then((result) => {
        if (result._tag !== "Success") return false;
        toastManager.add({
          type: "success",
          title: gt`${{ suite: rsiEvalSuiteLabel(suite, gt) }} eval finished`,
          description: gt`Score ${{ score: formatRsiPercent(result.value.candidateScore) }} (${{ delta: formatRsiDelta(result.value.deltaScore, gt`no measurable change`) }})`,
        });
        return true;
      })
      .finally(() => setRunningEval(false));
  };

  const updateBudget = (patch: Omit<NukoRsiUpdateBudgetInput, "threadId">): Promise<boolean> => {
    setSavingBudget(true);
    return updateBudgetCmd({
      environmentId,
      input: { threadId, ...patch },
    })
      .then((result) => {
        if (result._tag !== "Success") return false;
        toastManager.add({
          type: "success",
          title: gt`Saved RSI controls & budgets`,
        });
        return true;
      })
      .finally(() => setSavingBudget(false));
  };

  return {
    actions: {
      decideImprovement,
      dismissWeakness,
      rollbackPolicy,
      runEval,
      updateBudget,
      busyIds,
      runningEval,
      savingBudget,
    },
    permissions: {
      canDecide,
      canDismiss,
      canRollback,
      canRunEval,
      canUpdateBudget,
    },
  };
}

function ImprovementDetailPopover(props: {
  item: RsiImprovement;
  anchor: HTMLElement | null;
  canDecide: boolean;
  canRollback: boolean;
  busy: boolean;
  onDecide: (decision: "approve" | "reject" | "rollback") => Promise<boolean>;
  onClose: () => void;
}) {
  const gt = useGT();
  const { item } = props;
  const awaiting = isRsiAwaitingOwnerDecision(item);
  const showApproveReject = canApproveOrRejectImprovement(item);
  const showRollback = props.canRollback;

  const decide = (decision: "approve" | "reject" | "rollback") => {
    void props.onDecide(decision).then((ok) => {
      if (ok) props.onClose();
    });
  };

  return (
    <PopoverPopup
      anchor={props.anchor}
      side="left"
      align="start"
      sideOffset={20}
      width="md"
      padding="none"
    >
      <div className="flex flex-col">
        <div className="flex items-start justify-between gap-2 px-4 pt-3.5 pb-2.5">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <PopoverTitle className="break-words">{item.title}</PopoverTitle>
            <div className="flex flex-wrap items-center gap-1">
              <Badge size="sm" variant={awaiting ? "warning" : "secondary"}>
                {awaiting ? gt`Awaiting approval` : rsiStageLabel(item.stage, gt)}
              </Badge>
              <Badge size="sm" variant="outline">
                {rsiDomainLabel(item.domain, gt)}
              </Badge>
              <Badge
                size="sm"
                variant={item.riskTier === "protected_control" ? "warning" : "secondary"}
              >
                {rsiRiskTierLabel(item.riskTier, gt)}
              </Badge>
            </div>
          </div>
          <PopoverClose
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Close`}
                className="-mt-1 -mr-1.5 shrink-0"
              >
                <XIcon className="size-3.5" />
              </Button>
            }
          />
        </div>

        <div className="flex flex-col gap-3 px-4 pb-3.5 text-xs">
          <div className="flex flex-col gap-0.5">
            <span className="text-2xs text-muted-foreground">
              <T>Hypothesis</T>
            </span>
            <p className="leading-relaxed break-words text-foreground/90">{item.hypothesis}</p>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-2xs text-muted-foreground">
              <T>Target artifact</T>
            </span>
            <code className="w-fit rounded-md border border-border/50 bg-foreground/[0.03] px-2 py-0.5 font-mono text-2xs break-all text-foreground/85">
              {item.targetArtifact}
            </code>
            {item.changeSummary !== "" ? (
              <p className="text-2xs leading-relaxed text-muted-foreground">{item.changeSummary}</p>
            ) : null}
          </div>

          <div className="grid grid-cols-3 gap-2 rounded-lg border border-border/45 bg-foreground/[0.02] p-2 dark:bg-white/[0.025]">
            <div className="flex flex-col">
              <span className="text-3xs text-muted-foreground">
                <T>Baseline</T>
              </span>
              <span className="font-medium tabular-nums text-foreground">
                {formatRsiPercent(item.baselineScore)}
              </span>
            </div>
            <div className="flex flex-col">
              <span className="text-3xs text-muted-foreground">
                <T>Candidate</T>
              </span>
              <span className="font-medium tabular-nums text-foreground">
                {formatRsiPercent(item.candidateScore)}
              </span>
            </div>
            <div className="flex flex-col">
              <span className="text-3xs text-muted-foreground">
                <T>Delta</T>
              </span>
              <span className={cn("font-medium tabular-nums", rsiDeltaToneClass(item.deltaScore))}>
                {formatRsiDelta(item.deltaScore, gt`no measurable change`)}
              </span>
            </div>
          </div>

          {item.holdoutPassed !== null ? (
            <div className="flex items-center justify-between text-2xs">
              <span className="text-muted-foreground">
                <T>Holdout check</T>
              </span>
              <Badge size="sm" variant={item.holdoutPassed ? "success" : "error"}>
                {item.holdoutPassed ? gt`Passed` : gt`Failed`}
              </Badge>
            </div>
          ) : null}

          <div className="flex flex-col gap-1 rounded-lg border border-border/45 bg-foreground/[0.02] p-2.5 text-2xs dark:bg-white/[0.025]">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <ShieldCheckIcon aria-hidden className="size-3.5 text-icon-muted" />
                <T>Verifier</T>
              </span>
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
            </div>
            {item.verifierModel !== null ? (
              <span className="font-mono text-foreground/85">{item.verifierModel}</span>
            ) : null}
            {item.verifierNotes !== null ? (
              <p className="leading-snug text-muted-foreground">{item.verifierNotes}</p>
            ) : null}
          </div>

          {isSafeExternalUrl(item.prUrl) ? (
            <a
              href={item.prUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex w-fit items-center gap-1 text-2xs font-medium text-info-foreground hover:underline"
            >
              <T>Open pull request</T>
              <ExternalLinkIcon aria-hidden className="size-3" />
            </a>
          ) : null}
        </div>

        {props.canDecide && (showApproveReject || showRollback) ? (
          <div
            className="flex items-center justify-end gap-1.5 border-t border-border/45 px-4 py-2.5"
            data-nuko-request={`${item.id}:${item.stage}`}
          >
            {showRollback ? (
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={props.busy}
                onClick={() => decide("rollback")}
              >
                <RotateCcwIcon className="size-3" />
                <T>Rollback</T>
              </Button>
            ) : null}
            {showApproveReject ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={props.busy}
                  onClick={() => decide("reject")}
                >
                  <XIcon className="size-3" />
                  <T>Reject</T>
                </Button>
                <Button size="xs" disabled={props.busy} onClick={() => decide("approve")}>
                  <CheckIcon className="size-3" />
                  <T>Approve</T>
                </Button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </PopoverPopup>
  );
}

function ApprovalRow(props: {
  item: RsiImprovement;
  canDecide: boolean;
  busy: boolean;
  onDecide: (decision: "approve" | "reject" | "rollback") => Promise<boolean>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [rowElement, setRowElement] = useState<HTMLLIElement | null>(null);
  const { item } = props;

  return (
    <li
      ref={setRowElement}
      className="flex flex-col gap-2 px-2.5 py-2 transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.045]"
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="flex w-full min-w-0 cursor-pointer flex-col gap-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <span className="line-clamp-2 text-xs leading-snug font-medium text-foreground">
            {item.title}
          </span>
          <div className="flex flex-wrap items-center gap-1">
            <Badge size="sm" variant="secondary">
              {rsiDomainLabel(item.domain, gt)}
            </Badge>
            <Badge size="sm" variant={item.riskTier === "protected_control" ? "warning" : "info"}>
              {rsiRiskTierLabel(item.riskTier, gt)}
            </Badge>
            {item.deltaScore !== null ? (
              <span
                className={cn(
                  "ml-auto text-2xs font-medium tabular-nums",
                  rsiDeltaToneClass(item.deltaScore),
                )}
              >
                {formatRsiDelta(item.deltaScore, gt`no measurable change`)}
              </span>
            ) : null}
          </div>
        </PopoverTrigger>
        <ImprovementDetailPopover
          item={item}
          anchor={rowElement}
          canDecide={props.canDecide}
          canRollback={false}
          busy={props.busy}
          onDecide={props.onDecide}
          onClose={() => setOpen(false)}
        />
      </Popover>

      <div className="flex items-center gap-1.5" data-nuko-request={`${item.id}:${item.stage}`}>
        <Button
          size="xs"
          className="flex-1"
          disabled={!props.canDecide || props.busy}
          onClick={() => void props.onDecide("approve")}
        >
          <CheckIcon className="size-3" />
          <T>Approve</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          className="flex-1"
          disabled={!props.canDecide || props.busy}
          onClick={() => void props.onDecide("reject")}
        >
          <XIcon className="size-3" />
          <T>Reject</T>
        </Button>
      </div>
    </li>
  );
}

function ExperimentRow(props: {
  item: RsiImprovement;
  canDecide: boolean;
  canRollback: boolean;
  busy: boolean;
  onDecide: (decision: "approve" | "reject" | "rollback") => Promise<boolean>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [rowElement, setRowElement] = useState<HTMLLIElement | null>(null);
  const { item } = props;
  const awaiting = isRsiAwaitingOwnerDecision(item);

  return (
    <li
      ref={setRowElement}
      className="flex items-center transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.055] has-[[data-popup-open]]:bg-black/[0.045] dark:has-[[data-popup-open]]:bg-white/[0.07]"
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <span
            aria-hidden
            className={cn("size-2 shrink-0 rounded-full", rsiStageDotClass(item.stage, awaiting))}
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-xs leading-snug font-medium text-foreground/90">
              {item.title}
            </span>
            <span className="truncate text-2xs leading-tight text-muted-foreground">
              {rsiDomainLabel(item.domain, gt)} · {rsiStageLabel(item.stage, gt)}
            </span>
          </span>
          {item.deltaScore !== null ? (
            <span
              className={cn(
                "shrink-0 text-2xs font-medium tabular-nums",
                rsiDeltaToneClass(item.deltaScore),
              )}
            >
              {formatRsiDelta(item.deltaScore, gt`no measurable change`)}
            </span>
          ) : null}
        </PopoverTrigger>
        <ImprovementDetailPopover
          item={item}
          anchor={rowElement}
          canDecide={props.canDecide}
          canRollback={props.canRollback}
          busy={props.busy}
          onDecide={props.onDecide}
          onClose={() => setOpen(false)}
        />
      </Popover>
    </li>
  );
}

function WeaknessRow(props: {
  weakness: RsiWeakness;
  canDismiss: boolean;
  busy: boolean;
  onDismiss: () => Promise<boolean>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [rowElement, setRowElement] = useState<HTMLLIElement | null>(null);
  const { weakness } = props;

  return (
    <li
      ref={setRowElement}
      className="flex items-center transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.055] has-[[data-popup-open]]:bg-black/[0.045] dark:has-[[data-popup-open]]:bg-white/[0.07]"
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <Badge
            size="sm"
            variant={
              weakness.severity >= 4 ? "error" : weakness.severity >= 3 ? "warning" : "secondary"
            }
          >
            S{weakness.severity}
          </Badge>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-xs leading-snug font-medium text-foreground/90">
              {weakness.title}
            </span>
            <span className="truncate text-2xs leading-tight text-muted-foreground tabular-nums">
              {weakness.frequency}x · {rsiWeaknessSourceLabel(weakness.source, gt)}
            </span>
          </span>
        </PopoverTrigger>
        <PopoverPopup
          anchor={rowElement}
          side="left"
          align="start"
          sideOffset={20}
          width="md"
          padding="none"
        >
          <div className="flex flex-col">
            <div className="flex items-start justify-between gap-2 px-4 pt-3.5 pb-2.5">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <PopoverTitle className="break-words">{weakness.title}</PopoverTitle>
                <p className="text-2xs text-muted-foreground tabular-nums">
                  S{weakness.severity} · {weakness.frequency}x ·{" "}
                  {rsiWeaknessSourceLabel(weakness.source, gt)} ·{" "}
                  {rsiDomainLabel(weakness.domain, gt)}
                </p>
              </div>
              <PopoverClose
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Close`}
                    className="-mt-1 -mr-1.5 shrink-0"
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                }
              />
            </div>

            <div className="flex flex-col gap-2.5 px-4 pb-3.5 text-xs">
              {weakness.evidence !== "" ? (
                <div className="flex flex-col gap-1">
                  <span className="text-2xs text-muted-foreground">
                    <T>Evidence</T>
                  </span>
                  <p className="rounded-lg border border-border/45 bg-foreground/[0.025] px-2.5 py-2 text-2xs leading-relaxed break-words text-foreground/85">
                    {weakness.evidence}
                  </p>
                </div>
              ) : null}
              <div className="flex items-center justify-between text-2xs text-muted-foreground tabular-nums">
                <span>{gt`Priority ${{ score: weakness.priorityScore.toFixed(1) }}`}</span>
                <span>{gt`Failures: ${{ count: weakness.failureCount }}`}</span>
              </div>
            </div>

            {props.canDismiss ? (
              <div className="flex items-center justify-end border-t border-border/45 px-4 py-2.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={props.busy}
                  onClick={() =>
                    void props.onDismiss().then((ok) => {
                      if (ok) setOpen(false);
                    })
                  }
                >
                  <XIcon className="size-3" />
                  <T>Dismiss</T>
                </Button>
              </div>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>
    </li>
  );
}

function PolicyRow(props: {
  summary: PolicyCheckpointSummary;
  canRollback: boolean;
  busyIds: ReadonlySet<string>;
  onRollback: (version: number) => Promise<boolean>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [rowElement, setRowElement] = useState<HTMLLIElement | null>(null);
  const { summary } = props;
  const active = summary.activeCheckpoint;

  return (
    <li
      ref={setRowElement}
      className="flex items-center transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.055] has-[[data-popup-open]]:bg-black/[0.045] dark:has-[[data-popup-open]]:bg-white/[0.07]"
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <span className="truncate text-xs font-medium text-foreground/90">
            {rsiPolicyKindLabel(summary.policyKind, gt)}
          </span>
          <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
            {active === null ? gt`Default` : `v${active.version}`}
          </span>
        </PopoverTrigger>
        <PopoverPopup
          anchor={rowElement}
          side="left"
          align="start"
          sideOffset={20}
          width="md"
          padding="none"
        >
          <div className="flex flex-col">
            <div className="flex items-start justify-between gap-2 px-4 pt-3.5 pb-2.5">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <PopoverTitle>{rsiPolicyKindLabel(summary.policyKind, gt)}</PopoverTitle>
                <p className="text-2xs text-muted-foreground">
                  {active === null ? (
                    <T>Using default parameters</T>
                  ) : (
                    <>
                      v{active.version} · {active.reason}
                    </>
                  )}
                </p>
              </div>
              <PopoverClose
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Close`}
                    className="-mt-1 -mr-1.5 shrink-0"
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                }
              />
            </div>

            <div className="flex flex-col gap-2 px-4 pb-3.5">
              <span className="text-2xs text-muted-foreground">
                <T>Prior checkpoints</T>
              </span>
              {summary.priorCheckpoints.length === 0 ? (
                <p className="text-2xs text-muted-foreground">
                  <T>No earlier checkpoints to roll back to.</T>
                </p>
              ) : (
                <ul className="m-0 max-h-52 list-none divide-y divide-border/35 overflow-y-auto rounded-lg border border-border/45 p-0">
                  {summary.priorCheckpoints.map((checkpoint) => {
                    const busy = props.busyIds.has(
                      `policy:${summary.policyKind}:${checkpoint.version}`,
                    );
                    return (
                      <li
                        key={checkpoint.version}
                        className="flex items-center justify-between gap-2 px-2.5 py-2 text-2xs"
                      >
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="font-mono font-medium text-foreground">
                            v{checkpoint.version}
                          </span>
                          <span className="truncate text-muted-foreground">
                            {checkpoint.reason}
                          </span>
                          <span className="text-3xs text-muted-foreground/80">
                            <RelativeTime timestamp={checkpoint.createdAt} />
                          </span>
                        </div>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!props.canRollback || busy}
                          onClick={() =>
                            void props.onRollback(checkpoint.version).then((ok) => {
                              if (ok) setOpen(false);
                            })
                          }
                        >
                          <RotateCcwIcon className="size-3" />
                          <T>Rollback</T>
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </li>
  );
}

function LatestDreamCard(props: { report: RsiDreamReport; onOpenDreaming: () => void }) {
  const gt = useGT();
  const { report } = props;
  return (
    <button
      type="button"
      onClick={props.onOpenDreaming}
      className="mb-1.5 flex w-full min-w-0 cursor-pointer flex-col gap-1 rounded-xl border border-border/45 bg-foreground/[0.02] px-2.5 py-2 text-left outline-none transition-colors hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:bg-white/[0.025] dark:hover:bg-white/[0.055]"
    >
      <div className="flex w-full min-w-0 items-center justify-between gap-2 text-2xs">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground/90">
          <MoonIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
          <span className="truncate">{gt`Latest dream`}</span>
        </span>
        <span className="shrink-0 text-muted-foreground">
          {rsiDreamStatusLabel(report.status, gt)} · <RelativeTime timestamp={report.createdAt} />
        </span>
      </div>
      <span className="text-2xs text-muted-foreground tabular-nums">
        {gt`${{ learned: report.learnedCount }} learned · ${{ hypotheses: report.hypothesesCount }} hypotheses · ${{ weaknesses: report.weaknessesCount }} weaknesses`}
      </span>
      {report.summary !== "" ? (
        <span className="line-clamp-2 text-2xs leading-snug text-foreground/80">
          {report.summary}
        </span>
      ) : null}
    </button>
  );
}

/**
 * Compact RSI observability tab inside the 280px Bot panel: quick eval score & controls,
 * pending owner approvals, active learning, weaknesses & dreaming, knowledge & policy
 * checkpoints, and spend/history footer, with deep drilldown via `NukoBotRsiObservatory`.
 */
export function NukoBotRsiTab(props: { threadRef: ScopedThreadRef; botName: string }) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [observatoryOpen, setObservatoryOpen] = useState(false);
  const [observatoryTab, setObservatoryTab] = useState<RsiObservatoryTab>("overview");
  const [usageReviewOpen, setUsageReviewOpen] = useState(false);

  const query = useEnvironmentQuery(
    rsiEnvironment.live({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId },
    }),
    m,
  );
  const { actions, permissions } = useRsiActionsAndPermissions(props.threadRef);
  const snapshot = query.data;

  const openObservatory = (tab: RsiObservatoryTab) => {
    setObservatoryTab(tab);
    setObservatoryOpen(true);
  };

  if (snapshot === null) {
    return (
      <div className="px-2.5 py-3">
        {query.error !== null ? (
          <div className="flex flex-col gap-2 rounded-xl border border-destructive/35 bg-destructive/5 p-3 text-xs">
            <div className="flex items-start gap-2 text-destructive-foreground">
              <AlertTriangleIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{query.error}</span>
            </div>
            <div>
              <Button size="xs" variant="outline" onClick={query.refresh}>
                <RefreshCwIcon className="size-3" />
                <T>Retry</T>
              </Button>
            </div>
          </div>
        ) : (
          <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3 py-2.5 text-xs text-muted-foreground dark:bg-white/[0.025]">
            <T>Loading live self-improvement state...</T>
          </p>
        )}
      </div>
    );
  }

  const badges = summarizeRsiSnapshot(snapshot);
  const partitioned = partitionRsiImprovements(snapshot.improvements);
  const weaknesses = sortRsiWeaknesses(snapshot.weaknesses);
  const knowledgeCounts = summarizeKnowledgeCounts(snapshot.knowledge);
  const policyGroups = groupPolicyCheckpoints(snapshot.policyCheckpoints);
  const latestDream = snapshot.dreamReports[0] ?? null;

  const visibleExperiments =
    partitioned.activeLearning.length > 0
      ? partitioned.activeLearning.slice(0, PANEL_EXPERIMENT_LIMIT)
      : partitioned.adopted.slice(0, 3);
  const visibleWeaknesses = weaknesses.open.slice(0, PANEL_WEAKNESS_LIMIT);

  return (
    <>
      <div className="px-2.5 pt-2 pb-1">
        <div className="flex flex-col gap-2 rounded-xl border border-border/50 bg-foreground/[0.025] p-2.5 dark:bg-white/[0.03]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-3xs text-muted-foreground">
                <T>Eval score</T>
              </span>
              <div className="flex items-baseline gap-1.5">
                <span className="text-base leading-none font-semibold tabular-nums text-foreground">
                  {formatRsiPercent(badges.latestScore)}
                </span>
                {badges.scoreDelta !== null ? (
                  <span
                    className={cn(
                      "text-2xs font-medium tabular-nums",
                      rsiDeltaToneClass(badges.scoreDelta),
                    )}
                  >
                    {formatRsiDelta(badges.scoreDelta, gt`no measurable change`)}
                  </span>
                ) : null}
              </div>
            </div>

            <SharedTooltipTrigger
              label={gt`Run evaluation`}
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={gt`Run evaluation`}
                  disabled={!permissions.canRunEval || actions.runningEval}
                  onClick={() => void actions.runEval("all")}
                >
                  <PlayIcon className="size-3.5" />
                </ThreadDetailsControl>
              }
            />
          </div>

          <Button
            size="xs"
            variant="outline"
            className="w-full"
            onClick={() => openObservatory("overview")}
          >
            <Maximize2Icon className="size-3" />
            <T>Open Observatory</T>
          </Button>
        </div>
      </div>

      {partitioned.awaitingApproval.length > 0 ? (
        <ThreadDetailsSection
          headingId="bot-rsi-approvals"
          title={gt`Needs approval`}
          separated={false}
          actions={
            <Badge size="sm" variant="warning">
              {partitioned.awaitingApproval.length}
            </Badge>
          }
        >
          <div className="px-0.5">
            <ul
              aria-label={gt`Improvements awaiting approval`}
              className="m-0 list-none divide-y divide-warning/25 overflow-hidden rounded-xl border border-warning/35 bg-warning-surface/35 p-0"
            >
              {partitioned.awaitingApproval.map((item) => (
                <ApprovalRow
                  key={item.id}
                  item={item}
                  canDecide={permissions.canDecide}
                  busy={actions.busyIds.has(item.id)}
                  onDecide={(decision) => actions.decideImprovement(item.id, decision)}
                />
              ))}
            </ul>
          </div>
        </ThreadDetailsSection>
      ) : null}

      <ThreadDetailsSection
        headingId="bot-rsi-experiments"
        title={gt`Active learning`}
        separated={false}
        actions={
          snapshot.improvements.length > 0 ? (
            <button
              type="button"
              onClick={() => openObservatory("improvements")}
              className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <T>All</T>
              <ChevronRightIcon aria-hidden className="size-3" />
            </button>
          ) : null
        }
      >
        <div className="px-0.5">
          {visibleExperiments.length === 0 ? (
            <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3 py-2.5 text-xs text-muted-foreground dark:bg-white/[0.025]">
              <T>No active experiments right now.</T>
            </p>
          ) : (
            <ul
              aria-label={gt`Active learning and experiments`}
              className="m-0 list-none divide-y divide-border/35 overflow-hidden rounded-xl border border-border/45 bg-foreground/[0.025] p-0 dark:bg-white/[0.03]"
            >
              {visibleExperiments.map((item) => (
                <ExperimentRow
                  key={item.id}
                  item={item}
                  canDecide={permissions.canDecide}
                  canRollback={canRollbackRsiImprovement(item, snapshot)}
                  busy={actions.busyIds.has(item.id)}
                  onDecide={(decision) => actions.decideImprovement(item.id, decision)}
                />
              ))}
            </ul>
          )}
        </div>
      </ThreadDetailsSection>

      <ThreadDetailsSection
        headingId="bot-rsi-weaknesses"
        title={gt`Weaknesses & dreaming`}
        separated={false}
        actions={
          weaknesses.open.length > 0 || latestDream !== null ? (
            <button
              type="button"
              onClick={() => openObservatory("dreaming")}
              className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <T>All</T>
              <ChevronRightIcon aria-hidden className="size-3" />
            </button>
          ) : null
        }
      >
        <div className="px-0.5">
          {latestDream !== null ? (
            <LatestDreamCard
              report={latestDream}
              onOpenDreaming={() => openObservatory("dreaming")}
            />
          ) : null}

          {visibleWeaknesses.length === 0 ? (
            latestDream === null ? (
              <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3 py-2.5 text-xs text-muted-foreground dark:bg-white/[0.025]">
                <T>No open weaknesses identified yet.</T>
              </p>
            ) : null
          ) : (
            <ul
              aria-label={gt`Identified weaknesses`}
              className="m-0 list-none divide-y divide-border/35 overflow-hidden rounded-xl border border-border/45 bg-foreground/[0.025] p-0 dark:bg-white/[0.03]"
            >
              {visibleWeaknesses.map((weakness) => (
                <WeaknessRow
                  key={weakness.id}
                  weakness={weakness}
                  canDismiss={permissions.canDismiss}
                  busy={actions.busyIds.has(weakness.id)}
                  onDismiss={() => actions.dismissWeakness(weakness.id, false)}
                />
              ))}
            </ul>
          )}
        </div>
      </ThreadDetailsSection>

      <ThreadDetailsSection
        headingId="bot-rsi-knowledge"
        title={gt`Knowledge & policies`}
        separated={false}
        actions={
          <button
            type="button"
            onClick={() => openObservatory("knowledge")}
            className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <T>Inspect</T>
            <ChevronRightIcon aria-hidden className="size-3" />
          </button>
        }
      >
        <div className="flex flex-col gap-1.5 px-0.5">
          <button
            type="button"
            onClick={() => openObservatory("knowledge")}
            className="grid w-full cursor-pointer grid-cols-3 divide-x divide-border/40 rounded-xl border border-border/45 bg-foreground/[0.02] py-2 text-center outline-none transition-colors hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:bg-white/[0.025] dark:hover:bg-white/[0.055]"
          >
            <span className="flex flex-col px-1">
              <span className="text-xs font-semibold tabular-nums text-foreground">
                {formatCount(knowledgeCounts.active, locale)}
              </span>
              <span className="truncate text-3xs text-muted-foreground">
                <T>Active</T>
              </span>
            </span>
            <span className="flex flex-col px-1">
              <span
                className={cn(
                  "text-xs font-semibold tabular-nums",
                  knowledgeCounts.contradicted > 0
                    ? "text-destructive-foreground"
                    : "text-foreground",
                )}
              >
                {formatCount(knowledgeCounts.contradicted, locale)}
              </span>
              <span className="truncate text-3xs text-muted-foreground">
                <T>Conflicts</T>
              </span>
            </span>
            <span className="flex flex-col px-1">
              <span
                className={cn(
                  "text-xs font-semibold tabular-nums",
                  knowledgeCounts.stale > 0 ? "text-warning-foreground" : "text-foreground",
                )}
              >
                {formatCount(knowledgeCounts.stale, locale)}
              </span>
              <span className="truncate text-3xs text-muted-foreground">
                <T>Stale</T>
              </span>
            </span>
          </button>

          <ul
            aria-label={gt`Active policy versions`}
            className="m-0 list-none divide-y divide-border/35 overflow-hidden rounded-xl border border-border/45 bg-foreground/[0.025] p-0 dark:bg-white/[0.03]"
          >
            {RSI_POLICY_KINDS.map((kind) => (
              <PolicyRow
                key={kind}
                summary={policyGroups[kind]}
                canRollback={permissions.canRollback}
                busyIds={actions.busyIds}
                onRollback={(version) => actions.rollbackPolicy(kind, version)}
              />
            ))}
          </ul>
        </div>
      </ThreadDetailsSection>

      <ThreadDetailsSection
        headingId="bot-rsi-costs"
        title={gt`Costs & history`}
        separated={false}
        actions={
          <button
            type="button"
            onClick={() => openObservatory("costs")}
            className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <T>Controls</T>
            <ChevronRightIcon aria-hidden className="size-3" />
          </button>
        }
      >
        <div className="px-0.5">
          <div className="flex flex-col gap-2 rounded-xl border border-border/45 bg-foreground/[0.02] px-2.5 py-2 text-2xs dark:bg-white/[0.025]">
            <div className="flex items-center justify-between gap-2 tabular-nums">
              <span className="text-muted-foreground">
                <T>24h est. spend</T>
              </span>
              <span className="font-medium text-foreground">
                {formatTokens(snapshot.telemetry.todayTokens, locale)} ·{" "}
                {formatUsd(snapshot.telemetry.todayUsdCost, locale)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 tabular-nums">
              <span className="text-muted-foreground">
                <T>7d est. spend</T>
              </span>
              <span className="font-medium text-foreground">
                {formatTokens(snapshot.telemetry.totalTokens, locale)} ·{" "}
                {formatUsd(snapshot.telemetry.totalUsdCost, locale)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 tabular-nums">
              <span className="text-muted-foreground">
                <T>Daily RSI exp. limit</T>
              </span>
              <span className="font-medium text-foreground">
                {formatTokens(snapshot.budget.dailyTokenBudget, locale)} ·{" "}
                {formatUsd(snapshot.budget.dailyUsdBudget, locale)}
              </span>
            </div>
            <p className="text-3xs leading-snug text-muted-foreground/85">
              <T>
                Dollar figures are API list-price estimates. Daily limits cap RSI experiment spend
                only.
              </T>
            </p>
            {(() => {
              const eff = summarizeRsiEfficiency(snapshot);
              return (
                <>
                  <div className="flex items-center justify-between gap-2 tabular-nums">
                    <span className="text-muted-foreground">
                      <T>Cache hit & est. saved</T>
                    </span>
                    <span className="font-medium text-success-foreground">
                      {formatRsiPercent(eff.cacheHitRate)} ·{" "}
                      {formatUsd(eff.cacheSavingsUsd, locale)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 tabular-nums">
                    <span className="text-muted-foreground">
                      <T>Avoided work</T>
                    </span>
                    <span className="font-medium text-foreground">
                      {formatCount(eff.avoidedWorkCount, locale)} ·{" "}
                      {formatTokens(eff.measuredTokensSaved + eff.estimatedTokensSaved, locale)}
                    </span>
                  </div>
                </>
              );
            })()}
            <div className="grid grid-cols-3 divide-x divide-border/40 border-t border-border/40 pt-1.5 text-center tabular-nums">
              <span className="flex flex-col px-1">
                <span className="font-semibold text-success-foreground">
                  {formatCount(partitioned.adopted.length, locale)}
                </span>
                <span className="truncate text-3xs text-muted-foreground">
                  <T>Adopted</T>
                </span>
              </span>
              <span className="flex flex-col px-1">
                <span className="font-semibold text-muted-foreground">
                  {formatCount(partitioned.rejected.length, locale)}
                </span>
                <span className="truncate text-3xs text-muted-foreground">
                  <T>Rejected</T>
                </span>
              </span>
              <span className="flex flex-col px-1">
                <span
                  className={cn(
                    "font-semibold",
                    partitioned.rolledBack.length > 0
                      ? "text-destructive-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {formatCount(partitioned.rolledBack.length, locale)}
                </span>
                <span className="truncate text-3xs text-muted-foreground">
                  <T>Reverted</T>
                </span>
              </span>
            </div>
            <Button
              size="xs"
              variant="outline"
              className="w-full"
              onClick={() => setUsageReviewOpen(true)}
            >
              <BarChart3Icon className="size-3" />
              <T>Review my usage</T>
            </Button>
          </div>
        </div>
      </ThreadDetailsSection>

      <NukoUsageReviewDialog
        open={usageReviewOpen}
        onOpenChange={setUsageReviewOpen}
        environmentId={props.threadRef.environmentId}
        botThreadRef={props.threadRef}
        botName={props.botName}
      />

      <NukoBotRsiObservatory
        open={observatoryOpen}
        onOpenChange={setObservatoryOpen}
        activeTab={observatoryTab}
        onActiveTabChange={setObservatoryTab}
        botName={props.botName}
        snapshot={snapshot}
        actions={actions}
        permissions={permissions}
        environmentId={props.threadRef.environmentId}
        onOpenUsageReview={() => {
          setObservatoryOpen(false);
          setUsageReviewOpen(true);
        }}
      />
    </>
  );
}
