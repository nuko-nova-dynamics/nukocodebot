import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RoutinePendingChange } from "@t3tools/contracts/nuko/routines";
import { T, useGT, useMessages } from "gt-react";

import { Button } from "~/components/ui/button";
import { useClientSettings } from "~/hooks/useSettings";
import { useProjects } from "~/state/entities";
import { pendingTriggerLabel } from "./routineTrigger.logic";

/** A Bot's change that runs faster than hourly, with what it will run and Approve / Decline. */
export function RoutinePendingChangeBlock(props: {
  environmentId: EnvironmentId;
  change: RoutinePendingChange;
  timeZone: string | undefined;
  disabled: boolean;
  onDecide: (approve: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const projects = useProjects();
  const { change } = props;
  const project =
    change.projectId === null
      ? null
      : projects.find(
          (candidate) =>
            candidate.environmentId === props.environmentId && candidate.id === change.projectId,
        );
  const trigger = pendingTriggerLabel(
    change.schedule,
    timestampFormat,
    props.timeZone,
    m,
    change.webhookEveryMs,
  );
  return (
    <div
      role="group"
      aria-label={gt`Change to ${{ title: change.title }} waiting for your OK`}
      className="flex min-w-0 flex-col gap-1 rounded-lg border border-warning/32 bg-warning-surface px-2.5 py-2 text-xs"
    >
      <p className="text-2xs font-medium text-warning-foreground">
        <T>Waiting for your OK: the Bot wants this to run more often than hourly.</T>
      </p>
      <p className="truncate font-medium text-foreground/90">{change.title}</p>
      <p className="truncate text-foreground/90">
        <span className="font-semibold text-warning-foreground">{trigger}</span>
        {" · "}
        {project === null ? <T>No project</T> : (project?.title ?? change.projectId)}
      </p>
      <p className="line-clamp-2 whitespace-pre-line text-muted-foreground">{change.prompt}</p>
      <p className="text-2xs text-muted-foreground">
        <T>Until you decide, it keeps its current settings, or stays off if it is new.</T>
      </p>
      <div
        className="mt-0.5 flex items-center gap-1.5"
        data-nuko-request={change.requestId ?? change.requestedAt}
      >
        <Button
          size="xs"
          disabled={props.disabled}
          aria-label={gt`Approve the change to ${{ title: change.title }}`}
          onClick={() => props.onDecide(true)}
        >
          <T>Approve</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={props.disabled}
          aria-label={gt`Decline the change to ${{ title: change.title }}`}
          onClick={() => props.onDecide(false)}
        >
          <T context="verb, refuse a routine change">Decline</T>
        </Button>
      </div>
    </div>
  );
}
