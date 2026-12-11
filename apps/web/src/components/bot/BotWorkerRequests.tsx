import { useAtomValue } from "@effect/atom-react";
import {
  type BotWorkerRequest,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT, useMessages } from "gt-react";
import * as Option from "effect/Option";
import { ShieldIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { ApprovalText } from "../chat/ApprovalText";
import { OtherThreadApproval } from "../chat/ChildThreadApprovals";
import { environmentCatalog } from "~/connection/catalog";
import { NukoWorkerAlwaysAllow } from "~/nuko/approvalRules/NukoApprovalRuleActions"; // nuko:
import {
  nukoAllowedByRule,
  subscribeNukoAllowedByRule,
} from "~/nuko/approvalRules/ruleAllowedRequests"; // nuko:
import { NukoDecisionCard, NukoDecisionResolved } from "~/nuko/botUi/NukoDecisionCard"; // nuko:
import { useEnvironmentThread } from "~/state/threads";
import { nukoApprovalOutcomeText } from "./BotTimelineRows";
import { nukoSettledWorkerRequests, nukoWorkerRequestKey } from "./botWorkerRequests.logic";

/**
 * A worker's approval as a card in its Bot's chat: which worker asks, on which machine, what it
 * would run, and the answers, which go to the worker's own request. What surrounds the request
 * (hooks, app, reason, full access) waits behind Details.
 */
function WorkerRequestCard({ request }: { request: BotWorkerRequest }) {
  const gt = useGT();
  const m = useMessages();
  const { approval } = request;
  const machine = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(
    request.thread.environmentId,
  )?.target.label;
  const hasContext =
    approval.pushHooks !== undefined ||
    Boolean(approval.appName) ||
    Boolean(approval.reason) ||
    approval.fullAccessOverride !== undefined;
  return (
    <NukoDecisionCard
      role="region"
      aria-label={gt`Request from ${{ title: request.title }}`}
      icon={ShieldIcon}
      kind={<T context="label on a card that waits for the user's approval">Needs your OK</T>}
      ask={approval.pushHooks ? m(PUSH_HOOKS_APPROVAL_QUESTION) : request.title}
      context={
        // A push-hook card asks the hooks question, so its context names the worker instead.
        approval.pushHooks
          ? machine === undefined
            ? request.title
            : gt({
                context: "a worker's approval card: the worker's title, and on which computer",
              })`${{ title: request.title }}, on ${{ machine }}`
          : machine === undefined
            ? gt({ context: "a worker's approval card: who asks" })`A worker asks`
            : gt({
                context: "a worker's approval card: who asks, and on which computer",
              })`A worker asks, on ${{ machine }}`
      }
      actions={
        <div className="flex min-w-0 flex-col text-sm">
          <OtherThreadApproval thread={request.thread} approval={approval} part="actions" />
          <NukoWorkerAlwaysAllow request={request} /> {/* nuko: */}
        </div>
      }
      details={
        hasContext ? (
          <div className="text-sm">
            <OtherThreadApproval thread={request.thread} approval={approval} part="context" />
          </div>
        ) : undefined
      }
    >
      {approval.pushHooks ? null : (
        // The request as it will run, with characters a screen would not draw named.
        <ApprovalText text={approval.detail || approval.requestKind} className="max-h-15" />
      )}
    </NukoDecisionCard>
  );
}

/** An answered worker request, as one line: what the user decided, read from the worker's own request. */
function WorkerReceipt({ request }: { request: BotWorkerRequest }) {
  const gt = useGT();
  const resolve = useMessages();
  const worker = useEnvironmentThread(request.thread.environmentId, request.thread.threadId);
  const runtimeRequest = Option.getOrUndefined(worker.data)?.runtimeRequests.find(
    (candidate) => candidate.id === request.approval.requestId,
  );
  const allowedByRule = useSyncExternalStore(subscribeNukoAllowedByRule, () =>
    nukoAllowedByRule(request.thread, request.approval.requestId),
  );
  // Waiting again: its card shows instead.
  if (runtimeRequest?.status === "pending") return null;
  const { text, decided } = nukoApprovalOutcomeText(
    runtimeRequest === undefined
      ? undefined
      : runtimeRequest.decision === undefined
        ? { status: runtimeRequest.status }
        : { status: runtimeRequest.status, decision: runtimeRequest.decision },
    resolve,
    allowedByRule,
  );
  return (
    <NukoDecisionResolved
      aria-label={gt`Request from ${{ title: request.title }}`}
      closed={!decided}
      text={gt({
        context: "an answered worker approval: how it ended, then the worker's title",
      })`${{ outcome: text }}: ${{ title: request.title }}`}
    />
  );
}

/**
 * The worker requests that stopped waiting while this Bot chat was open, so each keeps a line
 * after it is answered, even when it was the last one. Starts empty for each chat (`chatKey`).
 */
export function useNukoWorkerReceipts(
  requests: ReadonlyArray<BotWorkerRequest>,
  chatKey: string | null,
): ReadonlyArray<BotWorkerRequest> {
  const signature = requests.map(nukoWorkerRequestKey).join("\n");
  const [tracked, setTracked] = useState<{
    readonly chatKey: string | null;
    readonly signature: string;
    readonly requests: ReadonlyArray<BotWorkerRequest>;
    readonly settled: ReadonlyArray<BotWorkerRequest>;
  }>({ chatKey, signature, requests, settled: [] });
  if (tracked.chatKey !== chatKey) {
    setTracked({ chatKey, signature, requests, settled: [] });
  } else if (tracked.signature !== signature) {
    setTracked({
      chatKey,
      signature,
      requests,
      settled: nukoSettledWorkerRequests(tracked.requests, requests, tracked.settled),
    });
  }
  return tracked.chatKey === chatKey ? tracked.settled : [];
}

/**
 * The approvals the Bot's workers wait on, answered on each worker's own request, after the
 * lines the answered ones left (`settled`, from `useNukoWorkerReceipts`).
 */
export function BotWorkerRequests({
  requests,
  settled,
}: {
  requests: ReadonlyArray<BotWorkerRequest>;
  settled: ReadonlyArray<BotWorkerRequest>;
}) {
  if (requests.length === 0 && settled.length === 0) return null;
  return (
    <div className="chat-content-lane flex flex-col gap-3 pb-2">
      {settled.map((request) => (
        <WorkerReceipt key={nukoWorkerRequestKey(request)} request={request} />
      ))}
      {requests.map((request) => (
        <WorkerRequestCard key={nukoWorkerRequestKey(request)} request={request} />
      ))}
    </div>
  );
}
