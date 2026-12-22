import {
  nukoApprovalDeliveryStatus,
  nukoWaitForApprovalDelivery,
} from "@t3tools/client-runtime/nuko/approval-rules";
import type {
  ProviderApprovalDecision,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

const DELIVERY_WATCH_MS = 15 * 60_000;

export function useAnswerApproval(
  thread: ScopedThreadRef,
  requestId: RuntimeRequestId,
  onUndelivered?: () => void,
): (decision: ProviderApprovalDecision) => Promise<boolean> {
  const gt = useGT();
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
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
    onUndelivered?.();
    toastManager.add({
      type: "error",
      title: gt`Your answer did not reach the worker`,
      description: gt`It may still be waiting. Open the thread to check.`,
    });
  };
  return async (decision) => {
    const result = await respond({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId, decision },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Your answer may not have gone through`,
        description: gt`Open the thread to check, or try again.`,
      });
      return false;
    }
    void watchDelivery();
    return true;
  };
}
