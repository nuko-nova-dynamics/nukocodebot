import { botHasUnseenMessage, botProgressLine } from "@t3tools/client-runtime/state/bot-avatar";
import type { NukoTeam } from "@t3tools/client-runtime/nuko/bot-teams";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { nukoBotLatestLine, type NukoBotLatestLine } from "@t3tools/contracts/nuko";
import { nukoWaitingOnCount } from "@t3tools/contracts/nuko/openWork";
import { part, plural, T, useGT, Var } from "gt-react";
import { type ReactNode, useState, useSyncExternalStore } from "react";

import type { BotStatus } from "~/components/bot/botStatus";
import { botMarkClass, useBotMarkPresence } from "~/components/bot/useBotMarkPresence";
import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { NukoStandbyRowLabel } from "../standby/NukoStandbyChat";
import { useLostMachines } from "./lostMachines";
import { NUKO_AVATAR_EDGE_CLASS } from "./NukoBotAvatarPicker";
import { nukoChatDayKey } from "./botChatTimes.logic";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { NavCountBadge } from "../layout/navEntries";
import { foldControlWidth } from "./NukoTeamRow";

const ROW_AVATAR_PX = 32;
const TILE_AVATAR_PX = 40;
// The Conversations layout's Chats list reads like a messages app: bigger faces, roomier rows.
const CONTACT_ROW_AVATAR_PX = 40;
const REPORT_ROW_AVATAR_PX = 30;
const CONTACT_TILE_AVATAR_PX = 48;

export function nukoBotAvatarSize(tile = false, contact = false, nested = false): number {
  if (contact && nested) return REPORT_ROW_AVATAR_PX;
  if (contact) return tile ? CONTACT_TILE_AVATAR_PX : CONTACT_ROW_AVATAR_PX;
  return tile ? TILE_AVATAR_PX : ROW_AVATAR_PX;
}

