import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { NukoOpenWorkItem, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_LABEL_CLASS } from "~/components/chat/threadDetailsPanelStyles";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import { RelativeTime } from "~/components/RelativeTime";
import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";

const STATE_DOT: Record<NukoOpenWorkItem["state"], string> = {
  running: "bg-info",
  needsInput: "bg-warning",
  ended: "bg-warning",
  closed: "bg-muted-foreground/40",
};

function OpenWorkRow(props: { item: NukoOpenWorkItem; threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { item } = props;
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
  const open = () =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        scopeThreadRef(item.environmentId ?? props.threadRef.environmentId, item.threadId),
      ),
    });
  return (
    <li>
      <ThreadDetailsControl multiline onClick={open}>
        <span className="flex size-4 shrink-0 items-center justify-center self-start pt-1.5">
          <span aria-hidden className={cn("size-1.5 rounded-full", STATE_DOT[item.state])} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1 py-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
              {item.title}
            </span>
            {item.unreported === true ? (
              <span className="flex shrink-0">
                <Badge variant="warning" size="sm">
                  {gt({ context: "open work moved to Needs you" })`On your list`}
                </Badge>
              </span>
            ) : null}
          </span>
          <span className="block min-w-0 truncate text-xs font-normal text-muted-foreground">
            {state} · <RelativeTime timestamp={item.changedAt} />
            {item.machine === undefined ? null : <> · {item.machine}</>}
          </span>
        </span>
      </ThreadDetailsControl>
    </li>
  );
}

/**
 * What the Bot owes Julio a result for: each thread it started or handed work to, until it tells
 * him the outcome. Ended items it has not reported are marked; the server keeps the record.
 */
export function NukoBotOpenWork(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const bot = useQuietThreadShell(props.threadRef);
  const items = bot?.botConfig?.openWork ?? [];
  const hidden = bot?.botConfig?.openWorkHidden ?? 0;
  // The server orders them: Julio's list, then ended, then waiting for input, then running.
  const open = items.filter((item) => item.state !== "closed");
  const closed = items.filter((item) => item.state === "closed");
  if (open.length === 0 && closed.length === 0) return null;
  return (
    <ThreadDetailsSection headingId="bot-board-open-work" title={gt`Open work`}>
      {open.length === 0 ? null : (
        <ul aria-label={gt`Open work`} className="m-0 max-h-[18rem] list-none overflow-y-auto p-0">
          {open.map((item) => (
            <OpenWorkRow key={item.id} item={item} threadRef={props.threadRef} />
          ))}
        </ul>
      )}
      {hidden === 0 ? null : (
        <p className="px-2.5 py-1 text-xs text-muted-foreground">
          {gt`${{ count: hidden }} more not shown`}
        </p>
      )}
      {closed.length === 0 ? null : (
        <>
          <h4 className="px-2.5 pt-2 pb-1 text-xs font-medium text-muted-foreground">
            {gt`Closed without a report`}
          </h4>
          <ul aria-label={gt`Closed without a report`} className="m-0 list-none p-0">
            {closed.map((item) => (
              <ClosedRow key={item.id} item={item} threadRef={props.threadRef} />
            ))}
          </ul>
        </>
      )}
    </ThreadDetailsSection>
  );
}

/** Work the Bot (or Julio) closed without a report, with why, so nothing is waived unseen. */
function ClosedRow(props: { item: NukoOpenWorkItem; threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { item } = props;
  const who =
    item.closedBy === "julio"
      ? gt({ context: "open work closed by the user" })`Dismissed by you`
      : gt({ context: "open work closed by the Bot" })`Closed by the Bot`;
  return (
    <li>
      <ThreadDetailsControl
        multiline
        onClick={() =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              scopeThreadRef(item.environmentId ?? props.threadRef.environmentId, item.threadId),
            ),
          })
        }
      >
        <span className="flex size-4 shrink-0" />
        <span className="flex min-w-0 flex-1 flex-col gap-1 py-0.5">
          <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 truncate")}>
            {item.title}
          </span>
          <span className="block min-w-0 truncate text-xs font-normal text-muted-foreground">
            {who} · <RelativeTime timestamp={item.changedAt} />
            {item.reason === undefined ? null : <> · {item.reason}</>}
          </span>
        </span>
      </ThreadDetailsControl>
    </li>
  );
}
