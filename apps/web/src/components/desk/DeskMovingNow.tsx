import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import {
  type EnvironmentThreadShell,
  formatWorkingDurationLabel,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { cn } from "~/lib/utils";

import type { DeskOpenThread } from "./DeskCard";
import { type DeskMovingRow, deskMovingDoing } from "./desk.logic";

/** Time at work, redrawn only when the shown duration changes; the same clock the sidebar uses. */
function Elapsed(props: { environmentId: EnvironmentId; startedAt: string | null }) {
  const startedMs = props.startedAt === null ? Number.NaN : Date.parse(props.startedAt);
  const readShownMs = () =>
    workingDurationShownMs(
      toServerClock(props.environmentId, secondTick.getSnapshot()) - startedMs,
    );
  const shownMs = useSyncExternalStore(secondTick.subscribe, readShownMs, readShownMs);
  const messages = useMessages();
  if (Number.isNaN(startedMs)) return null;
  return <span className="shrink-0">{formatWorkingDurationLabel(shownMs, messages)}</span>;
}

/**
 * Two lines. The title (a Bot's own run reads "Bot: what it is doing"), then whose it is, the
 * machine, "Stalled" when it went quiet, and how long it has run, cut to one line.
 */
function MovingRow(props: { row: DeskMovingRow<EnvironmentThreadShell>; onOpen: DeskOpenThread }) {
  const gt = useGT();
  const { row } = props;
  const doing = deskMovingDoing(row);
  const ownRun = row.thread.threadId === row.bot.id;
  const title =
    doing?.kind === "step"
      ? gt({ context: "a Bot's name, then what it is doing now" })`${{ name: row.title }}: ${{
          step: doing.text,
        }}`
      : row.title;
  return (
    <li>
      <button
        type="button"
        onClick={() => props.onOpen(row.thread, row.bot)}
        className="flex w-full min-w-0 items-start gap-3 rounded-xs px-3 py-2.5 text-left outline-none transition-colors duration-150 hover:bg-(--nk-hover) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
      >
        <span className="mt-0.5 flex shrink-0">
          <BotAvatar
            threadId={row.bot.id}
            choice={row.bot.botConfig?.avatar}
            state="working"
            size={20}
          />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="line-clamp-2 text-sm font-medium break-words text-(--nk-ink)">
            {title}
          </span>
          <span className="nk-meta flex min-w-0 items-baseline gap-x-2.5 overflow-hidden whitespace-nowrap">
            {ownRun ? null : (
              <span className="min-w-0 truncate text-(--nk-ink-2)">{row.bot.title}</span>
            )}
            {row.machine === undefined ? null : (
              <span className="min-w-0 truncate">{row.machine}</span>
            )}
            {doing?.kind === "stalled" ? (
              <span className="shrink-0">
                <T>Stalled</T>
              </span>
            ) : null}
            <Elapsed environmentId={row.clockEnvironmentId} startedAt={row.startedAt} />
          </span>
        </span>
      </button>
    </li>
  );
}

/** A row per thread at work for the Bots, newest start first. */
export function DeskMovingNow(props: {
  rows: ReadonlyArray<DeskMovingRow<EnvironmentThreadShell>>;
  onOpen: DeskOpenThread;
  className?: string;
}) {
  const gt = useGT();
  return (
    <section
      aria-labelledby="desk-moving-now"
      className={cn("flex min-w-0 flex-col gap-3", props.className)}
    >
      <h2 id="desk-moving-now" className="nk-heading flex items-baseline gap-2 px-3">
        <T>Moving now</T>
        {props.rows.length === 0 ? null : (
          <span className="font-medium text-(--nk-ink-3) tabular-nums">{props.rows.length}</span>
        )}
      </h2>
      {props.rows.length === 0 ? (
        <p className="nk-meta px-3">
          <T>Nothing is running.</T>
        </p>
      ) : (
        <ul aria-label={gt`Moving now`} className="flex flex-col gap-0.5">
          {props.rows.map((row) => (
            <MovingRow key={row.key} row={row} onOpen={props.onOpen} />
          ))}
        </ul>
      )}
    </section>
  );
}
