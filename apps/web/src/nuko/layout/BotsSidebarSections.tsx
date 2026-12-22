import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentThreadShell,
  formatWorkingDurationLabel,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { EnvironmentId } from "@t3tools/contracts";
import { useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, HouseIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { useSidebar } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import {
  buildMovingNow,
  deskDecisionKey,
  type DeskMovingRow,
  deskMovingDoing,
} from "@t3tools/client-runtime/nuko/desk";
import { isDecision } from "@t3tools/client-runtime/nuko/home-brief";
import { type DeskCardItem, DeskDensityContext } from "~/nuko/desk/deskParts";
import { useStatement } from "~/nuko/desk/DeskCard";
import { useDeskQueue, useMachineById, useOpenDeskThread } from "~/nuko/desk/useDeskQueue";
import { useQuietThreadShells } from "~/state/entities";
import { NavCountBadge } from "./navEntries";
import { BOTS_HOME_PATH, DESK_PATH, SIDEBAR_NEEDS_YOU_LIMIT } from "./navModel.logic";
import { useNeedsYouCounts } from "./useNeedsYou";

const SECTION_HEADING_CLASS = "px-2 text-2xs font-medium text-sidebar-muted-foreground";

/** Home, then what needs the user as cards that answer in place. Bot home lists them itself. */
export function BotsSidebarTop() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const pathname = useLocation({ select: (location) => location.pathname });
  const onHome = pathname === BOTS_HOME_PATH || pathname === DESK_PATH;
  const needsYou = useNeedsYouCounts();
  const homeLabel = gt({ context: "page title: the Bots-first layout's overview" })`Home`;
  return (
    <div className="mb-3 flex flex-col gap-3">
      <button
        type="button"
        data-nuko-home-row=""
        aria-current={onHome ? "page" : undefined}
        aria-label={
          needsYou.total > 0
            ? gt`${{ label: homeLabel }}, ${{ count: needsYou.total }} need you`
            : homeLabel
        }
        onClick={() => {
          if (isMobile) setOpenMobile(false);
          void navigate({ to: BOTS_HOME_PATH });
        }}
        className={cn(
          "flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none",
          onHome
            ? "bg-sidebar-row-active font-medium text-sidebar-foreground"
            : "text-sidebar-foreground hover:bg-sidebar-row-hover",
        )}
      >
        <HouseIcon
          aria-hidden
          className="size-4 shrink-0 text-(--nuko-nav-bots)"
          strokeWidth={1.9}
        />
        <span className="min-w-0 flex-1 truncate">{homeLabel}</span>
        <NavCountBadge count={needsYou.total} />
      </button>
      {onHome ? null : <SidebarNeedsYou />}
    </div>
  );
}

function SidebarAsk(props: { item: DeskCardItem; onOpen: () => void }) {
  const { item } = props;
  const statement = useStatement(item);
  return (
    <li>
      <button type="button" data-nuko-sidebar-ask="" aria-expanded={false} onClick={props.onOpen}>
        <BotAvatar
          threadId={item.bot.id}
          choice={item.bot.botConfig?.avatar}
          state="waiting"
          size={20}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="line-clamp-2 text-sm leading-5 break-words text-sidebar-foreground">
            {item.proposal?.reason ?? statement}
          </span>
          <span className="truncate text-2xs text-sidebar-muted-foreground">{item.bot.title}</span>
        </span>
      </button>
    </li>
  );
}

function SidebarNeedsYou() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const routeThreadId = useParams({ strict: false, select: (params) => params.threadId });
  const { queue: allQueued, shown: allShown, card, confirmationOf } = useDeskQueue();
  const [openKey, setOpenKey] = useState<string | null>(null);
  // The open Bot's own requests already sit in its chat, above the composer.
  const elsewhere = (item: DeskCardItem) => isDecision(item) && item.bot.id !== routeThreadId;
  const queue = allQueued.filter(elsewhere);
  const shown = allShown.filter(elsewhere);
  if (shown.length === 0) return null;
  const more = queue.length > SIDEBAR_NEEDS_YOU_LIMIT;
  return (
    <section
      aria-label={gt`Needs you`}
      data-nuko-sidebar-needs-you=""
      className="flex flex-col gap-1.5"
    >
      <div className="flex h-6 items-center justify-between">
        <h2 className={SECTION_HEADING_CLASS}>
          <T>Needs you</T>
        </h2>
        {more ? (
          <button
            type="button"
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              void navigate({ to: BOTS_HOME_PATH });
            }}
            className="rounded-sm px-2 text-2xs font-medium text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {gt({ context: "link: show every item that needs the user, on Bot home" })`See all ${{
              count: queue.length,
            }}`}
          </button>
        ) : null}
      </div>
      <DeskDensityContext value="compact">
        <ul aria-label={gt`Needs you`} className="flex flex-col gap-0.5">
          {shown.slice(0, SIDEBAR_NEEDS_YOU_LIMIT).map((item) => {
            const key = deskDecisionKey(item);
            return key === openKey || confirmationOf(item) !== null ? (
              card(item)
            ) : (
              <SidebarAsk key={key} item={item} onOpen={() => setOpenKey(key)} />
            );
          })}
        </ul>
      </DeskDensityContext>
    </section>
  );
}

/** Time at work, redrawn only when the shown duration changes; the same clock the sidebar uses. */
export function WorkElapsed(props: { environmentId: EnvironmentId; startedAt: string | null }) {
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
