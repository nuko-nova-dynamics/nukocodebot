import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { Link } from "@tanstack/react-router";
import { T, useLocale, useMessages, Var } from "gt-react";
import type { ReactNode } from "react";

import { scheduleLabel } from "~/components/settings/scheduledTasksSettings.logic";
import { SettingsRow } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { useClientSettings } from "~/hooks/useSettings";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { buildThreadRouteParams } from "~/threadRoutes";
import { routineEnvironment } from "./state";

/**
 * A routine's task in Settings: read-only, with a link to its Bot's page, which owns it. Null for
 * any other task, which keeps upstream's row.
 */
export function useRoutineTaskSettingsRow(input: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly timeZone: string | undefined;
}): ReactNode {
  const m = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { environmentId, task } = input;
  const routines = useEnvironmentQuery(routineEnvironment.live({ environmentId, input: {} }), m);
  const routine = routines.data?.routines.find((candidate) => candidate.task.id === task.id);
  const botRef = routine === undefined ? null : scopeThreadRef(environmentId, routine.botThreadId);
  const botName = useQuietThreadShell(botRef)?.title.trim();
  if (botRef === null) return null;
  return (
    <SettingsRow
      title={task.title}
      description={<span className="line-clamp-2">{task.prompt}</span>}
      status={
        <div className="flex flex-wrap items-center gap-2">
          <span>
            {scheduleLabel(
              task.schedule,
              timestampFormat,
              input.timeZone,
              task.nextRunAt,
              m,
              locale,
            )}
          </span>
          <span>
            {botName ? (
              <T>
                This is a routine of <Var>{botName}</Var>. Change it on the Bot's page.
              </T>
            ) : (
              <T>This is a routine of a Bot. Change it on the Bot's page.</T>
            )}
          </span>
        </div>
      }
      control={
        <Button
          size="xs"
          variant="outline"
          render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(botRef)} />}
        >
          <T>Open Bot</T>
        </Button>
      }
    />
  );
}

/** Whether a task a Settings link names is a routine, so the link opens no editor for it. */
export function useIsRoutineTask(
  environmentId: EnvironmentId | undefined,
  taskId: string | undefined,
): boolean {
  const m = useMessages();
  const routines = useEnvironmentQuery(
    environmentId === undefined || taskId === undefined
      ? null
      : routineEnvironment.live({ environmentId, input: {} }),
    m,
  );
  return routines.data?.routines.some((routine) => routine.task.id === taskId) ?? false;
}
