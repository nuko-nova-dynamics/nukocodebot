import type { BotWorkerRequest } from "@t3tools/client-runtime/state/thread-requests";
import type { ProviderApprovalDecision, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CircleCheckIcon, CircleSlashIcon, CircleXIcon } from "lucide-react";
import { useState } from "react";

import { OtherThreadApproval } from "../chat/ChildThreadApprovals";
import { ComposerBanner } from "../chat/ComposerBanner";
import { NukoWorkerAlwaysAllow } from "~/nuko/approvalRules/NukoApprovalRuleActions"; // nuko:
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  type NukoWorkerApprovalReceipt,
  nukoDecisionReceiptOutcome,
  nukoRecordWorkerRequestReceipt,
  nukoWorkerRequestKey,
} from "./botWorkerReceipts";

function WorkerApproval({
  request,
  onResponded,
}: {
  request: BotWorkerRequest;
  onResponded: (decision: ProviderApprovalDecision | undefined) => void;
}) {
  const gt = useGT();
  const [collapsed, setCollapsed] = useState(false);
  const { approval } = request;
  return (
    <Collapsible open={!collapsed} onOpenChange={(open) => setCollapsed(!open)}>
      <CollapsibleTrigger
        render={<ComposerBanner.Row render={<button type="button" />} />}
        title={collapsed ? gt`Show the approval` : gt`Hide the approval`}
        className="px-4 py-1.5"
      >
        <ComposerBanner.Content>
          <span className="max-w-1/3 min-w-0 truncate font-medium text-foreground">
            {request.title}
          </span>
          <ComposerBanner.Separator />
          <span className="min-w-0 shrink-0 truncate text-muted-foreground">
            <T>Needs approval</T>
          </span>
          {collapsed ? (
            <>
              <ComposerBanner.Separator />
              <span className="min-w-0 flex-1 truncate text-secondary-label">
                {approval.detail || approval.requestKind}
              </span>
            </>
          ) : null}
        </ComposerBanner.Content>
        <ComposerBanner.Actions className="gap-0">
          <ComposerBanner.ToggleIcon expanded={!collapsed} />
        </ComposerBanner.Actions>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="ps-6 pe-4 pt-0.5 pb-2 sm:ps-5.5">
          <OtherThreadApproval
            thread={request.thread}
            approval={approval}
            onResponded={onResponded}
          />
          <NukoWorkerAlwaysAllow request={request} /> {/* nuko: */}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function WorkerRequestCard({
  request,
  botRef,
}: {
  request: BotWorkerRequest;
  botRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  return (
    <ComposerBanner.Root
      detached
      variant="info"
      role="region"
      aria-label={gt`Request from ${{ title: request.title }}`}
    >
      <WorkerApproval
        request={request}
        onResponded={(decision) => {
          if (botRef === null) return;
          nukoRecordWorkerRequestReceipt(botRef, request, nukoDecisionReceiptOutcome(decision));
        }}
      />
    </ComposerBanner.Root>
  );
}

function WorkerReceipt({ receipt }: { receipt: NukoWorkerApprovalReceipt }) {
  const gt = useGT();
  const text = (() => {
    switch (receipt.outcome) {
      case "approved":
        return gt({ context: "a worker approval the user answered" })`You approved`;
      case "allowed-session":
        return gt({
          context: "a worker approval the user answered",
        })`You allowed it for this session`;
      case "allowed-always":
        return gt({ context: "a worker approval the user answered" })`You allowed it from now on`;
      case "declined":
        return gt({ context: "a worker approval the user answered" })`You declined`;
      case "cancelled":
        return gt({ context: "a worker approval the user answered" })`You cancelled it`;
      case "closed":
        return gt({
          context: "a worker approval that closed without the user's answer",
        })`Closed without an answer`;
    }
  })();
  const Icon =
    receipt.outcome === "declined"
      ? CircleXIcon
      : receipt.outcome === "cancelled" || receipt.outcome === "closed"
        ? CircleSlashIcon
        : CircleCheckIcon;
  return (
    <div
      role="group"
      aria-label={gt`Request from ${{ title: receipt.title }}`}
      className="chat-content-lane flex max-w-xl min-w-0 items-center gap-2 px-1.5 py-0.5 text-sm text-muted-foreground"
    >
      <Icon aria-hidden strokeWidth={1.75} className="size-4 shrink-0" />
      <span className="min-w-0 wrap-break-word">
        {gt`${{ outcome: text }}: ${{ title: receipt.title }}`}
      </span>
    </div>
  );
}

/** The approvals the Bot's workers wait on, answered on each worker's own request. */
export function BotWorkerRequests({
  requests,
  receipts = [],
  botRef = null,
}: {
  requests: ReadonlyArray<BotWorkerRequest>;
  receipts?: ReadonlyArray<NukoWorkerApprovalReceipt>;
  botRef?: ScopedThreadRef | null;
}) {
  if (requests.length === 0 && receipts.length === 0) return null;
  return (
    <div className="chat-content-lane flex flex-col gap-2 pb-2">
      {receipts.map((receipt) => (
        <WorkerReceipt
          key={nukoWorkerRequestKey(receipt.thread, receipt.requestId)}
          receipt={receipt}
        />
      ))}
      {requests.map((request) => (
        <WorkerRequestCard
          key={nukoWorkerRequestKey(request.thread, request.approval.requestId)}
          request={request}
          botRef={botRef}
        />
      ))}
    </div>
  );
}
