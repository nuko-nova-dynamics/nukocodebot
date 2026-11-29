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
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { standbyEnrollmentEnvironment } from "./enrollmentsState";

/**
 * The Bots whose home chose this machine as its standby. Nothing shows until a home has asked, and
 * a session that cannot change settings never lists them.
 */
export function NukoStandbyEnrollments(props: {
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
    <SettingsSection title={environmentLabel === null ? title : `${title} · ${environmentLabel}`}>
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
