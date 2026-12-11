import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { approvalTextParts } from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  CircleXIcon,
  CpuIcon,
  type LucideIcon,
} from "lucide-react";
import { use, type ReactNode } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineBot,
  type TimelineRow,
} from "../chat/timelineRowContext";
import { nukoWorkerLineState, type NukoWorkerLineState } from "~/nuko/botUi/botActions.logic"; // nuko:
import { NukoBotReplyMark } from "~/nuko/botUi/NukoBotChat"; // nuko:
import { NukoBotPresenceRow } from "~/nuko/botUi/NukoBotPresence"; // nuko:
import { type NukoBotStep } from "~/nuko/botUi/botSteps.logic"; // nuko:
import { NukoBotStatusGlyph } from "~/nuko/botUi/NukoBotSteps"; // nuko:
import { NukoDecisionResolved } from "~/nuko/botUi/NukoDecisionCard"; // nuko:
import { BotAvatar } from "./BotAvatar";
import { nukoApprovalOutcomeText, nukoBotTurnFoldLabel } from "./botTimelineRows.logic";

export { nukoApprovalOutcomeText };

/** Marks the Bot's reply, which Nuko sets in a bubble; the chat header names the Bot. */
export function BotReplyHeader() {
  return <NukoBotReplyMark />;
}

const WAITING = { kind: "waiting" } as const;

export function BotPresenceTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "bot-presence" }>;
}) {
  const { bot } = use(TimelineRowCtx);
  // A Bot asking you a question waits on your answer.
  const { awaitingUser } = use(TimelineRowActivityCtx);
  if (bot === null) return null;
  return (
    // Keyed by Bot, so a reused row starts with the other Bot's step list closed.
    <NukoBotPresenceRow
      key={bot.threadId}
      threadId={bot.threadId}
      avatar={bot.avatar}
      presence={awaitingUser ? WAITING : row.presence}
      steps={row.steps}
    />
  );
}

/** A worker's state as one word with an icon. Only "Needs you" takes the accent; an error keeps its own color. */
function WorkerState(props: { state: NukoWorkerLineState | null }) {
  const word = (icon: LucideIcon, text: ReactNode, tone?: "accent" | "error") => {
    const Icon = icon;
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1",
          tone === "accent"
            ? "text-(--nk-accent)"
            : tone === "error"
              ? "text-destructive-foreground"
              : "text-(--nk-ink-2)",
        )}
      >
        <Icon aria-hidden strokeWidth={1.75} className="size-3.5" />
        {text}
      </span>
    );
  };
  switch (props.state) {
    case "working":
      return word(CircleDashedIcon, <T context="a worker thread is still running">Working</T>);
    case "needs-you":
      return word(
        CircleAlertIcon,
        <T context="a worker thread waits for the user">Needs you</T>,
        "accent",
      );
    case "finished":
      return word(CircleCheckIcon, <T context="a worker thread's run ended">Done</T>);
    case "failed":
      return word(
        CircleXIcon,
        <T context="a worker thread's run ended with an error">Failed</T>,
        "error",
      );
    case "stopped":
      return word(
        CircleSlashIcon,
        <T context="a worker thread was stopped before it finished">Stopped</T>,
      );
    case null:
      return null;
  }
}

/** One worker in an open fold: the Bot's avatar, the worker's title, its state, and its machine. */
function FoldWorkerLine(props: {
  bot: TimelineBot;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  title: string | null;
  onOpen: () => void;
}) {
  const worker = useQuietThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const machine = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(
    worker?.environmentId ?? props.environmentId,
  )?.target.label;
  const title = worker?.title ?? props.title;
  return (
    <li>
      <button
        type="button"
        onClick={props.onOpen}
        className="flex w-full min-w-0 items-center gap-2.5 rounded-xs px-2 py-1.5 text-left text-sm outline-none hover:bg-(--nk-hover) focus-visible:ring-2 focus-visible:ring-(--nk-accent) focus-visible:ring-inset"
      >
        <span aria-hidden className="flex size-5 shrink-0 items-center justify-center">
          <BotAvatar
            threadId={props.bot.threadId}
            choice={props.bot.avatar}
            state="idle"
            size={20}
          />
        </span>
        <span className="min-w-0 flex-1 truncate font-medium text-(--nk-ink)">
          {title ?? <T>Worker</T>}
        </span>
        <WorkerState state={nukoWorkerLineState(worker)} />
        {machine === undefined ? null : (
          <span className="nk-meta hidden shrink-0 sm:inline">{machine}</span>
        )}
      </button>
    </li>
  );
}

