import { botHasUnseenMessage, botProgressLine } from "@t3tools/client-runtime/state/bot-avatar";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { nukoWaitingOnCount, type ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { type ReactNode, useSyncExternalStore } from "react";

import type { BotStatus } from "~/components/bot/botStatus";
import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { NukoBotTitle } from "../NukoSidebar";
import { NukoStandbyRowLabel } from "../standby/NukoStandbyChat";
import { NUKO_AVATAR_EDGE_CLASS } from "./NukoBotAvatarPicker";
import { nukoChatDayKey } from "./botChatTimes.logic";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

const ROW_AVATAR_PX = 32;

export function nukoBotAvatarSize(): number {
  return ROW_AVATAR_PX;
}

export function nukoBotRowClass(): string {
  return "flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none";
}

const localDay = () => new Date().toDateString();

const dayListeners = new Set<() => void>();
let dayTimer: ReturnType<typeof setTimeout> | undefined;

/** One timer for every row: it fires at local midnight, and focus re-arms it for a new zone. */
function armDayTimer() {
  clearTimeout(dayTimer);
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  dayTimer = setTimeout(onDayChange, midnight.getTime() - now.getTime() + 1000);
}

function onDayChange() {
  armDayTimer();
  for (const listener of dayListeners) listener();
}

function subscribeToLocalDay(onChange: () => void): () => void {
  if (dayListeners.size === 0) {
    armDayTimer();
    window.addEventListener("focus", onDayChange);
  }
  dayListeners.add(onChange);
  return () => {
    dayListeners.delete(onChange);
    if (dayListeners.size > 0) return;
    clearTimeout(dayTimer);
    window.removeEventListener("focus", onDayChange);
  };
}

/** When the Bot last told Julio something, as a chat list says it: a time today, else a day. */
function LastMessageTime(props: { at: string }) {
  const gt = useGT();
  const today = useSyncExternalStore(subscribeToLocalDay, localDay, localDay);
  const now = new Date(today);
  const at = new Date(props.at);
  if (Number.isNaN(at.getTime())) return null;
  const dayKey = nukoChatDayKey(at, now);
  const label =
    dayKey === "today"
      ? at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : dayKey === "yesterday"
        ? gt("Yesterday", { $context: "when a Bot last sent a message" })
        : at.toLocaleDateString(
            undefined,
            dayKey === "week" ? { weekday: "short" } : { month: "short", day: "numeric" },
          );
  return (
    <time
      dateTime={props.at}
      className="shrink-0 text-2xs text-sidebar-muted-foreground tabular-nums"
    >
      {label}
    </time>
  );
}

/** What needs Julio, or that the Bot stopped, at the start of its preview line. */
function StatusMark(props: { status: BotStatus }) {
  const gt = useGT();
  if (props.status.needsYou > 0) {
    return (
      <Badge variant="warning" size="sm" className="shrink-0">
        {gt("{count, plural, one {Needs you} other {{count} need you}}", {
          count: props.status.needsYou,
        })}
      </Badge>
    );
  }
  if (props.status.state === "blocked") {
    return (
      <span className="shrink-0 text-2xs text-destructive-foreground">
        <T>Stopped</T>
      </span>
    );
  }
  return null;
}

/**
 * What a hover on a Bot's row says when its avatar shows it busy or stopped: the running turn's
 * latest progress line, or that it stopped.
 */
function NukoBotRowHover(props: { bot: EnvironmentThreadShell; status: BotStatus }) {
  const gt = useGT();
  if (props.status.state === "blocked") {
    return (
      <span className="block max-w-72">
        <T>Stopped. Open its chat to see what failed.</T>
      </span>
    );
  }
  const line = botProgressLine(props.bot);
  const waitingOn = nukoWaitingOnCount(props.bot.botConfig?.openWork);
  return (
    <span className="block max-w-72">
      {line ?? (
        <T>
          <Var>{props.bot.title}</Var> is working…
        </T>
      )}
      {waitingOn === 0 ? null : (
        <span className="block text-muted-foreground">
          {gt("waiting on {count}", {
            count: waitingOn,
            $context: "how many threads a Bot started that are still running",
          })}
        </span>
      )}
    </span>
  );
}

function nukoBotRowHasHover(status: BotStatus): boolean {
  return (
    status.needsYou === 0 &&
    (status.state === "working" || status.state === "thinking" || status.state === "blocked")
  );
}

/** A dot for a Bot that told Julio something he has not opened yet. */
function UnreadDot() {
  return (
    <span className="size-2 shrink-0 rounded-full bg-primary">
      <span className="sr-only">
        <T>New message</T>
      </span>
    </span>
  );
}

type RowBodyProps = {
  bot: EnvironmentThreadShell;
  threadRef: ScopedThreadRef;
  avatar: ReactNode;
  status: BotStatus;
};

/**
 * A Bot's roster row: its avatar, name, title and the time of its last message, then the start of
 * that message. Hovering a busy or stopped Bot says what it is doing; the wrapper stays the same
 * either way, so the avatar is not remounted when the Bot starts or stops working.
 */
export function NukoSidebarBotRowBody(props: RowBodyProps) {
  return (
    <SharedTooltipTrigger
      render={<span className="flex min-w-0 flex-1 items-center gap-2.5" />}
      label={<NukoBotRowHover bot={props.bot} status={props.status} />}
      side="right"
      disabled={!nukoBotRowHasHover(props.status)}
    >
      <RowBody {...props} />
    </SharedTooltipTrigger>
  );
}

function RowBody(props: RowBodyProps) {
  const preview = props.bot.botConfig?.messagePreview;
  const messagedAt = props.bot.botConfig?.messagedAt;
  // A Bot waiting on Julio already says so louder; the dot is for news he can read later.
  const unread = props.status.needsYou === 0 && botHasUnseenMessage(props.bot);
  return (
    <>
      <span className={cn("flex shrink-0", NUKO_AVATAR_EDGE_CLASS)}>{props.avatar}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {/* The name takes the room it needs first, the title what is left; the time keeps its width. */}
        <span className="grid min-w-0 grid-cols-[minmax(0,max-content)_minmax(0,1fr)_auto] items-baseline gap-1.5">
          <span
            className={cn(
              "truncate",
              unread ? "font-semibold text-sidebar-foreground" : "font-medium",
            )}
          >
            {props.bot.title}
          </span>
          <NukoBotTitle bot={props.bot} />
          {messagedAt === undefined ? null : (
            <span className="col-start-3 whitespace-nowrap">
              <LastMessageTime at={messagedAt} />
            </span>
          )}
        </span>
        <span className="flex min-w-0 items-center gap-1.5">
          <StatusMark status={props.status} />
          {/* A long or translated label gives way before the preview, which keeps some room. */}
          <span className="min-w-0 shrink truncate empty:hidden">
            <NukoStandbyRowLabel threadRef={props.threadRef} />
          </span>
          <span
            className={cn(
              "min-w-12 flex-1 truncate text-xs",
              unread ? "text-sidebar-foreground" : "text-sidebar-muted-foreground",
            )}
          >
            {preview ?? " "}
          </span>
          {unread ? <UnreadDot /> : null}
        </span>
      </span>
    </>
  );
}
