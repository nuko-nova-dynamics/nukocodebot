import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  nukoWorkerLineState,
  type NukoWorkerLineState,
} from "@t3tools/client-runtime/nuko/bot-transcript";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
import { type ReactNode, use } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import {
  TimelineRowCtx,
  type TimelineBot,
  type TimelineRow,
} from "~/components/chat/timelineRowContext";
import { environmentCatalog } from "~/connection/catalog";
import { cn } from "~/lib/utils";
import { type NukoBotStep } from "~/nuko/botUi/botSteps.logic";
import { NukoBotStatusGlyph } from "~/nuko/botUi/NukoBotSteps";
import { useQuietThreadShell } from "~/state/entities";

import { nukoBotTurnFoldLabel } from "./botTurnFold.logic";

/** A worker's state as one word with an icon. Only "Needs you" takes the attention color. */
function WorkerState(props: { state: NukoWorkerLineState | null }) {
  const word = (icon: LucideIcon, text: ReactNode, tone?: "attention" | "error") => {
    const Icon = icon;
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1",
          tone === "attention"
            ? "text-warning-foreground"
            : tone === "error"
              ? "text-destructive-foreground"
              : "text-muted-foreground",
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
        "attention",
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
        className="flex w-full min-w-0 items-center gap-2.5 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span aria-hidden className="flex size-5 shrink-0 items-center justify-center">
          <BotAvatar
            threadId={props.bot.threadId}
            choice={props.bot.avatar}
            state="idle"
            size={20}
          />
        </span>
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
          {title ?? <T>Worker</T>}
        </span>
        <WorkerState state={nukoWorkerLineState(worker)} />
        {machine === undefined ? null : (
          <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{machine}</span>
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
    <li className="flex min-w-0 items-center gap-2.5 px-2 py-1 text-sm text-muted-foreground">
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
        <span className="min-w-0 truncate text-xs">{secondary}</span>
      )}
    </li>
  );
}

/**
 * In the Conversations layout, a settled Bot turn's workers and tool lines as one line,
 * "Worked 6 min, 3 workers", that opens to one line per worker; the turn's other lines show
 * again below it.
 */
export function NukoBotTurnFoldTimelineRow({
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
        className="flex min-w-0 items-center gap-2 rounded-sm px-1.5 py-1 text-sm text-muted-foreground tabular-nums outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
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
