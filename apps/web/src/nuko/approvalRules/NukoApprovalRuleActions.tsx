import {
  AuthOrchestrationOperateScope,
  type ProviderApprovalOption,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type NukoAlwaysAllowApproval as NukoAlwaysAllowRequest,
  nukoAlwaysAllow,
  nukoAlwaysAllowOffer,
} from "@t3tools/client-runtime/nuko/approval-rules";
import { T, useGT, Var } from "gt-react";
import { ShieldCheckIcon, TimerOffIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { nukoRecordWorkerApprovalReceipt } from "~/components/bot/botWorkerReceipts";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { NukoApprovalRuleDialog } from "./NukoApprovalRules";
import { useNukoApprovalRules } from "./useApprovalRules";

/** The Bot a worker is grouped under, or null for a thread that is no Bot's worker. */
export function useNukoWorkerBot(worker: ScopedThreadRef): ScopedThreadRef | null {
  const shell = useQuietThreadShell(worker);
  const botId = shell?.groupedUnderThreadId ?? null;
  return botId === null ? null : scopeThreadRef(worker.environmentId, botId as ThreadId);
}

export interface NukoAlwaysAllowApproval extends NukoAlwaysAllowRequest {
  readonly requestId: RuntimeRequestId;
}

/**
 * "Always allow next time" on a worker's approval card: approves this request and saves an Allow
 * rule for this kind of action, whose text it shows before the click. The rule can be edited or
 * removed later on the Bot's page.
 */
export function NukoAlwaysAllowButton(props: {
  botRef: ScopedThreadRef | null;
  worker: ScopedThreadRef;
  approval: NukoAlwaysAllowApproval;
  title: string;
  className?: string;
}) {
  const gt = useGT();
  const editor = useNukoApprovalRules(props.botRef);
  const canRespond = useEnvironmentScope(props.worker.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const offer =
    props.botRef === null || !editor.isBot || !editor.canEdit || !canRespond
      ? null
      : nukoAlwaysAllowOffer(editor.rules, props.approval);
  if (props.botRef === null || offer === null) return null;
  const botRef = props.botRef;
  const { ruleText, exists } = offer;
  const click = async () => {
    if (busy) return;
    setBusy(true);
    const outcome = await nukoAlwaysAllow(offer, {
      approve: async () => {
        const approved = await respond({
          environmentId: props.worker.environmentId,
          input: {
            threadId: props.worker.threadId,
            requestId: props.approval.requestId,
            decision: "accept",
          },
        }).then((answered) => answered._tag !== "Failure");
        if (approved) {
          nukoRecordWorkerApprovalReceipt(botRef, {
            thread: props.worker,
            requestId: props.approval.requestId,
            title: props.title,
            outcome: "approved",
          });
        }
        return approved;
      },
      addRule: (text) => editor.add("allow", text),
    });
    setBusy(false);
    if (outcome.kind === "saved" || outcome.kind === "existing") {
      nukoRecordWorkerApprovalReceipt(botRef, {
        thread: props.worker,
        requestId: props.approval.requestId,
        title: props.title,
        outcome: "allowed-always",
      });
    } else if (outcome.kind === "unsaved") {
      nukoRecordWorkerApprovalReceipt(botRef, {
        thread: props.worker,
        requestId: props.approval.requestId,
        title: props.title,
        outcome: "approved",
      });
    }
    if (outcome.kind === "not-approved")
      toastManager.add({ type: "error", title: gt`Could not approve this request` });
    if (outcome.kind === "unsaved")
      toastManager.add({
        type: "warning",
        title: gt`Approved this request, but the rule was not saved`,
      });
    if (outcome.kind === "saved") {
      const { rule } = outcome;
      toastManager.add({
        type: "success",
        title: gt`Approved, and saved a rule for next time`,
        description: rule.text,
        actionProps: { children: gt`Edit rule`, onClick: () => setEditing(rule.id) },
      });
    }
  };
  return (
    <div className={props.className ?? "mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"}>
      <Button size="compact" variant="outline" disabled={busy} onClick={() => void click()}>
        <T>Always allow next time</T>
      </Button>
      <span className="min-w-0 text-xs text-muted-foreground">
        {exists ? (
          <T>
            Your rule already says: <Var>{ruleText}</Var>
          </T>
        ) : (
          <T>
            Adds the rule: <Var>{ruleText}</Var>
          </T>
        )}
      </span>
      <NukoApprovalRuleDialog botRef={botRef} ruleId={editing} onClose={() => setEditing(null)} />
    </div>
  );
}

/** "Always allow next time" under a worker's approval card in its Bot's chat. */
export function NukoWorkerAlwaysAllow(props: {
  request: {
    readonly thread: ScopedThreadRef;
    readonly title: string;
    readonly approval: {
      readonly requestId: RuntimeRequestId;
      readonly requestKind: string;
      readonly detail?: string | undefined;
      readonly options?: ReadonlyArray<Pick<ProviderApprovalOption, "decision">> | undefined;
      readonly responseCapability: "live" | "not_resumable";
    };
  };
}) {
  const botRef = useNukoWorkerBot(props.request.thread);
  const { approval } = props.request;
  return (
    <NukoAlwaysAllowButton
      botRef={botRef}
      worker={props.request.thread}
      title={props.request.title}
      approval={{
        requestId: approval.requestId,
        requestKind: approval.requestKind,
        detail: approval.detail,
        options: approval.options,
        live: approval.responseCapability === "live",
      }}
    />
  );
}

/** The quiet line a Bot's chat shows when a saved rule approved a worker's action. */
export function NukoAutoApprovedLine(props: {
  botRef: ScopedThreadRef;
  title: string;
  ruleId: string;
  onOpenWorker: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <div className="flex min-w-0 items-center gap-2 px-1 text-xs text-muted-foreground">
      <ShieldCheckIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      <span className="min-w-0 truncate">
        <button
          type="button"
          onClick={props.onOpenWorker}
          className="rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {props.title}
        </button>
        {": "}
        <T>Auto-approved by your saved rule</T>
        {" · "}
        <button
          type="button"
          onClick={() => setEditing(props.ruleId)}
          className="rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <T>Edit rule</T>
        </button>
      </span>
      <NukoApprovalRuleDialog
        botRef={props.botRef}
        ruleId={editing}
        onClose={() => setEditing(null)}
      />
    </div>
  );
}

/** How many lapse notices a thread shows: none unless it is a Bot with some. */
export function useNukoApprovalLapseCount(threadRef: ScopedThreadRef | null): number {
  return useNukoApprovalRules(threadRef).lapses.length;
}

/** Approvals that lapsed with nobody answering, in the Bot's chat until the owner clears them. */
export function NukoApprovalLapses(props: { threadRef: ScopedThreadRef | null }) {
  const gt = useGT();
  const editor = useNukoApprovalRules(props.threadRef);
  const canDismiss = useEnvironmentScope(
    props.threadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  if (!editor.isBot || editor.lapses.length === 0) return null;
  return (
    <ul className="chat-content-lane flex flex-col gap-1 pb-2" aria-label={gt`Lapsed approvals`}>
      {editor.lapses.map((lapse) => (
        <li
          key={lapse.requestId}
          className="flex min-w-0 items-center gap-2 px-1 text-xs text-muted-foreground"
        >
          <TimerOffIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
          <span className="min-w-0 flex-1 truncate">
            <T>
              No answer in time, so <Var>{editor.botName}</Var> didn't do this:{" "}
              <Var>{lapse.title}</Var>
            </T>
          </span>
          {canDismiss ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Dismiss`}
              onClick={() => void editor.dismissLapse(lapse.requestId)}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