export function nukoBotRowClass(tile = false, contact = false, nested = false): string {
  if (contact && nested) {
    return "flex w-full min-w-0 items-center gap-2.5 rounded-lg ps-1.5 pe-2 py-1.5 text-left text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none";
  }
  if (contact) {
    return tile
      ? "flex w-[4.75rem] min-w-0 flex-col items-center rounded-lg px-1 pt-2 pb-1.5 text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
      : "flex w-full min-w-0 items-center gap-3 rounded-lg px-2 py-2 text-left text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none";
  }
  return tile
    ? "flex w-[4.5rem] min-w-0 flex-col items-center rounded-xl px-1 pt-2 pb-1.5 text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
    : "flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none";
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

/** The start of the chat's newest line, after "You:" when the owner wrote it. */
function LatestLineText(props: { line: NukoBotLatestLine | undefined }) {
  const gt = useGT();
  const text = props.line?.text;
  if (text === undefined) return null;
  if (!props.line?.byUser) return text;
  return gt({
    context: "a Bot list row showing the start of the user's own last message",
  })`You: ${{ text }}`;
}

/** When the chat last showed a line, as a chat list says it: a time today, else a day. */
function LastMessageTime(props: { at: string; className?: string }) {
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
        ? gt({ context: "when a Bot last sent a message" })`Yesterday`
        : at.toLocaleDateString(
            undefined,
            dayKey === "week" ? { weekday: "short" } : { month: "short", day: "numeric" },
          );
  return (
    <time
      dateTime={props.at}
      className={cn(
        "shrink-0 text-2xs text-sidebar-muted-foreground tabular-nums",
        props.className,
      )}
    >
      {label}
    </time>
  );
}

/** What needs the owner, or that the Bot stopped, at the start of its preview line. */
function StatusMark(props: { status: BotStatus }) {
  const gt = useGT();
  const needsYou = useBotMarkPresence(props.status.needsYou > 0);
  if (props.status.needsYou > 0) {
    return (
      // The wrapper grows the badge in when a Bot starts needing the owner.
      <span className={cn("flex shrink-0 origin-left", botMarkClass(needsYou))}>
        <Badge variant="warning" size="sm" className="shrink-0">
          {gt`${plural({ count: props.status.needsYou }, { one: part`Needs you`, other: part`${{ count: props.status.needsYou }} need you` })}`}
        </Badge>
      </span>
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

/** The running turn's latest progress line, or that the Bot stopped; null while it rests. */
function BusyLine(props: { bot: EnvironmentThreadShell; status: BotStatus }) {
  const gt = useGT();
  if (props.status.state === "blocked") {
    return (
      <span className="block">
        <T>Stopped. Open its chat to see what failed.</T>
      </span>
    );
  }
  if (!nukoBotIsBusy(props.status)) return null;
  const line = botProgressLine(props.bot);
  const waitingOn = nukoWaitingOnCount(props.bot.botConfig?.openWork);
  return (
    <span className="block">
      {line ?? (
        <T>
          <Var>{props.bot.title}</Var> is working…
        </T>
      )}
      {waitingOn === 0 ? null : (
        <span className="block text-muted-foreground">
          {gt({
            context: "how many threads a Bot started that are still running",
          })`waiting on ${{ count: waitingOn }}`}
        </span>
      )}
    </span>
  );
}

function nukoBotIsBusy(status: BotStatus): boolean {
  return status.needsYou === 0 && (status.state === "working" || status.state === "thinking");
}

/**
 * What a hover on a Bot's row says: the title the owner gave it, which the row has no room for, and
 * what it is doing when its avatar shows it busy or stopped.
 */
function NukoBotRowHover(props: { bot: EnvironmentThreadShell; status: BotStatus }) {
  const title = props.bot.botConfig?.title;
  return (
    <span className="block max-w-72">
      {title === undefined ? null : <span className="block font-medium">{title}</span>}
      <BusyLine bot={props.bot} status={props.status} />
    </span>
  );
}

function nukoBotRowHasHover(bot: EnvironmentThreadShell, status: BotStatus): boolean {
  return (
    bot.botConfig?.title !== undefined ||
    (status.needsYou === 0 && (nukoBotIsBusy(status) || status.state === "blocked"))
  );
}

/**
 * A Bot's avatar, with a dot on its corner: blue when it told the owner something he has not opened,
 * amber when it needs him and no "Needs you" badge sits beside it (a pinned tile).
 */
function AvatarWithDot(props: {
  avatar: ReactNode;
  unread: boolean;
  needsYou?: boolean;
  /** A stopped Bot's "!" says more; its amber dot leaves at once rather than shrink beside it. */
  stopped?: boolean;
  className?: string;
  /** Conversations: the unread dot takes the layout's calm color; what needs the owner is a count. */
  contact?: boolean;
}) {
  const needsYou = props.needsYou === true && props.stopped !== true;
  const dot = useBotMarkPresence(props.unread || needsYou);
  // The dot keeps its color while it leaves, so a cleared request does not flash blue.
  const [amber, setAmber] = useState(needsYou);
  if ((props.unread || needsYou) && amber !== needsYou) setAmber(needsYou);
  return (
    <span className={cn("relative flex shrink-0", NUKO_AVATAR_EDGE_CLASS, props.className)}>
      {props.avatar}
      {dot !== null && !(props.stopped === true && amber) ? (
        <span
          className={cn(
            "absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2 border-sidebar transition-colors duration-200 motion-reduce:transition-none",
            amber ? "bg-warning" : props.contact ? "bg-(--nuko-unread)" : "bg-primary",
            botMarkClass(dot),
          )}
        >
          {amber ? null : (
            <span className="sr-only">
              <T>New message</T>
            </span>
          )}
        </span>
      ) : null}
    </span>
  );
}

/** Whether to mark the Bot unread: a Bot waiting on the owner already says so louder. */
function nukoBotRowUnread(bot: EnvironmentThreadShell, status: BotStatus): boolean {
  return status.needsYou === 0 && botHasUnseenMessage(bot);
}

type RowBodyProps = {
  bot: EnvironmentThreadShell;
  threadRef: ScopedThreadRef;
  avatar: ReactNode;
  status: BotStatus;
  /**
   * Conversations: what needs the owner from this Bot, counted as the Desk counts it, shown as a
   * count. Classic leaves it out and shows the "Needs you" badge.
   */
  needsYouCount?: number;
  handling?: string | null | undefined;
  team?: NukoTeam<EnvironmentThreadShell> | undefined;
};

/** How many things need the owner, as a screen reader hears it with the count. */
function useNeedsYouLabel(count: number): string | undefined {
  const gt = useGT();
  if (count <= 0) return undefined;
  return gt`${plural({ count }, { one: part`${{ count }} needs you`, other: part`${{ count }} need you` })}`;
}

/** That the Bot stopped; in Conversations what needs the owner is the count at the line's end. */
function StoppedMark(props: { status: BotStatus }) {
  if (props.status.state !== "blocked") return null;
  return (
    <span className="shrink-0 text-2xs text-destructive-foreground">
      <T>Stopped</T>
    </span>
  );
}

/**
 * A Bot's roster row: its avatar and name with the time of its chat's newest line, then the start
 * of that line, whoever wrote it. The name never shares its line with the title, so it is not cut off at the
 * sidebar's default width; the title shows on hover. The wrapper stays the same either way, so
 * the avatar is not remounted when the Bot starts or stops working.
 */
export function NukoSidebarBotRowBody(props: RowBodyProps) {
  return (
    <SharedTooltipTrigger
      render={<span className="flex min-w-0 flex-1 items-center gap-2.5" />}
      label={<NukoBotRowHover bot={props.bot} status={props.status} />}
      side="right"
      disabled={!nukoBotRowHasHover(props.bot, props.status)}
    >
      <RowBody {...props} />
    </SharedTooltipTrigger>
  );
}

function useLostMachine(environmentId: EnvironmentId, ask: boolean): string | null {
  const gt = useGT();
  const machine = useLostMachines().get(environmentId);
  if (!ask || machine === undefined) return null;
  return gt({
    context: "a Bot's row: this app has no connection to the computer the Bot runs on",
  })`Can't reach ${{ machine }}`;
}

function RowBody(props: RowBodyProps) {
  const gt = useGT();
  const handling = props.handling ?? null;
  const line = nukoBotLatestLine(props.bot.botConfig);
  const contact = props.needsYouCount !== undefined;
  const count = props.needsYouCount ?? 0;
  const countLabel = useNeedsYouLabel(count);
  const unread = contact
    ? count === 0 && handling === null && botHasUnseenMessage(props.bot)
    : nukoBotRowUnread(props.bot, props.status);
  const lost = useLostMachine(props.bot.environmentId, contact);
  const pinned = props.bot.pinnedAt !== null;
  const foldWidth = foldControlWidth(props.team);
  return (
    <>
      {contact ? (
        <span
          className={cn("flex shrink-0", NUKO_AVATAR_EDGE_CLASS, lost !== null && "opacity-40")}
        >
          {props.avatar}
          {unread ? (
            <span className="sr-only">
              <T>New message</T>
            </span>
          ) : null}
        </span>
      ) : (
        <AvatarWithDot avatar={props.avatar} unread={unread} contact={contact} />
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {/* Classic wraps a long name; Bots first keeps every row one height and cuts it. */}
        <span className="flex min-w-0 items-baseline gap-2">
          <span
            className={cn(
              props.team?.awayFrom == null ? "min-w-0 flex-1" : "min-w-8 shrink",
              contact ? "truncate" : "break-words",
              unread ? "font-semibold text-sidebar-foreground" : "font-medium",
            )}
          >
            {props.bot.title}
          </span>
          {props.team?.awayFrom == null ? null : (
            <span className="min-w-0 flex-1 truncate text-xs text-sidebar-muted-foreground">
              {gt({
                context: "after a Bot's name: the Bot it reports to",
              })`under ${{ name: props.team.awayFrom.title }}`}
            </span>
          )}
          {line === undefined || props.team?.awayFrom != null ? null : (
            <LastMessageTime
              at={line.at}
              {...(props.team === undefined
                ? {}
                : {
                    className: cn(
                      "@max-[11rem]/bot-row:hidden",
                      !pinned &&
                        "group-hover/bot-row:invisible group-has-focus-visible/bot-row:invisible",
                    ),
                  })}
            />
          )}
          {pinned && props.team !== undefined ? <span className="w-3 shrink-0" /> : null}
        </span>
        <span className="flex min-w-0 items-center gap-1.5">
          {contact ? <StoppedMark status={props.status} /> : <StatusMark status={props.status} />}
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
            {lost !== null ? (
              lost
            ) : handling !== null ? (
              gt({
                context: "a Bot's row: the Bot deals with a worker's approval itself",
              })`Handling an approval: ${{ title: handling }}`
            ) : line?.text === undefined ? (
              " "
            ) : (
              <LatestLineText line={line} />
            )}
          </span>
          {contact ? (
            <NavCountBadge count={count} {...(countLabel ? { label: countLabel } : {})} />
          ) : null}
          {foldWidth === 0 ? null : <span className="shrink-0" style={{ width: foldWidth - 6 }} />}
        </span>
      </span>
    </>
  );
}

/** What a hover on a pinned Bot's tile says: who it is, its chat's newest line, what it does. */
function NukoBotTileHover(props: RowBodyProps) {
  const line = nukoBotLatestLine(props.bot.botConfig);
  const busy = props.status.state === "blocked" || nukoBotIsBusy(props.status);
  return (
    <span className="flex max-w-64 flex-col gap-0.5">
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span className="truncate font-medium">{props.bot.title}</span>
        {props.bot.botConfig?.title === undefined ? null : (
          <span className="truncate text-muted-foreground">{props.bot.botConfig.title}</span>
        )}
      </span>
      {line?.text === undefined ? null : (
        <span className="line-clamp-3 text-muted-foreground">
          <LatestLineText line={line} />
        </span>
      )}
      {busy ? <BusyLine bot={props.bot} status={props.status} /> : null}
    </span>
  );
}

/** A pinned Bot: its avatar with the name under it. A hover shows its latest line. */
export function NukoSidebarBotTileBody(props: RowBodyProps) {
  const contact = props.needsYouCount !== undefined;
  const count = props.needsYouCount ?? 0;
  const countLabel = useNeedsYouLabel(count);
  const unread = contact
    ? count === 0 && botHasUnseenMessage(props.bot)
    : nukoBotRowUnread(props.bot, props.status);
  return (
    <SharedTooltipTrigger
      render={<span className="flex w-full min-w-0 flex-col items-center gap-1" />}
      label={<NukoBotTileHover {...props} />}
      side="right"
    >
      {contact ? (
        <span className="relative flex shrink-0">
          <AvatarWithDot
            avatar={props.avatar}
            unread={unread}
            stopped={props.status.state === "blocked"}
            contact
          />
          <NavCountBadge
            count={count}
            className="absolute -top-1 -right-1.5"
            {...(countLabel ? { label: countLabel } : {})}
          />
        </span>
      ) : (
        <AvatarWithDot
          avatar={props.avatar}
          unread={unread}
          needsYou={props.status.needsYou > 0}
          stopped={props.status.state === "blocked"}
        />
      )}
      <span
        className={cn(
          "line-clamp-2 w-full text-center text-2xs break-words",
          unread ? "font-semibold text-sidebar-foreground" : "text-sidebar-muted-foreground",
        )}
      >
        {props.bot.title}
      </span>
      {!contact && props.status.needsYou > 0 ? (
        <span className="sr-only">
          <StatusMark status={props.status} />
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}
