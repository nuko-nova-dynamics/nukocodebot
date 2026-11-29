import { botHasUnseenMessage, botProgressLine } from "@t3tools/client-runtime/state/bot-avatar";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { nukoWaitingOnCount, type ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import type { ReactNode } from "react";

import type { BotStatus } from "~/components/bot/botStatus";
import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { NukoBotTitle } from "../NukoSidebar";
import { NukoStandbyRowLabel } from "../standby/NukoStandbyChat";
import { NUKO_AVATAR_EDGE_CLASS } from "./NukoBotAvatarPicker";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

const ROW_AVATAR_PX = 28;
const TILE_AVATAR_PX = 44;

export function nukoBotAvatarSize(tile: boolean | undefined): number {
  return tile === true ? TILE_AVATAR_PX : ROW_AVATAR_PX;
}

export function nukoBotRowClass(tile: boolean | undefined): string {
  return cn(
    "w-full min-w-0 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    tile === true
      ? "mx-auto mb-1 flex w-28 flex-col items-center gap-1.5 rounded-xl px-2 pt-3 pb-2"
      : "flex items-center gap-2.5 rounded-lg px-2 py-1.5",
  );
}

function StatusMark(props: { status: BotStatus; tile: boolean }) {
  const gt = useGT();
  if (props.status.needsYou > 0) {
    return (
      <Badge variant="warning" size="sm">
        {props.tile
          ? props.status.needsYou
          : gt("{count, plural, one {Needs you} other {{count} need you}}", {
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
  // A working Bot's avatar moves, and hovering its row says what it is doing.
  return null;
}

/**
 * What a hover on a working Bot's row says: its running turn's latest progress line, or that it
 * is working before it has written one. Null for a Bot that is not working.
 */
function NukoBotRowHover(props: { bot: EnvironmentThreadShell }) {
  const gt = useGT();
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
  return status.needsYou === 0 && (status.state === "working" || status.state === "thinking");
}

/** A dot for a Bot that told Julio something he has not opened yet. */
function UnreadDot(props: { className?: string }) {
  return (
    <span
      className={cn("size-2 shrink-0 rounded-full bg-primary ring-2 ring-sidebar", props.className)}
    >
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
  tile: boolean | undefined;
};

/**
 * What a Bot's sidebar entry shows: its avatar, name, title and the start of its last message.
 * Hovering a working Bot says what it is doing; the wrapper stays the same either way, so the
 * avatar is not remounted when the Bot starts or stops working.
 */
export function NukoSidebarBotRowBody(props: RowBodyProps) {
  return (
    <SharedTooltipTrigger
      render={
        <span
          className={
            props.tile === true
              ? "flex w-full min-w-0 flex-col items-center gap-1.5"
              : "flex min-w-0 flex-1 items-center gap-2.5"
          }
        />
      }
      label={<NukoBotRowHover bot={props.bot} />}
      side="right"
      disabled={!nukoBotRowHasHover(props.status)}
    >
      <RowBody {...props} />
    </SharedTooltipTrigger>
  );
}

function RowBody(props: RowBodyProps) {
  const preview = props.bot.botConfig?.messagePreview;
  // A Bot waiting on Julio already says so louder; the dot is for news he can read later.
  const unread = props.status.needsYou === 0 && botHasUnseenMessage(props.bot);
  if (props.tile === true) {
    return (
      <>
        <span className={cn("relative flex", NUKO_AVATAR_EDGE_CLASS)}>
          {props.avatar}
          {props.status.needsYou > 0 ? (
            <span className="absolute -end-1.5 -top-1">
              <StatusMark status={props.status} tile />
            </span>
          ) : unread ? (
            <UnreadDot className="absolute -end-0.5 -top-0.5 size-2.5" />
          ) : null}
        </span>
        <span className="flex max-w-full min-w-0 flex-col items-center">
          <span
            className={cn("max-w-full truncate text-xs", unread ? "font-semibold" : "font-medium")}
          >
            {props.bot.title}
          </span>
          <NukoStandbyRowLabel threadRef={props.threadRef} />
          {props.status.needsYou > 0 ? null : <StatusMark status={props.status} tile />}
        </span>
      </>
    );
  }
  return (
    <>
      <span className={cn("flex shrink-0", NUKO_AVATAR_EDGE_CLASS)}>{props.avatar}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn("min-w-0 flex-1 truncate", unread ? "font-semibold" : "font-medium")}>
            {props.bot.title}
          </span>
          <NukoBotTitle bot={props.bot} />
          <NukoStandbyRowLabel threadRef={props.threadRef} />
          <StatusMark status={props.status} tile={false} />
          {unread ? <UnreadDot /> : null}
        </span>
        {preview === undefined ? null : (
          <span
            className={cn(
              "truncate text-xs",
              unread ? "text-sidebar-foreground" : "text-sidebar-muted-foreground",
            )}
          >
            {preview}
          </span>
        )}
      </span>
    </>
  );
}
