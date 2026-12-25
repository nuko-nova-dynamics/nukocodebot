import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { NukoOpenWorkItem } from "@t3tools/contracts/nuko/openWork";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArrowUpRightIcon, ChevronDownIcon, XIcon } from "lucide-react";
import { useState } from "react";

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
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { botChatEnvironment } from "./state";

function DismissListed(props: { botRef: ScopedThreadRef; itemId: string }) {
  const gt = useGT();
  const dismiss = useAtomCommand(botChatEnvironment.dismissOpenWork, {
    label: "dismiss open work",
  });
  const canDismiss = useAtomValue(
    botChatEnvironment.dismissOpenWork.permissionAtom(props.botRef.environmentId),
  );
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={!canDismiss || busy}
      onClick={() => {
        setBusy(true);
        void dismiss({
          environmentId: props.botRef.environmentId,
          input: { threadId: props.botRef.threadId, itemId: props.itemId },
        }).finally(() => setBusy(false));
      }}
    >
      {gt({ context: "button: close finished work without a report" })`Dismiss`}
    </Button>
  );
}

const STATE_DOT: Record<NukoOpenWorkItem["state"], string> = {
  running: "bg-info",
  needsInput: "bg-warning",
  ended: "bg-warning",
  closed: "bg-muted-foreground/40",
};

