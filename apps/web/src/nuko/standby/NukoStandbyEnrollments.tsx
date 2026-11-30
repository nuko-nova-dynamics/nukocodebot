import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type EnrollmentAction,
  enrollmentActionLabel,
  enrollmentActions,
  enrollmentDecision,
  enrollmentStatusLabel,
  sortEnrollments,
} from "@t3tools/client-runtime/nuko/standby-enrollments";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, StandbyEnrollment } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { usePeerLinkHosts } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { standbyEnrollmentEnvironment } from "./enrollmentsState";

const sectionId = (environmentId: EnvironmentId) => `nuko-standby-requests-${environmentId}`;

/** Each connected machine's standby requests, under Environments in the map and in the list. */
export function NukoStandbyRequests(props: {
  readonly hosts: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>;
}) {
  return props.hosts.map((environment) => (
    <NukoStandbyEnrollments
      key={environment.environmentId}
      environmentId={environment.environmentId}
      environmentLabel={props.hosts.length > 1 ? environment.label : null}
    />
  ));
}

/** Beside the map's count of links that need attention: requests waiting here, and a way to them. */
export function NukoStandbyRequestsNotice() {
  return usePeerLinkHosts().map((environment) => (
    <PendingRequestsLink
      key={environment.environmentId}
      environmentId={environment.environmentId}
    />
  ));
}

function PendingRequestsLink(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const gt = useGT();
  const messages = useMessages();
  const canDecide = useAtomValue(standbyEnrollmentEnvironment.decide.permissionAtom(environmentId));
  const enrollments = useEnvironmentQuery(
    canDecide ? standbyEnrollmentEnvironment.list({ environmentId, input: {} }) : null,
    messages,
  );
  const pending = (enrollments.data?.enrollments ?? []).filter(
    (enrollment) => enrollment.status === "pending",
  ).length;
  if (!canDecide || pending === 0) return null;
  return (
    <Button
      size="xs"
      variant="warning-outline"
      onClick={() => {
        const section = document.getElementById(sectionId(environmentId));
        section?.scrollIntoView({ block: "start", behavior: "smooth" });
        section?.focus({ preventScroll: true });
      }}
    >
      {gt(
        "{count, plural, one {{count} standby request needs approval} other {{count} standby requests need approval}}",
        { count: pending },
      )}
    </Button>
  );
}

/**
 * The Bots whose home chose this machine as its standby. Nothing shows until a home has asked, and
 * a session that cannot change settings never lists them.
 */
function NukoStandbyEnrollments(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
}) {
  const { environmentId, environmentLabel } = props;
  const gt = useGT();
  const messages = useMessages();
  const canDecide = useAtomValue(standbyEnrollmentEnvironment.decide.permissionAtom(environmentId));
  const enrollments = useEnvironmentQuery(
    canDecide ? standbyEnrollmentEnvironment.list({ environmentId, input: {} }) : null,
    messages,
  );
  const decide = useAtomCommand(standbyEnrollmentEnvironment.decide, { reportFailure: false });
  const [busyId, setBusyId] = useState<string | null>(null);

  const entries = sortEnrollments(enrollments.data?.enrollments ?? []);
  if (!canDecide || entries.length === 0) return null;

  const answer = async (enrollment: StandbyEnrollment, action: EnrollmentAction) => {
    setBusyId(enrollment.enrollmentId);
    const result = await decide({
      environmentId,
      input: enrollmentDecision(enrollment, action),
    });
    setBusyId(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: gt("Failed to update standby request"),
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
    });
  };

  const title = gt("Bots using this machine as standby");
  return (
    <SettingsSection
      id={sectionId(environmentId)}
      title={environmentLabel === null ? title : `${title} · ${environmentLabel}`}
    >
      {entries.map((enrollment) => (
        <SettingsRow
          key={enrollment.enrollmentId}
          title={enrollment.name}
          description={gt("Home: {home} · {status}", {
            home: enrollment.homeLabel,
            status: enrollmentStatusLabel(enrollment.status, messages),
          })}
          control={
            <div className="flex items-center gap-2">
              {enrollmentActions(enrollment.status).map((action) => (
                <Button
                  key={action}
                  size="xs"
                  variant={action === "approve" ? "default" : "outline"}
                  disabled={busyId === enrollment.enrollmentId}
                  onClick={() => void answer(enrollment, action)}
                >
                  {enrollmentActionLabel(action, messages)}
                </Button>
              ))}
            </div>
          }
        />
      ))}
    </SettingsSection>
  );
}
