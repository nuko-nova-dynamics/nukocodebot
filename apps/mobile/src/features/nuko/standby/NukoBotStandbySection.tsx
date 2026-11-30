import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  homeName,
  standbyCandidates,
  standbyOwnRequest,
  standbySetInput,
  standbyStatusLine,
} from "@t3tools/client-runtime/nuko/standby";
import { enrollmentDecision } from "@t3tools/client-runtime/nuko/standby-enrollments";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";

import { RelativeTime } from "../../../components/RelativeTime";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListSection } from "../../../components/ui/ListSection";
import { m } from "../../../i18n/messages";
import { useNowMinuteMs } from "../../../lib/clock";
import { useEnvironments } from "../../../state/environments";
import { peerLinkEnvironment, useLinkedEnvironments } from "../../../state/peerLinks";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { standbyEnrollmentEnvironment } from "./enrollmentsState";
import { standbyEnvironment } from "./standbyState";

/**
 * A Bot's home and standby on its page. Home always answers on its own; the standby holds a copy
 * the Bot can be read from, and the server says why it is not ready. The standby answers only once
 * its owner approves the Bot there; a phone signed in to the standby can approve it from here.
 */
export function NukoBotStandbySection(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, threadId } = props.threadRef;
  const { environments } = useEnvironments();
  const canOperate = useAtomValue(standbyEnvironment.set.permissionAtom(environmentId));
  const status = useEnvironmentQuery(
    standbyEnvironment.status({ environmentId, input: { botThreadId: threadId } }),
  );
  // Listing the links asks every linked machine whether it answers, so only a user who can change
  // the standby pays for it.
  const links = useEnvironmentQuery(
    canOperate ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  const names = useLinkedEnvironments(environmentId);
  const setStandby = useAtomCommand(standbyEnvironment.set, { reportFailure: false });
  const nowMs = useNowMinuteMs();
  const [busy, setBusy] = useState(false);

  const standbyId = status.data?.standbyEnvironmentId ?? null;
  // The approval is the standby's own decision; only a session there that may change its settings
  // reads the request or answers it, with the call its Settings use.
  const canApprove = useAtomValue(standbyEnrollmentEnvironment.decide.permissionAtom(standbyId));
  const requests = useEnvironmentQuery(
    canApprove && standbyId !== null
      ? standbyEnrollmentEnvironment.list({ environmentId: standbyId, input: {} })
      : null,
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
  const candidates = standbyCandidates(links.data?.links ?? [], DateTime.makeUnsafe(nowMs));
  const nameOf = (id: EnvironmentId) =>
    names.get(id) ?? candidates.find((entry) => entry.environmentId === id)?.label ?? id;
  const options = [
    ...candidates,
    ...(standbyId !== null && !candidates.some((entry) => entry.environmentId === standbyId)
      ? [{ environmentId: standbyId, label: nameOf(standbyId) }]
      : []),
  ];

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
    Dialog.alert(
      gt("Failed to update standby"),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
    );
  };
  const choose = (target: { readonly environmentId: EnvironmentId; readonly label: string }) =>
    Dialog.confirm({
      title: gt("Use {name} as standby?", { name: target.label }),
      message: gt(
        "Nuko on {name} must be installed as a service, so it comes back after a restart. It receives a copy of this Bot's name, notes and routine definitions. It does not run any of it, and home keeps answering.",
        { name: target.label },
      ),
      confirmText: gt("Nuko is installed as a service there"),
      onConfirm: () => void save(target.environmentId),
    });

  const approve = async () => {
    if (standbyId === null || request === undefined) return;
    setApproving(true);
    const result = await decide({
      environmentId: standbyId,
      input: enrollmentDecision(request, "approve"),
    });
    setApproving(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt("Failed to update standby request"),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
    );
  };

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
            now: nowMs,
          },
          messages,
        );

  return (
    <ListSection title={gt("Standby")}>
      <Text textRole="footnote" className="px-4 py-2 text-foreground-muted">
        <T>
          Home: <Var>{homeLabel}</Var>
        </T>
      </Text>
      <ListChoiceRow
        label={gt("None", { $context: "no standby chosen" })}
        selected={standbyId === null}
        separated
        disabled={!canOperate || busy}
        onPress={() => {
          if (standbyId !== null) void save(null);
        }}
      />
      {options.map((option) => (
        <ListChoiceRow
          key={option.environmentId}
          label={option.label}
          separated
          selected={standbyId === option.environmentId}
          disabled={!canOperate || busy}
          onPress={() => {
            if (standbyId !== option.environmentId) choose(option);
          }}
        />
      ))}
      <Text textRole="footnote" className="px-4 py-2 text-foreground-muted">
        {statusKind === "none" || line === null ? (
          (status.error ?? <T>Home keeps answering with or without a standby.</T>)
        ) : (
          <>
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
          </>
        )}
      </Text>
      {line?.prompt === "approve" && standbyId !== null ? (
        <ListActionRow
          label={gt("Approve on {name}", { name: nameOf(standbyId) })}
          disabled={approving}
          loading={approving}
          onPress={() => void approve()}
        />
      ) : null}
    </ListSection>
  );
}
