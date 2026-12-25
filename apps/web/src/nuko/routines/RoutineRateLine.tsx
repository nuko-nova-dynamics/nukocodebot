import { routineRunsFast } from "@t3tools/client-runtime/nuko/routines";
import { ROUTINE_UNAPPROVED_MIN_INTERVAL_MS, type Routine } from "@t3tools/contracts/nuko/routines";
import { T, useMessages } from "gt-react";

import { webhookRateLabel } from "./routineTrigger.logic";

function ApprovedBy(props: { by: string }) {
  switch (props.by) {
    case "message":
      return <T>You allowed it in a message to the Bot.</T>;
    case "card":
      return <T>You allowed it in the Bot's chat.</T>;
    default:
      return <T>You allowed it on this page.</T>;
  }
}

/** How often a webhook routine may start, and who let a routine run faster than hourly. */
export function RoutineRateLine(props: { routine: Routine; className?: string }) {
  const m = useMessages();
  const { routine } = props;
  // Servers before start limits sent only whether the user allowed more than hourly.
  const everyMs =
    routine.webhookEveryMs !== undefined
      ? routine.webhookEveryMs
      : routine.fastApproved
        ? null
        : ROUTINE_UNAPPROVED_MIN_INTERVAL_MS;
  const rate =
    routine.task.schedule.type === "webhook" && everyMs !== null
      ? webhookRateLabel(everyMs, m)
      : null;
  const approval = routineRunsFast(routine) ? (routine.approval ?? null) : null;
  if (rate === null && approval === null) return null;
  return (
    <p className={props.className ?? "text-2xs text-muted-foreground"}>
      {rate === null ? null : `${rate}.`}
      {rate !== null && approval !== null ? " " : null}
      {approval === null ? null : <ApprovedBy by={approval.by} />}
    </p>
  );
}
