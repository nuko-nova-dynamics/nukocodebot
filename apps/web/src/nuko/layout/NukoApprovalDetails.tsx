import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import { type Msg, msg, useMessages } from "gt-react";

import { ApprovalText } from "~/components/chat/ApprovalText";
import { PushHooksApprovalDetails } from "~/components/chat/PushHooksApprovalDetails";

/** What an approval card asks, one plain sentence per kind of request. */
const ASK = {
  command: msg({ context: "a Bot's approval card asks the user" })`Run this command?`,
  "file-change": msg({ context: "a Bot's approval card asks the user" })`Change this file?`,
  "file-read": msg({ context: "a Bot's approval card asks the user" })`Read this file?`,
  permission: msg({ context: "a Bot's approval card asks the user" })`Grant this permission?`,
  "mcp-elicitation": msg({ context: "a Bot's approval card asks the user" })`Give this app access?`,
} satisfies Record<ThreadPendingApproval["requestKind"], string | Msg>;

/** The question an approval card asks: the push hooks question, or one per kind of request. */
export function useNukoApprovalAsk(
  approval: Pick<ThreadPendingApproval, "requestKind" | "pushHooks">,
): string {
  const m = useMessages();
  return approval.pushHooks ? m(PUSH_HOOKS_APPROVAL_QUESTION) : m(ASK[approval.requestKind]);
}

/**
 * nuko: what an approval names, as a Bot's chat shows it in the Conversations layout: the branch
 * and hooks of a push hooks request or the request itself, the app and the provider's reason, and
 * why it asks under full access. A Bot's approval card and its card on the Desk both show it, so
 * neither answers a request with less in view than the other.
 */
export function NukoApprovalDetails(props: {
  approval: Pick<
    ThreadPendingApproval,
    "detail" | "pushHooks" | "appName" | "reason" | "fullAccessOverride"
  >;
}) {
  const { approval } = props;
  const m = useMessages();
  return (
    <>
      {approval.pushHooks ? (
        <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
      ) : approval.detail ? (
        <div className="rounded-sm bg-muted px-3 py-2">
          <ApprovalText text={approval.detail} className="text-sm text-foreground" />
        </div>
      ) : null}
      {approval.appName || approval.reason ? (
        <div
          className="flex min-w-0 flex-col gap-1 text-sm text-muted-foreground"
          data-nuko-approval-reason=""
        >
          {approval.appName ? <span className="wrap-anywhere">{approval.appName}</span> : null}
          {approval.reason ? (
            <span className="select-text wrap-anywhere">{approval.reason}</span>
          ) : null}
        </div>
      ) : null}
      {approval.fullAccessOverride ? (
        <p className="m-0 text-sm text-muted-foreground">
          <span className="font-medium text-foreground">{m(FULL_ACCESS_OVERRIDE_QUESTION)}</span>{" "}
          {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
        </p>
      ) : null}
    </>
  );
}
