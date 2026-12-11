import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import { msg, T, useMessages, type Msg } from "gt-react";
import { ShieldIcon } from "lucide-react";
import { memo, use } from "react";
import { type PendingApproval } from "../../session-logic";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ApprovalText } from "./ApprovalText";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { ToolActivityIconView, type WorkEntryIconName } from "./TimelineToolActivityIcon";
import { TimelineRowCtx } from "./timelineRowContext";
import { WorkLogRow } from "./WorkLog";
import { NukoDecisionCard } from "~/nuko/botUi/NukoDecisionCard"; // nuko:

const APPROVAL_PRESENTATION = {
  command: {
    icon: "terminal",
    label: msg("Command approval"),
    detailLabel: msg({ context: "noun, shell command awaiting approval" })`Command`,
  },
  "file-change": {
    icon: "square-pen",
    label: msg("File change approval"),
    detailLabel: msg("File change"),
  },
  "file-read": { icon: "eye", label: msg("File read approval"), detailLabel: msg("File to read") },
  permission: {
    icon: "wrench",
    label: msg("App permission approval"),
    detailLabel: msg("Permission request"),
  },
  "mcp-elicitation": {
    icon: "hammer",
    label: msg("App access approval"),
    detailLabel: msg("App access request"),
  },
} satisfies Record<
  PendingApproval["requestKind"],
  { icon: WorkEntryIconName; label: string; detailLabel: string | Msg }
>;

/** nuko: the question a Bot's approval card asks, one plain sentence per kind of request. */
const BOT_APPROVAL_ASK = {
  command: msg({ context: "a Bot's approval card asks the user" })`Run this command?`,
  "file-change": msg({ context: "a Bot's approval card asks the user" })`Make this file change?`,
  "file-read": msg({ context: "a Bot's approval card asks the user" })`Read this file?`,
  permission: msg({ context: "a Bot's approval card asks the user" })`Grant this permission?`,
  "mcp-elicitation": msg({
    context: "a Bot's approval card asks the user",
  })`Allow this app access?`,
} satisfies Record<PendingApproval["requestKind"], string | Msg>;

/**
 * nuko: a Bot's own approval as a card in its chat: what it asks, the first line of what would
 * run, the answers, and the whole request behind Details.
 */
function BotPendingApprovalCard({ approval }: { approval: PendingApproval }) {
  const { respondingRequestIds, canOperateThread, onRespondToApproval } = use(TimelineRowCtx);
  const m = useMessages();
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  const { pushHooks } = approval;
  const label = pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : presentation.label;
  const canRespond = approval.responseCapability === "live";
  return (
    <NukoDecisionCard
      aria-label={m(label)}
      data-v2-item-type="approval_request"
      icon={ShieldIcon}
      kind={<T context="label on a Bot's card that waits for the user's approval">Needs your OK</T>}
      ask={pushHooks ? m(PUSH_HOOKS_APPROVAL_QUESTION) : m(BOT_APPROVAL_ASK[approval.requestKind])}
      context={approval.appName}
      notice={
        canRespond ? undefined : (
          <T>Provider process is gone. Interrupt or restart the run to respond.</T>
        )
      }
      actions={
        canRespond && onRespondToApproval ? (
          <ComposerPendingApprovalActions
            requestId={approval.requestId}
            disabled={!canOperateThread}
            isResponding={respondingRequestIds.includes(approval.requestId)}
            canRespond={canRespond}
            options={approval.options}
            onRespondToApproval={onRespondToApproval}
          />
        ) : undefined
      }
      details={
        pushHooks || approval.reason || approval.fullAccessOverride ? (
          <div className="flex min-w-0 flex-col gap-2 text-sm">
            {pushHooks ? <PushHooksApprovalDetails pushHooks={pushHooks} /> : null}
            {approval.reason ? (
              <p className="text-(--nk-ink-2) select-text wrap-anywhere">{approval.reason}</p>
            ) : null}
            {approval.fullAccessOverride ? (
              <p className="text-(--nk-ink-2)">
                {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
              </p>
            ) : null}
          </div>
        ) : undefined
      }
    >
      {pushHooks ? null : (
        // The request as it will run, with characters a screen would not draw named.
        <ApprovalText
          text={approval.detail || m(presentation.label)}
          label={m(presentation.detailLabel)}
          className="max-h-15"
        />
      )}
    </NukoDecisionCard>
  );
}

export const TimelinePendingApprovalRow = memo(function TimelinePendingApprovalRow({
  approval,
}: {
  approval: PendingApproval;
}) {
  const { respondingRequestIds, canOperateThread, onRespondToApproval, bot } = use(TimelineRowCtx);
  const m = useMessages();
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  // T3 Code's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = approval;
  const label = pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : presentation.label;
  const canRespond = approval.responseCapability === "live";
  if (bot !== null) return <BotPendingApprovalCard approval={approval} />; // nuko:
  return (
    <WorkLogRow
      role="group"
      aria-label={m(label)}
      data-v2-item-type="approval_request"
      wrapLabel
      icon={
        <ToolActivityIconView
          icon={undefined}
          fallbackName={pushHooks ? "terminal" : presentation.icon}
          className="block size-4 shrink-0 stroke-2 text-icon-muted"
          muted
        />
      }
      label={
        pushHooks ? (
          <span className="block min-w-0 text-foreground select-text! wrap-anywhere">
            {m(PUSH_HOOKS_APPROVAL_QUESTION)}
          </span>
        ) : (
          <ApprovalText
            text={approval.detail || m(presentation.label)}
            label={m(presentation.detailLabel)}
          />
        )
      }
    >
      <div className="ms-7.5 flex min-w-0 flex-col gap-1 pb-1 text-xs">
        {pushHooks ? <PushHooksApprovalDetails pushHooks={pushHooks} /> : null}
        {approval.appName ? (
          <span className="text-muted-foreground wrap-anywhere">{approval.appName}</span>
        ) : null}
        {approval.reason ? (
          <span className="text-muted-foreground select-text wrap-anywhere">{approval.reason}</span>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {canRespond ? (
            <>
              <span className="inline-flex items-center gap-1 text-warning">
                <ShieldIcon aria-hidden className="size-3 shrink-0" />
                <T>Waiting for approval</T>
              </span>
              {onRespondToApproval ? (
                <div className="flex flex-wrap items-center gap-2">
                  <ComposerPendingApprovalActions
                    requestId={approval.requestId}
                    disabled={!canOperateThread}
                    isResponding={respondingRequestIds.includes(approval.requestId)}
                    canRespond={canRespond}
                    options={approval.options}
                    onRespondToApproval={onRespondToApproval}
                  />
                </div>
              ) : null}
            </>
          ) : (
            <span className="text-warning">
              <T>Provider process is gone. Interrupt or restart the run to respond.</T>
            </span>
          )}
          {approval.fullAccessOverride ? (
            <Popover>
              <PopoverTrigger openOnHover render={<InlineButton tone="muted" />}>
                {m(FULL_ACCESS_OVERRIDE_QUESTION)}
              </PopoverTrigger>
              <PopoverPopup
                aria-label={m(FULL_ACCESS_OVERRIDE_QUESTION)}
                tooltipStyle
                side="top"
                className="max-w-[min(22rem,calc(100vw-2rem))] whitespace-normal"
              >
                {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
              </PopoverPopup>
            </Popover>
          ) : null}
        </div>
      </div>
    </WorkLogRow>
  );
});
