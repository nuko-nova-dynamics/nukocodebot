import { T } from "gt-react";
import { use } from "react";

import { ComposerPendingApprovalActions } from "~/components/chat/ComposerPendingApprovalActions";
import { TimelineRowCtx } from "~/components/chat/timelineRowContext";
import { cn } from "~/lib/utils";
import type { PendingApproval } from "~/session-logic";

import { NUKO_DECISION_CARD_SURFACE } from "./decisionCard";
import { NukoApprovalDetails, useNukoApprovalAsk } from "./NukoApprovalDetails";

/**
 * nuko: the Bot's own approval in its chat, in the Conversations layout: the Desk's solid card
 * with the ask, the request as it will run, and the chat's own answers. Every answer the request
 * offers stays, through the same actions the stock row uses.
 */
export function NukoBotApprovalCard(props: { approval: PendingApproval }) {
  const { approval } = props;
  const {
    respondingRequestIds,
    canOperateThread,
    onRespondToApproval,
    activeThreadEnvironmentId,
  } = use(TimelineRowCtx);
  const ask = useNukoApprovalAsk(approval);
  const canRespond = approval.responseCapability === "live";
  return (
    <div
      role="group"
      aria-label={ask}
      data-v2-item-type="approval_request"
      data-nuko-decision-card="approval"
      className={cn(
        "flex w-full max-w-xl min-w-0 flex-col gap-3 px-4 py-4",
        NUKO_DECISION_CARD_SURFACE,
      )}
    >
      <p className="m-0 text-sm font-semibold text-foreground">{ask}</p>
      <NukoApprovalDetails approval={approval} />
      {canRespond ? (
        onRespondToApproval ? (
          <div data-nuko-controls="" className="flex flex-wrap items-center gap-2">
            <ComposerPendingApprovalActions
              environmentId={activeThreadEnvironmentId}
              requestId={approval.requestId}
              disabled={!canOperateThread}
              isResponding={respondingRequestIds.includes(approval.requestId)}
              canRespond={canRespond}
              options={approval.options}
              onRespondToApproval={onRespondToApproval}
            />
          </div>
        ) : null
      ) : (
        <p className="m-0 text-sm text-warning-foreground">
          <T>Provider process is gone. Interrupt or restart the run to respond.</T>
        </p>
      )}
    </div>
  );
}
