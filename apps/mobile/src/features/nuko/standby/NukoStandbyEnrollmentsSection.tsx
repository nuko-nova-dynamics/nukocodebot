import { useAtomValue } from "@effect/atom-react";
import {
  type EnrollmentAction,
  enrollmentActionLabel,
  enrollmentActions,
  enrollmentDecision,
  enrollmentStatusLabel,
  sortEnrollments,
} from "@t3tools/client-runtime/nuko/standby-enrollments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { StandbyEnrollment } from "@t3tools/contracts/nuko/standbyChat";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListSection } from "../../../components/ui/ListSection";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { standbyEnrollmentEnvironment } from "./enrollmentsState";
import { AnswerGuard } from "../AnswerGuard";
import { alertNukoBotFailure } from "../botFailure";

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
    alertNukoBotFailure({
      title: gt`Failed to update standby request`,
      environmentId: environmentId,
      result,
    });
    return result;
  };

  return (
    <ListSection title={gt`Bots using this machine as standby`}>
      {entries.map((enrollment) => (
        <View key={enrollment.enrollmentId}>
          <View className="gap-0.5 px-4 pt-3 pb-1">
            <Text textRole="body" className="text-foreground">
              {enrollment.name}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`Home: ${{ home: enrollment.homeLabel }} · ${{ status: enrollmentStatusLabel(enrollment.status, messages) }}`}
            </Text>
          </View>
          <AnswerGuard request={`${enrollment.enrollmentId}:${enrollment.status}`}>
            {(guard) => (
              <View className={cn(guard.dimmed)}>
                {enrollmentActions(enrollment.status).map((action) => (
                  <ListActionRow
                    key={action}
                    accessibilityHint={guard.hint}
                    label={enrollmentActionLabel(action, messages)}
                    tone={action === "approve" ? "default" : "danger"}
                    disabled={busyId !== null}
                    loading={busyId === enrollment.enrollmentId}
                    onPress={() => guard.press(() => answer(enrollment, action))}
                  />
                ))}
              </View>
            )}
          </AnswerGuard>
        </View>
      ))}
    </ListSection>
  );
}
