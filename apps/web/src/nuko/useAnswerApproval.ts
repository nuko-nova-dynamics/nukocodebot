import {
  nukoApprovalDeliveryStatus,
  nukoWaitForApprovalDelivery,
} from "@t3tools/client-runtime/nuko/approval-rules";
import type {
  ProviderApprovalDecision,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

const DELIVERY_WATCH_MS = 15 * 60_000;

export function useAnswerApproval(
  thread: ScopedThreadRef,
  requestId: RuntimeRequestId,
  on?: {
    readonly answered: (decision: ProviderApprovalDecision) => void;
    readonly undelivered: () => void;
  },
): (decision: ProviderApprovalDecision) => Promise<boolean> {
  const gt = useGT();
  const navigate = useNavigate();
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const tell = (title: string, description: string) => {
    const toast = toastManager.add({
      type: "error",
      title,
      description,
      timeout: 0,
      actionProps: {
        children: gt`Open thread`,
        onClick: () => {
          toastManager.close(toast);
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(thread),
          });
        },
      },
    });
  };
  const watchDelivery = async () => {
    const atom = environmentThreadDetails.threadAtom(thread);
    const delivered = await nukoWaitForApprovalDelivery({
      registry: appAtomRegistry,
      atom,
      requestId,
      timeoutMs: DELIVERY_WATCH_MS,
    });
    if (delivered) return;
    if (nukoApprovalDeliveryStatus(appAtomRegistry.get(atom), requestId) !== "failed") return;
    on?.undelivered();
    tell(
      gt`Your answer did not reach the worker`,
      gt`It may still be waiting. Open the thread to check.`,
    );
  };
  return async (decision) => {
    const result = await respond({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId, decision },
    });
    if (result._tag === "Failure") {
      tell(gt`Your answer may not have gone through`, gt`Open the thread to check, or try again.`);
      return false;
    }
    on?.answered(decision);
    void watchDelivery();
    return true;
  };
}
