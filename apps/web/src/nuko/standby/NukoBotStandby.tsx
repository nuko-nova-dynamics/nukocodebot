import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  homeName,
  standbyCandidates,
  standbySetInput,
  standbyStatusLabel,
} from "@t3tools/client-runtime/nuko/standby";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages, Var } from "gt-react";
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
import { standbyEnvironment } from "./state";

const NONE = "";

/**
 * A Bot's home and standby on its page. Home always answers on its own; the standby holds a copy
 * the Bot can be read from, and the server says why it is not ready.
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
  const [busy, setBusy] = useState(false);

  const standbyId = status.data?.standbyEnvironmentId ?? null;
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
      title: gt("Failed to update standby"),
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
    });
  };

  const current = standbyId ?? NONE;
  const statusKind = status.data?.status ?? "none";
  const reason = status.data?.reason ?? null;
  const lastCopiedAt = status.data?.lastCopiedAt ?? null;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-3">
        <Label render={<span />}>
          <T>Home</T>
        </Label>
        <span className="min-w-0 truncate text-sm text-muted-foreground">{homeLabel}</span>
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
            else setConfirming(EnvironmentId.make(value));
          }}
        >
          <SelectTrigger
            aria-label={gt("Standby")}
            size="compact"
            variant="ghost"
            className="w-auto max-w-40 min-w-0"
          >
            <SelectValue>
              {standbyId === null
                ? gt("None", { $context: "no standby chosen" })
                : nameOf(standbyId)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={NONE}>{gt("None", { $context: "no standby chosen" })}</SelectItem>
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
      {statusKind === "none" ? (
        <p className="text-xs text-muted-foreground">
          {status.error ?? <T>Home keeps answering with or without a standby.</T>}
        </p>
      ) : (
        <p
          className={cn(
            "text-xs",
            statusKind === "ready" ? "text-muted-foreground" : "text-warning-foreground",
          )}
          role="status"
        >
          {standbyStatusLabel(statusKind, messages)}
          {lastCopiedAt === null ? null : (
            <>
              {" · "}
              <T>
                Last copy <RelativeTime timestamp={lastCopiedAt} />
              </T>
            </>
          )}
          {reason === null ? null : (
            <>
              {" · "}
              <Var>{reason}</Var>
            </>
          )}
        </p>
      )}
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
