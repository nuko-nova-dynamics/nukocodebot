import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  homeName,
  standbyCandidates,
  standbyOwnRequest,
  standbySetInput,
  type StandbyStatusLine,
  standbyStatusLine,
} from "@t3tools/client-runtime/nuko/standby";
import { enrollmentDecision } from "@t3tools/client-runtime/nuko/standby-enrollments";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type ScopedThreadRef, type StandbyStatus } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronRightIcon, MonitorIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Label } from "~/components/ui/label";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "~/components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { toastManager } from "~/components/ui/toast";
import { useNowMinute } from "~/hooks/useNowMinute";
import { m } from "~/i18n/messages";
import { useEnvironments } from "~/state/environments";
import { peerLinkEnvironment, useLinkedEnvironments } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn } from "~/lib/utils";
import { standbyEnrollmentEnvironment } from "./enrollmentsState";
import { standbyEnvironment } from "./state";

const NONE = "";

/**
 * A Bot's home and standby on its page. Home always answers on its own; the standby holds a copy
 * the Bot can be read from, and the server says why it is not ready. The standby answers only once
 * its owner approves the Bot there; a client signed in to the standby can approve it from here.
 */
export function NukoBotStandby(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, threadId } = props.threadRef;
  const environments = useEnvironments().environments;
  const canOperate = useAtomValue(standbyEnvironment.set.permissionAtom(environmentId));
  const nowMinute = useNowMinute();
  const status = useEnvironmentQuery(
    standbyEnvironment.status({ environmentId, input: { botThreadId: threadId } }),
    messages,
  );
  // Listing the links asks every linked machine whether it answers, so only a user who can change
  // the standby pays for it.
  const links = useEnvironmentQuery(
    canOperate ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
    messages,
  );
  const names = useLinkedEnvironments(environmentId);
  const setStandby = useAtomCommand(standbyEnvironment.set, { reportFailure: false });
  const [confirming, setConfirming] = useState<EnvironmentId | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const standbyId = status.data?.standbyEnvironmentId ?? null;
  // The approval is the standby's own decision; only a session there that may change its settings
  // reads the request or answers it, with the call its Settings use.
  const canApprove = useAtomValue(standbyEnrollmentEnvironment.decide.permissionAtom(standbyId));
  const requests = useEnvironmentQuery(
    canApprove && standbyId !== null
      ? standbyEnrollmentEnvironment.list({ environmentId: standbyId, input: {} })
      : null,
    messages,
  );
  const standbyMachine = environments.find((entry) => entry.environmentId === standbyId);
  const standbyConnected = standbyMachine?.connection.phase === "connected";
  const request = standbyConnected
    ? standbyOwnRequest(requests.data?.enrollments ?? [], status.data?.enrollmentId)
    : undefined;
  const decide = useAtomCommand(standbyEnrollmentEnvironment.decide, { reportFailure: false });
  const [approving, setApproving] = useState(false);
  const homeLabel = homeName(
    environmentId,
    environments.find((environment) => environment.environmentId === environmentId)?.label,
  );
  const candidates = standbyCandidates(links.data?.links ?? [], DateTime.makeUnsafe(nowMinute));
  const nameOf = (id: EnvironmentId) =>
    names.get(id) ?? candidates.find((entry) => entry.environmentId === id)?.label ?? id;
  const confirmingName = confirming === null ? "" : nameOf(confirming);

  const save = async (standbyEnvironmentId: EnvironmentId | null) => {
    setBusy(true);
    const result = await setStandby({
      environmentId,
      input: standbySetInput({
        botThreadId: threadId,
        standbyEnvironmentId,
        serviceInstalled: standbyEnvironmentId !== null,
      }),
    });
    setBusy(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: gt`Failed to update standby`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    });
  };

  const approve = async () => {
    if (standbyId === null || request === undefined) return;
    setApproving(true);
    const result = await decide({
      environmentId: standbyId,
      input: enrollmentDecision(request, "approve"),
    });
    setApproving(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: gt`Failed to update standby request`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    });
  };

  const current = standbyId ?? NONE;
  const statusKind = status.data?.status ?? "none";
  const reason = status.data?.reason ?? null;
  const lastCopiedAt = status.data?.lastCopiedAt ?? null;
  const line =
    status.data === null || standbyId === null
      ? null
      : standbyStatusLine(
          {
            status: status.data,
            standbyName: nameOf(standbyId),
            own: standbyConnected
              ? {
                  request,
                  linksEnabled: offersLinkedEnvironments(standbyMachine?.serverConfig),
                  canDecide: canApprove,
                }
              : undefined,
            now: DateTime.makeUnsafe(nowMinute).epochMilliseconds,
          },
          messages,
        );

  const needsAttention = line !== null && !line.ready;
  const standbySummary =
    standbyId === null
      ? gt({ context: "no standby chosen" })`None`
      : line !== null
        ? line.label
        : nameOf(standbyId);

  return (
    <div className="px-0.5">
      <Popover open={detailOpen} onOpenChange={setDetailOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl border border-border/45 bg-foreground/[0.025] px-2.5 py-2 text-left outline-none transition-colors hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.045] dark:bg-white/[0.03] dark:hover:bg-white/[0.055] dark:data-popup-open:bg-white/[0.07]"
            />
          }
        >
          <span className="relative flex size-5 shrink-0 items-center justify-center text-muted-foreground/80">
            <MonitorIcon className="size-4" />
            {needsAttention ? (
              <span
                aria-hidden
                className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-warning ring-2 ring-popover"
              />
            ) : null}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-xs leading-snug font-medium text-foreground/90">
              {homeLabel}
            </span>
            <span
              className={cn(
                "truncate text-2xs leading-tight",
                needsAttention ? "text-warning" : "text-muted-foreground",
              )}
            >
              {standbyId === null ? (
                <>
                  <T>Standby</T> · {standbySummary}
                </>
              ) : (
                standbySummary
              )}
            </span>
          </span>
          <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground/60" />
        </PopoverTrigger>
        <PopoverPopup side="left" align="start" sideOffset={20} width="md" padding="none">
          <div className="flex flex-col">
            <div className="flex items-start justify-between gap-2 px-4 pt-3.5 pb-2.5">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <PopoverTitle>
                  <T>Computer</T>
                </PopoverTitle>
                <p className="truncate text-2xs text-muted-foreground">{homeLabel}</p>
              </div>
              <PopoverClose
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Close`}
                    className="-mt-1 -mr-1.5 shrink-0"
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                }
              />
            </div>
            <div className="flex flex-col gap-2.5 px-4 pb-3.5">
              <div className="flex items-center justify-between gap-3">
                <Label render={<span />}>
                  <T>Home</T>
                </Label>
                <span className="min-w-0 truncate text-xs font-medium text-foreground/85">
                  {homeLabel}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <Label render={<span />}>
                  <T>Standby</T>
                </Label>
                <Select
                  value={current}
                  disabled={!canOperate || busy}
                  onValueChange={(value) => {
                    if (value === null || value === current) return;
                    if (value === NONE) void save(null);
                    else {
                      setDetailOpen(false);
                      setConfirming(EnvironmentId.make(value));
                    }
                  }}
                >
                  <SelectTrigger
                    aria-label={gt`Standby`}
                    size="compact"
                    variant="ghost"
                    className="w-auto max-w-44 min-w-0"
                  >
                    <SelectValue>
                      {standbyId === null
                        ? gt({ context: "no standby chosen" })`None`
                        : nameOf(standbyId)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem value={NONE}>
                      {gt({ context: "no standby chosen" })`None`}
                    </SelectItem>
                    {standbyId !== null &&
                    !candidates.some((entry) => entry.environmentId === standbyId) ? (
                      <SelectItem value={standbyId}>{nameOf(standbyId)}</SelectItem>
                    ) : null}
                    {candidates.map((entry) => (
                      <SelectItem key={entry.environmentId} value={entry.environmentId}>
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              {statusKind === "none" || line === null ? (
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  {status.error ?? <T>Home keeps answering with or without a standby.</T>}
                </p>
              ) : (
                <NukoStandbyStatus
                  line={line}
                  lastCopiedAt={lastCopiedAt}
                  reason={reason}
                  approveLabel={
                    line.prompt === "approve" && standbyId !== null
                      ? gt`Approve on ${{ name: nameOf(standbyId) }}`
                      : null
                  }
                  approving={approving}
                  onApprove={() => void approve()}
                />
              )}
            </div>
          </div>
        </PopoverPopup>
      </Popover>
      <AlertDialog
        open={confirming !== null}
        onOpenChange={(open) => (open ? null : setConfirming(null))}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Use <Var>{confirmingName}</Var> as standby?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Nuko on <Var>{confirmingName}</Var> must be installed as a service, so it comes back
                after a restart. It receives a copy of this Bot's name, notes and routine
                definitions. It does not run any of it, and home keeps answering.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              disabled={busy}
              onClick={() => {
                const target = confirming;
                setConfirming(null);
                if (target !== null) void save(target);
              }}
            >
              <T>Nuko is installed as a service there</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

/**
 * The line under Standby: its state, then any copy failure, then what to do about approval. With
 * `approveLabel` the client can approve the Bot on the standby itself.
 */
export function NukoStandbyStatus(props: {
  readonly line: StandbyStatusLine;
  readonly lastCopiedAt: StandbyStatus["lastCopiedAt"];
  readonly reason: string | null;
  readonly approveLabel: string | null;
  readonly approving: boolean;
  readonly onApprove: () => void;
}) {
  const { line, lastCopiedAt, reason, approveLabel } = props;
  return (
    <>
      <p
        className={cn("text-xs", line.ready ? "text-muted-foreground" : "text-warning-foreground")}
        role="status"
      >
        {line.label}
        {lastCopiedAt === null ? null : (
          <>
            {" · "}
            <T>
              Last copy <RelativeTime timestamp={lastCopiedAt} />
            </T>
          </>
        )}
        {line.checkedAt === null ? null : (
          <>
            {" · "}
            <T>
              Approval checked <RelativeTime timestamp={line.checkedAt} />
            </T>
          </>
        )}
        {reason === null ? null : (
          <>
            {" · "}
            <Var>{reason}</Var>
          </>
        )}
        {line.promptText === null ? null : (
          <>
            {" · "}
            <Var>{line.promptText}</Var>
          </>
        )}
      </p>
      {approveLabel === null ? null : (
        <div className="flex justify-end">
          <Button size="xs" disabled={props.approving} onClick={props.onApprove}>
            {approveLabel}
          </Button>
        </div>
      )}
    </>
  );
}
