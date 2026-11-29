import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListSection } from "../../../components/ui/ListSection";
import { m } from "../../../i18n/messages";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { standbyEnrollmentEnvironment } from "./enrollmentsState";

/**
 * The Bots whose home chose this machine as its standby. Nothing shows until a home has asked, and
 * a session that cannot change settings never lists them.
 */
export function NukoStandbyEnrollmentsSection(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const gt = useGT();
  const messages = useMessages();
  const canDecide = useAtomValue(standbyEnrollmentEnvironment.decide.permissionAtom(environmentId));
  const enrollments = useEnvironmentQuery(
    canDecide ? standbyEnrollmentEnvironment.list({ environmentId, input: {} }) : null,
  );
  const decide = useAtomCommand(standbyEnrollmentEnvironment.decide, { reportFailure: false });
  const [busyId, setBusyId] = useState<string | null>(null);

  const entries = sortEnrollments(enrollments.data?.enrollments ?? []);
  if (!canDecide || entries.length === 0) return null;

  const answer = async (enrollment: StandbyEnrollment, action: EnrollmentAction) => {
    setBusyId(enrollment.enrollmentId);
    const result = await decide({ environmentId, input: enrollmentDecision(enrollment, action) });
    setBusyId(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt("Failed to update standby request"),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
    );
  };

  return (
    <ListSection title={gt("Bots using this machine as standby")}>
      {entries.map((enrollment) => (
        <View key={enrollment.enrollmentId}>
          <View className="gap-0.5 px-4 pt-3 pb-1">
            <Text textRole="body" className="text-foreground">
              {enrollment.name}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {gt("Home: {home} · {status}", {
                home: enrollment.homeLabel,
                status: enrollmentStatusLabel(enrollment.status, messages),
              })}
            </Text>
          </View>
          {enrollmentActions(enrollment.status).map((action) => (
            <ListActionRow
              key={action}
              label={enrollmentActionLabel(action, messages)}
              tone={action === "approve" ? "default" : "danger"}
              disabled={busyId !== null}
              loading={busyId === enrollment.enrollmentId}
              onPress={() => void answer(enrollment, action)}
            />
          ))}
        </View>
      ))}
    </ListSection>
  );
}