/** A tool the turn ran itself, as one quiet line in an open fold. */
function FoldStepLine(props: { step: NukoBotStep }) {
  const { step } = props;
  const secondary = step.detail ?? step.rawTool;
  return (
    <li className="flex min-w-0 items-center gap-2.5 px-2 py-1 text-sm text-(--nk-ink-2)">
      <span aria-hidden className="flex size-5 shrink-0 items-center justify-center">
        {step.state === "failed" ? (
          <CircleXIcon strokeWidth={1.75} className="size-3.5 text-destructive-foreground" />
        ) : step.icon === undefined ? (
          <CircleCheckIcon strokeWidth={1.75} className="size-3.5" />
        ) : (
          <NukoBotStatusGlyph icon={step.icon} />
        )}
      </span>
      <span
        className={cn("min-w-0 truncate", step.state === "failed" && "text-destructive-foreground")}
      >
        {step.label}
      </span>
      {secondary === undefined ? null : (
        <span className="nk-meta min-w-0 truncate">{secondary}</span>
      )}
    </li>
  );
}

/** One line of an approval's text, with characters a screen would not draw named, as ApprovalText does. */
function ApprovalInline(props: { text: string }) {
  const { parts, hiddenLength } = approvalTextParts(props.text);
  return (
    <span className="font-mono wrap-anywhere">
      {parts.map((part, index) =>
        part.named ? (
          // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
          <span key={index} className="rounded-xs bg-warning-surface text-warning-foreground">
            {part.text}
          </span>
        ) : (
          part.text
        ),
      )}
      {hiddenLength > 0 ? "…" : null}
    </span>
  );
}

/** The line an answered Bot approval leaves: what the user decided, or that it closed unanswered. */
export function BotApprovalReceiptTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "nuko-bot-approval-receipt" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const resolve = useMessages();
  const outcome = ctx.bot?.approvalOutcomes?.get(row.requestId);
  // Still waiting, or not loaded: the card (or nothing) shows instead.
  if (outcome === undefined) return null;
  const { text, decided } = nukoApprovalOutcomeText(outcome, resolve);
  return (
    <NukoDecisionResolved
      aria-label={text}
      closed={!decided}
      data-v2-item-type="approval_request"
      text={
        row.detail === undefined ? (
          text
        ) : (
          <>
            {text}: <ApprovalInline text={row.detail} />
          </>
        )
      }
    />
  );
}

/**
 * A settled Bot turn's workers and tool lines as one line, "Worked 6 min, 3 workers", that opens
 * to one line per worker; the turn's other lines show again below it.
 */
export function BotTurnFoldTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "nuko-bot-turn-fold" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const resolve = useMessages();
  const bot = ctx.bot;
  const Chevron = row.expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <div data-nuko-bot-turn-fold={row.expanded ? "open" : "closed"}>
      <button
        type="button"
        aria-expanded={row.expanded}
        data-scroll-anchor-ignore
        onClick={() => ctx.onToggleTurnFold(row.runId)}
        className="flex min-w-0 items-center gap-2 rounded-xs px-1.5 py-1 text-sm font-medium text-(--nk-ink-2) tabular-nums outline-none hover:bg-(--nk-hover) hover:text-(--nk-ink) focus-visible:ring-2 focus-visible:ring-(--nk-accent) focus-visible:ring-inset"
      >
        <CpuIcon aria-hidden strokeWidth={1.75} className="size-4 shrink-0" />
        <span className="truncate">{nukoBotTurnFoldLabel(row, resolve)}</span>
        <Chevron aria-hidden strokeWidth={1.75} className="size-3.5 shrink-0" />
      </button>
      {row.expanded && bot !== null && (row.workers.length > 0 || row.steps.length > 0) ? (
        <ul className="m-0 mt-1 flex max-w-xl list-none flex-col p-0">
          {row.workers.map((worker) => (
            <FoldWorkerLine
              key={worker.id}
              bot={bot}
              environmentId={ctx.activeThreadEnvironmentId}
              threadId={worker.threadId}
              title={worker.title}
              onOpen={() => ctx.onOpenThread(worker.threadId)}
            />
          ))}
          {row.steps.map((step) => (
            <FoldStepLine key={step.id} step={step} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}