function OpenWorkRow(props: { item: NukoOpenWorkItem; threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigate = useNavigate();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [detailOpen, setDetailOpen] = useState(false);
  const [rowElement, setRowElement] = useState<HTMLLIElement | null>(null);
  const { item } = props;
  const changedAtLabel = formatDateTimeTimestamp(item.changedAt, timestampFormat);
  let state: string;
  if (item.state === "running") {
    state =
      item.stalled === true
        ? gt({ context: "open work: running but quiet for a long time" })`No activity`
        : gt({ context: "open work state" })`Running`;
  } else if (item.state === "needsInput") {
    state = gt({ context: "open work state" })`Needs input`;
  } else {
    switch (item.outcome) {
      case "completed":
        state = gt({ context: "open work state" })`Run completed, not reported`;
        break;
      case "failed":
        state = gt({ context: "open work state" })`Run failed, not reported`;
        break;
      case "interrupted":
        state = gt({ context: "open work state" })`Run interrupted, not reported`;
        break;
      case "cancelled":
        state = gt({ context: "open work state" })`Run cancelled, not reported`;
        break;
      case "unreadable":
        state = gt({ context: "open work state" })`Can't be read, not reported`;
        break;
      default:
        state = gt({ context: "open work state" })`Ended, not reported`;
        break;
    }
  }
  const openThread = () => {
    setDetailOpen(false);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        scopeThreadRef(item.environmentId ?? props.threadRef.environmentId, item.threadId),
      ),
    });
  };
  return (
    <li ref={setRowElement}>
      <Popover open={detailOpen} onOpenChange={setDetailOpen}>
        <PopoverTrigger
          nativeButton
          render={
            <button
              type="button"
              className="flex w-full cursor-pointer items-center gap-2.5 px-2.5 py-2 text-left outline-none transition-colors hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.055]"
            />
          }
        >
          <span className="flex size-4 shrink-0 items-center justify-center">
            <span aria-hidden className={cn("size-1.5 rounded-full", STATE_DOT[item.state])} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-xs leading-snug font-medium text-foreground/90">
                {item.title}
              </span>
              {item.unreported === true ? (
                <span className="flex shrink-0">
                  <Badge variant="warning" size="sm">
                    {gt({
                      context: "open work ended long ago and the Bot has not reported it",
                    })`Report overdue`}
                  </Badge>
                </span>
              ) : null}
            </span>
            <span className="block min-w-0 truncate text-2xs leading-tight text-muted-foreground">
              {state} · <RelativeTime timestamp={item.changedAt} />
              {item.machine === undefined ? null : <> · {item.machine}</>}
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
          data-nuko-popover=""
        >
          <div className="flex flex-col">
            <div className="flex items-start justify-between gap-2 px-4 pt-3.5 pb-2.5">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <PopoverTitle className="break-words">{item.title}</PopoverTitle>
                <p className="text-2xs text-muted-foreground">
                  {state} · <RelativeTime timestamp={item.changedAt} />
                  {changedAtLabel ? <> ({changedAtLabel})</> : null}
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

            {item.unreported === true || item.machine !== undefined ? (
              <div className="flex flex-col gap-2 px-4 pb-3.5">
                {item.unreported === true ? (
                  <div className="flex items-center justify-between gap-3 text-xs">
                    <span className="text-muted-foreground">{gt`Status`}</span>
                    <Badge variant="warning" size="sm">
                      {gt({
                        context: "open work ended long ago and the Bot has not reported it",
                      })`Report overdue`}
                    </Badge>
                  </div>
                ) : null}
                {item.machine !== undefined ? (
                  <div className="flex items-start justify-between gap-3 text-xs">
                    <span className="shrink-0 text-muted-foreground">{gt`Machine`}</span>
                    <span className="min-w-0 text-right font-medium break-words text-foreground">
                      {item.machine}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-1.5 border-t border-border/50 px-4 py-2.5">
              {item.unreported === true ? (
                <DismissListed botRef={props.threadRef} itemId={item.id} />
              ) : null}
              <Button size="xs" variant="outline" onClick={openThread}>
                {gt`Open thread`}
                <ArrowUpRightIcon className="size-3.5" />
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </li>
  );
}

/**
 * What the Bot owes the owner a result for: each thread it started or handed work to, until it tells
 * him the outcome. Ended items it has not reported are marked; the server keeps the record.
 */
export function NukoBotOpenWork(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const bot = useQuietThreadShell(props.threadRef);
  const [closedOpen, setClosedOpen] = useState(false);
  const items = bot?.botConfig?.openWork ?? [];
  const hidden = bot?.botConfig?.openWorkHidden ?? 0;
  // The server orders them: overdue reports, then ended, then waiting for input, then running.
  const open = items.filter((item) => item.state !== "closed");
  const closed = items.filter((item) => item.state === "closed");
  if (open.length === 0 && closed.length === 0) return null;
  return (
    <ThreadDetailsSection headingId="bot-board-open-work" title={gt`Open work`} separated={false}>
      <div className="px-0.5">
        {open.length === 0 ? null : (
          <ul
            aria-label={gt`Open work`}
            className="m-0 max-h-[18rem] list-none divide-y divide-border/35 overflow-y-auto rounded-xl border border-border/45 bg-foreground/[0.025] p-0 dark:bg-white/[0.03]"
          >
            {open.map((item) => (
              <OpenWorkRow key={item.id} item={item} threadRef={props.threadRef} />
            ))}
          </ul>
        )}
        {hidden === 0 ? null : (
          <p className="px-2 py-1 text-2xs text-muted-foreground">
            {gt`${{ count: hidden }} more not shown`}
          </p>
        )}
        {closed.length === 0 ? null : (
          <div className="mt-1.5">
            <button
              type="button"
              aria-expanded={closedOpen}
              onClick={() => setClosedOpen(!closedOpen)}
              className="flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 text-2xs font-medium text-muted-foreground outline-none transition-colors hover:bg-black/[0.035] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.055]"
            >
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 transition-transform",
                  !closedOpen && "-rotate-90",
                )}
              />
              <span className="min-w-0 flex-1 truncate text-left">{gt`Closed without a report`}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground/80">
                {closed.length}
              </span>
            </button>
            {closedOpen ? (
              <ul
                aria-label={gt`Closed without a report`}
                className="mt-1 m-0 list-none divide-y divide-border/35 overflow-hidden rounded-xl border border-border/45 bg-foreground/[0.02] p-0 dark:bg-white/[0.025]"
              >
                {closed.map((item) => (
                  <ClosedRow key={item.id} item={item} threadRef={props.threadRef} />
                ))}
              </ul>
            ) : null}
          </div>
        )}
      </div>
    </ThreadDetailsSection>
  );
}

/** Work the Bot (or the owner) closed without a report, with why, so nothing is waived unseen. */
function ClosedRow(props: { item: NukoOpenWorkItem; threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigate = useNavigate();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [detailOpen, setDetailOpen] = useState(false);
  const [rowElement, setRowElement] = useState<HTMLLIElement | null>(null);
  const { item } = props;
  const changedAtLabel = formatDateTimeTimestamp(item.changedAt, timestampFormat);
  const who =
    item.closedBy === "owner"
      ? gt({ context: "open work closed by the user" })`Dismissed by you`
      : gt({ context: "open work closed by the Bot" })`Closed by the Bot`;
  const openThread = () => {
    setDetailOpen(false);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        scopeThreadRef(item.environmentId ?? props.threadRef.environmentId, item.threadId),
      ),
    });
  };
  return (
    <li ref={setRowElement}>
      <Popover open={detailOpen} onOpenChange={setDetailOpen}>
        <PopoverTrigger
          nativeButton
          render={
            <button
              type="button"
              className="flex w-full cursor-pointer items-center gap-2.5 px-2.5 py-2 text-left outline-none transition-colors hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.055]"
            />
          }
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="min-w-0 truncate text-xs leading-snug font-medium text-foreground/80">
              {item.title}
            </span>
            <span className="block min-w-0 truncate text-2xs leading-tight text-muted-foreground">
              {who} · <RelativeTime timestamp={item.changedAt} />
              {item.reason === undefined ? null : <> · {item.reason}</>}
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
          data-nuko-popover=""
        >
          <div className="flex flex-col">
            <div className="flex items-start justify-between gap-2 px-4 pt-3.5 pb-2.5">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <PopoverTitle className="break-words">{item.title}</PopoverTitle>
                <p className="text-2xs text-muted-foreground">
                  {who} · <RelativeTime timestamp={item.changedAt} />
                  {changedAtLabel ? <> ({changedAtLabel})</> : null}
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

            {item.machine !== undefined || item.reason !== undefined ? (
              <div className="flex flex-col gap-2.5 px-4 pb-3.5">
                {item.machine !== undefined ? (
                  <div className="flex items-start justify-between gap-3 text-xs">
                    <span className="shrink-0 text-muted-foreground">{gt`Machine`}</span>
                    <span className="min-w-0 text-right font-medium break-words text-foreground">
                      {item.machine}
                    </span>
                  </div>
                ) : null}
                {item.reason !== undefined ? (
                  <p className="max-h-40 overflow-y-auto rounded-lg border border-border/45 bg-foreground/[0.03] px-2.5 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground/90 dark:bg-white/[0.035]">
                    {item.reason}
                  </p>
                ) : null}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-1.5 border-t border-border/50 px-4 py-2.5">
              <Button size="xs" variant="outline" onClick={openThread}>
                {gt`Open thread`}
                <ArrowUpRightIcon className="size-3.5" />
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </li>
  );
}
