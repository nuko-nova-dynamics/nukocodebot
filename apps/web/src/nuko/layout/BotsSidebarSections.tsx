import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentThreadShell,
  formatWorkingDurationLabel,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { BotAvatar } from "~/components/bot/BotAvatar";
import { cn } from "~/lib/utils";
import {
  buildMovingNow,
  type DeskMovingRow,
  deskMovingDoing,
} from "@t3tools/client-runtime/nuko/desk";
import { useMachineById, useOpenDeskThread } from "~/nuko/desk/useDeskQueue";
import { useQuietThreadShells } from "~/state/entities";

/** Time at work, redrawn only when the shown duration changes; the same clock the sidebar uses. */
function WorkElapsed(props: { environmentId: EnvironmentId; startedAt: string | null }) {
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

function RunningRow(props: { row: DeskMovingRow<EnvironmentThreadShell> }) {
  const gt = useGT();
  // Closes a phone's list first, as the cards do.
  const openThread = useOpenDeskThread();
  const { row } = props;
  const doing = deskMovingDoing(row);
  const ownRun = row.thread.threadId === row.bot.id;
  return (
    <li>
      <button
        type="button"
        onClick={() => openThread(row.thread, row.bot)}
        className="flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors duration-150 hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none"
      >
        <span className="mt-0.5 flex shrink-0">
          <BotAvatar
            threadId={row.bot.id}
            choice={row.bot.botConfig?.avatar}
            state="working"
            size={18}
          />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm text-sidebar-foreground">
            {doing?.kind === "step" ? doing.text : row.title}
          </span>
          <span className="flex min-w-0 items-baseline gap-2 text-2xs text-sidebar-muted-foreground tabular-nums">
            <span className="min-w-0 truncate">{ownRun ? row.title : row.bot.title}</span>
            {doing?.kind === "stalled" ? <span className="shrink-0">{gt`Stalled`}</span> : null}
            <WorkElapsed environmentId={row.clockEnvironmentId} startedAt={row.startedAt} />
          </span>
        </span>
      </button>
    </li>
  );
}

// The section stays as the user left it while the window is open.
let runningOpen = false;

/** Workers at work for every Bot, folded until opened; nothing when none run. */
export function BotsSidebarRunning() {
  const gt = useGT();
  const threads = useQuietThreadShells();
  const groups = groupBots(threads);
  const machineById = useMachineById();
  const [open, setOpen] = useState(runningOpen);
  const shellByKey = new Map(
    threads.map(
      (thread) =>
        [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
    ),
  );
  const rows = buildMovingNow({ groups, shellByKey, machineById });
  if (rows.length === 0) return null;
  return (
    <section aria-label={gt`Running`} data-nuko-sidebar-running="" className="mt-3 flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          runningOpen = !open;
          setOpen(!open);
        }}
        className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-2xs font-medium text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        <span className="flex-1">
          <T>Running</T>
        </span>
        <span className="tabular-nums">{rows.length}</span>
      </button>
      {open ? (
        <ul className="flex flex-col">
          {rows.map((row) => (
            <RunningRow key={row.key} row={row} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
