import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  CircleXIcon,
  type LucideIcon,
} from "lucide-react";
import { use } from "react";

import { TimelineRowCtx, type TimelineRow } from "~/components/chat/timelineRowContext";
import { environmentThreadDetails } from "~/state/threads";

import { type NukoApprovalOutcome, nukoApprovalOutcome } from "./botReceipts.logic";

/**
 * How one approval request ended, read from the thread's structure, which does not change while a
 * reply streams. A plain word, so a receipt re-renders only when its own outcome changes.
 */
const outcomeAtom = Atom.family((key: string) => {
  const [environmentId, threadId, requestId] = JSON.parse(key) as [EnvironmentId, ThreadId, string];
  const ref = scopeThreadRef(environmentId, threadId);
  return Atom.make((get): NukoApprovalOutcome => {
    const structure = get(environmentThreadDetails.quietThreadAtom(ref));
    return nukoApprovalOutcome(
      structure?.projection.runtimeRequests.find((request) => request.id === requestId),
    );
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`nuko-bot-receipt-outcome:${key}`));
});

function ReceiptLine(props: {
  kind: "approval" | "answer";
  icon: LucideIcon;
  tone?: "error";
  label: string;
  /** Code or a choice, set apart after the label. */
  detail?: string | undefined;
  code?: boolean;
}) {
  const Icon = props.icon;
  return (
    <p
      data-nuko-bot-receipt={props.kind}
      className="m-0 flex max-w-xl min-w-0 items-center gap-2 px-1.5 py-0.5 text-sm text-muted-foreground"
    >
      <Icon
        aria-hidden
        strokeWidth={1.75}
        className={
          props.tone === "error" ? "size-4 shrink-0 text-destructive-foreground" : "size-4 shrink-0"
        }
      />
      {/* The label and what it names read as one phrase: "Approved: git push". */}
      <span className="flex min-w-0 items-baseline gap-1">
        <span className="shrink-0">
          {props.label}
          {props.detail === undefined ? null : ":"}
        </span>
        {props.detail === undefined ? null : props.code === true ? (
          <code className="min-w-0 truncate rounded-xs bg-muted px-1.5 py-px font-mono text-xs text-foreground">
            {props.detail}
          </code>
        ) : (
          <span className="min-w-0 truncate text-foreground">{props.detail}</span>
        )}
      </span>
    </p>
  );
}

function ApprovalReceipt(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  requestId: string;
  detail: string | undefined;
}) {
  const gt = useGT();
  const outcome = useAtomValue(
    outcomeAtom(JSON.stringify([props.environmentId, props.threadId, props.requestId])),
  );
  const line = (icon: LucideIcon, label: string, tone?: "error") => (
    <ReceiptLine
      kind="approval"
      icon={icon}
      label={label}
      detail={props.detail}
      code
      {...(tone === undefined ? {} : { tone })}
    />
  );
  switch (outcome) {
    case "approved":
      return line(
        CircleCheckIcon,
        gt({ context: "how one of a Bot's approval requests ended, in its chat" })`Approved`,
      );
    case "allowed-session":
      return line(
        CircleCheckIcon,
        gt({
          context: "how one of a Bot's approval requests ended, in its chat",
        })`Allowed for this session`,
      );
    case "allowed-always":
      return line(
        CircleCheckIcon,
        gt({
          context: "how one of a Bot's approval requests ended, in its chat",
        })`Allowed from now on`,
      );
    case "declined":
      return line(
        CircleXIcon,
        gt({ context: "how one of a Bot's approval requests ended, in its chat" })`Declined`,
        "error",
      );
    case "cancelled":
      return line(
        CircleSlashIcon,
        gt({ context: "how one of a Bot's approval requests ended, in its chat" })`Cancelled`,
      );
    case "closed":
      return line(
        CircleSlashIcon,
        gt({
          context: "how one of a Bot's approval requests ended, in its chat",
        })`Closed without an answer`,
      );
    case "unknown":
      return line(
        CircleDashedIcon,
        gt({ context: "how one of a Bot's approval requests ended, in its chat" })`Approval`,
      );
  }
}

/**
 * nuko: one of the Bot's own approvals or questions the user answered, as one quiet line in the
 * Conversations layout's Bot chat.
 */
export function NukoBotReceiptTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "nuko-bot-receipt" }>;
}) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const { receipt } = row;
  if (receipt.kind === "answer") {
    return (
      <ReceiptLine
        kind="answer"
        icon={CircleCheckIcon}
        label={gt({ context: "the user answered a Bot's question, in its chat" })`Answered`}
        detail={receipt.text === "" ? undefined : receipt.text}
      />
    );
  }
  if (ctx.bot === null) return null;
  return (
    <ApprovalReceipt
      environmentId={ctx.activeThreadEnvironmentId}
      threadId={ctx.bot.threadId}
      requestId={receipt.requestId}
      detail={receipt.detail}
    />
  );
}
