import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../lib/cn";
import { useQuietThreadShell } from "../../../state/entities";
import { useSelectWorkspaceDetail } from "../../layout/workspace/useSelectWorkspaceDetail";
import { describeTrigger } from "./routineTrigger";
import { routineEnvironment } from "./routinesState";

/** Ids of the tasks on this environment that are Bots' routines. */
export function useRoutineTaskIds(environmentId: EnvironmentId): ReadonlySet<string> {
  const ids = useAtomValue(routineEnvironment.live({ environmentId, input: {} }), (result) =>
    (AsyncResult.getOrElse(result, () => null)?.routines ?? [])
      .map((routine) => routine.task.id)
      .join("\n"),
  );
  return new Set(ids === "" ? [] : ids.split("\n"));
}

/**
 * Bots' routines in the scheduled task list, read-only and pointing at their Bot, where a
 * routine is changed. The upstream list leaves them out.
 */
export function RoutineTaskRows(props: {
  readonly environmentId: EnvironmentId;
  readonly tasks: ReadonlyArray<ScheduledTask> | undefined;
  /** The project filter the list applies; null shows every project. */
  readonly projectIds: ReadonlyArray<string> | null;
}) {
  const routineIds = useRoutineTaskIds(props.environmentId);
  const routines = (props.tasks ?? []).filter(
    (task) =>
      routineIds.has(task.id) &&
      (props.projectIds === null || props.projectIds.includes(task.projectId)),
  );
  return routines.map((task) => (
    <RoutineTaskRow key={task.id} environmentId={props.environmentId} task={task} />
  ));
}

function RoutineTaskRow(props: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { environmentId, task } = props;
  const live = routineEnvironment.live({ environmentId, input: {} });
  const botThreadId = useAtomValue(
    live,
    (result) =>
      AsyncResult.getOrElse(result, () => null)?.routines.find((entry) => entry.task.id === task.id)
        ?.botThreadId ?? null,
  );
  const timeZone = useAtomValue(
    live,
    (result) => AsyncResult.getOrElse(result, () => null)?.timeZone,
  );
  const bot = useQuietThreadShell(
    botThreadId === null ? null : { environmentId, threadId: botThreadId },
  );
  const selectDetail = useSelectWorkspaceDetail();
  if (botThreadId === null) return null;

  const trigger = describeTrigger(
    task.schedule,
    { timeZone, nextRunAt: task.nextRunAt, locale },
    m,
  );
  const botName = bot?.title ?? gt`its Bot`;
  return (
    <View className={cn("gap-1 px-4 py-3", "border-t border-border-subtle")}>
      <Text textRole="body" className="text-foreground" numberOfLines={1}>
        {task.title}
      </Text>
      <Text className="text-sm text-foreground-muted" numberOfLines={2}>
        {task.enabled ? trigger : gt`${{ trigger }} · Paused`}
      </Text>
      <Text className="text-sm text-foreground-muted">
        <T>
          This is a routine of <Var>{botName}</Var>. Change it on the Bot&apos;s page.
        </T>
      </Text>
      <View className="flex-row">
        <Button
          size="compact"
          tone="text"
          label={gt`Open ${{ name: botName }}`}
          onPress={() =>
            selectDetail({
              name: "Thread",
              params: { environmentId: String(environmentId), threadId: String(botThreadId) },
            })
          }
        />
      </View>
    </View>
  );
}
