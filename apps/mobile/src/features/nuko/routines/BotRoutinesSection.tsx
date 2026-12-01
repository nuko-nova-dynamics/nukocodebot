import { useAtomValue } from "@effect/atom-react";
import {
  heartbeatSaveInput,
  routineLastSkip,
  routineRunStatus,
  routinesForBot,
} from "@t3tools/client-runtime/nuko/routines";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type Routine,
  type RoutinePendingChange,
  type RoutineRun,
  type ScheduledTaskId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, type ViewInstance, View } from "react-native";

import { RelativeTime } from "../../../components/RelativeTime";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { ListSection } from "../../../components/ui/ListSection";
import { Menu } from "../../../components/ui/Menu";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { cn } from "../../../lib/cn";
import { useProjects } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { alertOnFailure } from "./routineFailure";
import { RoutineEditor } from "./RoutineEditor";
import { describeTrigger, resultLabel, runStatusLabel } from "./routineTrigger";
import {
  nukoBotPageScrollView,
  nukoClearRoutineFocus,
  nukoRoutineScrolled,
  nukoRoutineScrollPending,
  useNukoRoutineFocus,
} from "./routineFocus";
import { routineEnvironment } from "./routinesState";

type Editing = { readonly kind: "new" } | { readonly kind: "edit"; readonly id: ScheduledTaskId };

/** The Bot's routines on its page. Editing one replaces this section's rows with the editor. */
export function BotRoutinesSection(props: {
  readonly botRef: ScopedThreadRef;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const environmentId = props.botRef.environmentId;
  const [editing, setEditing] = useState<Editing | null>(null);
  const live = useEnvironmentQuery(routineEnvironment.live({ environmentId, input: {} }));
  const canSave = useAtomValue(routineEnvironment.save.permissionAtom(environmentId));
  const canDecide = useAtomValue(routineEnvironment.decide.permissionAtom(environmentId));
  const canOperate = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(environmentId),
  );
  const routines = routinesForBot(live.data, props.botRef.threadId);
  const heartbeat = live.data === null ? null : heartbeatSaveInput(props.botRef.threadId, routines);
  const save = useAtomCommand(routineEnvironment.save, {
    label: "routine save",
    reportFailure: false,
  });
  const [turningOn, setTurningOn] = useState(false);
  const turnOnHeartbeat = async () => {
    if (heartbeat === null || turningOn) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setTurningOn(true);
    const result = await save({ environmentId, input: heartbeat });
    setTurningOn(false);
    alertOnFailure(gt("Could not turn on the heartbeat"), result);
  };
  const focus = useNukoRoutineFocus(props.botRef);
  const focusedId = focus?.routineId ?? null;
  const focusAt = focus?.at ?? null;
  const loaded = live.data !== null;
  // The chat row named a routine that has since been deleted.
  const missing = focusedId !== null && loaded && !routines.some((r) => r.task.id === focusedId);
  const sectionRef = useRef<ViewInstance>(null);
  const focusedRowRef = useRef<ViewInstance>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the Bot page's native scroll view to the routine a chat row opened
  useEffect(() => {
    if (focusAt === null || !loaded || editing !== null) return;
    if (!nukoRoutineScrollPending(focusAt)) return;
    // A sheet presenting itself resets its scroll view, so this waits for it to settle.
    const timer = setTimeout(() => {
      const scrollView = nukoBotPageScrollView(props.botRef);
      const content = scrollView?.getInnerViewRef();
      const target = focusedRowRef.current ?? sectionRef.current;
      if (scrollView == null || content == null || target === null) return;
      nukoRoutineScrolled(focusAt);
      target.measureLayout(content, (_x, y) =>
        scrollView.scrollTo({ y: Math.max(0, y - SCROLL_MARGIN), animated: true }),
      );
    }, 450);
    return () => clearTimeout(timer);
  }, [focusAt, loaded, editing, props.botRef]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the chat row's request when the Bot page closes
  useEffect(() => () => (focusAt === null ? undefined : nukoClearRoutineFocus(focusAt)), [focusAt]);

  if (editing !== null) {
    const routine =
      editing.kind === "edit"
        ? (routines.find((entry) => entry.task.id === editing.id) ?? null)
        : null;
    return (
      <RoutineEditor
        botRef={props.botRef}
        routine={routine}
        missing={editing.kind === "edit" && routine === null}
        timeZone={live.data?.timeZone}
        canSave={canSave}
        onClose={() => setEditing(null)}
      />
    );
  }

  return (
    <View ref={sectionRef}>
      <ListSection
        title={gt("Routines")}
        trailing={
          canSave ? (
            <Button
              size="compact"
              tone="text"
              icon="plus"
              label={gt("New routine")}
              onPress={() => setEditing({ kind: "new" })}
            />
          ) : undefined
        }
      >
        {live.data === null ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            {live.error ?? <T>Loading…</T>}
          </Text>
        ) : routines.length === 0 ? (
          <Text textRole="footnote" className="p-4 text-foreground-muted">
            <T>
              No routines yet. A routine runs a check for this Bot on a timer or a webhook, and
              tells the Bot only when something needs it.
            </T>
          </Text>
        ) : (
          routines.map((routine, index) => (
            <View
              key={routine.task.id}
              ref={routine.task.id === focusedId ? focusedRowRef : undefined}
            >
              <RoutineRow
                routine={routine}
                environmentId={environmentId}
                first={index === 0}
                focused={routine.task.id === focusedId}
                timeZone={live.data?.timeZone}
                canOperate={canOperate}
                canDecide={canDecide}
                onEdit={() => setEditing({ kind: "edit", id: routine.task.id })}
                onOpenThread={props.onOpenThread}
              />
            </View>
          ))
        )}
        {missing ? (
          <Text textRole="footnote" className="border-t border-separator p-4 text-foreground-muted">
            <T>The routine that line opened no longer exists.</T>
          </Text>
        ) : null}
        {canSave && heartbeat !== null ? (
          <View className="gap-2 border-t border-separator p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              <T>
                An hourly look around this Bot's area that only speaks up when something changed.
              </T>
            </Text>
            <Button
              size="compact"
              tone="secondary"
              label={gt("Turn on heartbeat")}
              disabled={turningOn}
              onPress={() => void turnOnHeartbeat()}
            />
          </View>
        ) : null}
      </ListSection>
    </View>
  );
}

// Room above the routine for the sheet's header.
const SCROLL_MARGIN = 96;

const RESULT_DOT_CLASS: Record<string, string> = {
  nothing: "bg-foreground-tertiary",
  attention: "bg-warning",
  failed: "bg-danger",
  running: "bg-primary",
  skipped: "bg-foreground-tertiary",
  abandoned: "bg-danger",
};

/**
 * The routine's earlier runs, below the latest one the row already shows: when each ran, what it
 * came to, and why one failed, was skipped or did not finish. A run with a thread opens it.
 */
function EarlierRuns(props: {
  readonly title: string;
  readonly runs: ReadonlyArray<RoutineRun>;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  if (props.runs.length === 0) return null;
  return (
    <View
      className="gap-1"
      accessibilityLabel={gt("Earlier runs of {title}", { title: props.title })}
    >
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        <T>Earlier runs</T>
      </Text>
      {props.runs.map((run) => {
        const { status, reason } = routineRunStatus(run);
        const threadId = run.threadId;
        return (
          <Pressable
            key={`${run.startedAt}:${run.state}:${run.threadId ?? ""}`}
            accessibilityRole={threadId === null ? undefined : "button"}
            disabled={threadId === null}
            onPress={() => {
              if (threadId !== null)
                props.onOpenThread({ environmentId: props.environmentId, threadId });
            }}
            className="gap-0.5 rounded-lg py-1 active:opacity-70"
          >
            <View className="flex-row items-center gap-2">
              <View
                className={cn(
                  "size-2 rounded-full",
                  RESULT_DOT_CLASS[status] ?? "bg-foreground-tertiary",
                )}
              />
              <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
                {runStatusLabel(status, m)}
                {" · "}
                <RelativeTime timestamp={run.startedAt} />
              </Text>
            </View>
            {reason === null ? null : (
              <Text textRole="footnote" className="pl-4 text-foreground-muted" numberOfLines={2}>
                {reason}
              </Text>
            )}
          </Pressable>
        );
      })}
    </View>
  );
}

/** Long enough that three lines may cut it off. */
function mayTruncate(text: string): boolean {
  return text.length > 120 || text.split("\n").length > 3;
}

function RoutineRow(props: {
  readonly routine: Routine;
  readonly environmentId: EnvironmentId;
  readonly first: boolean;
  /** The routine a row in the Bot's chat opened. */
  readonly focused: boolean;
  readonly timeZone: string | undefined;
  readonly canOperate: boolean;
  readonly canDecide: boolean;
  readonly onEdit: () => void;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { task, lastResult, pendingChange, disabledReason, activeRunThreadId } = props.routine;
  const environmentId = props.environmentId;
  const [expanded, setExpanded] = useState(false);
  // The switch shows the value it was moved to until the save lands and the live list catches up.
  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null);
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "routine enabled",
    reportFailure: false,
  });
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "routine run",
    reportFailure: false,
  });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "routine delete",
    reportFailure: false,
  });

  const toggle = async (enabled: boolean) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setPendingEnabled(enabled);
    const result = await setEnabled({ environmentId, input: { id: task.id, enabled } });
    setPendingEnabled(null);
    alertOnFailure(gt("Could not update routine"), result);
  };
  const run = async () => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    alertOnFailure(
      gt("Could not run routine"),
      await runNow({ environmentId, input: { id: task.id } }),
    );
  };
  const confirmDelete = () =>
    Dialog.confirm({
      title: gt('Delete routine "{title}"?', { title: task.title }),
      message: gt("It stops running."),
      confirmText: gt("Delete"),
      destructive: true,
      onConfirm: () => {
        if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
        void remove({ environmentId, input: { id: task.id } }).then((result) =>
          alertOnFailure(gt("Could not delete routine"), result),
        );
      },
    });

  const trigger = describeTrigger(
    task.schedule,
    { timeZone: props.timeZone, nextRunAt: task.nextRunAt, locale },
    m,
  );
  // A run that failed to start leaves no result, only the task's error. A skipped occurrence
  // also ends as a failed start upstream; its skip line already says why.
  const startFailed =
    routineLastSkip(props.routine) === null &&
    task.lastRunStatus === "failed" &&
    task.lastRunError !== null &&
    (lastResult === null || (task.lastRunAt !== null && lastResult.at < task.lastRunAt));
  const running = activeRunThreadId !== null || task.lastRunStatus === "running";
  const status = running
    ? { label: gt("Running now"), dot: "bg-primary" }
    : startFailed
      ? { label: gt("Could not start"), dot: "bg-danger" }
      : lastResult !== null
        ? {
            label: resultLabel(lastResult.kind, m),
            dot: RESULT_DOT_CLASS[lastResult.kind] ?? "bg-foreground-tertiary",
          }
        : task.lastRunAt === null
          ? { label: gt("Not run yet"), dot: null }
          : { label: resultLabel("", m), dot: "bg-foreground-tertiary" };
  const lastRunAt = task.lastRunAt ?? lastResult?.at ?? null;
  const resultText = startFailed ? task.lastRunError : lastResult?.text.trim() || null;
  const enabled = pendingEnabled ?? task.enabled;
  const skip = routineLastSkip(props.routine);

  return (
    <View
      className={cn(
        "gap-2 px-4 py-3",
        !props.first && "border-t border-separator",
        props.focused && "bg-subtle-strong",
      )}
    >
      <View className="flex-row items-center gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Edit {title}", { title: task.title })}
          accessibilityHint={trigger}
          onPress={props.onEdit}
          className="min-w-0 flex-1 gap-0.5 active:opacity-70"
        >
          <Text textRole="body" className="text-foreground" numberOfLines={2}>
            {task.title}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {enabled ? trigger : gt("{trigger} · Paused", { trigger })}
          </Text>
        </Pressable>
        <ThemedSwitch
          accessibilityLabel={gt("{title} runs", { title: task.title })}
          disabled={!props.canOperate || pendingEnabled !== null || disabledReason !== null}
          value={enabled}
          onValueChange={(next) => void toggle(next)}
        />
        <Menu
          actions={[
            { id: "edit", title: gt("Edit") },
            ...(task.schedule.type === "webhook"
              ? []
              : [
                  {
                    id: "run",
                    title: gt("Run now"),
                    attributes: { disabled: !props.canOperate },
                  },
                ]),
            ...(lastResult === null ? [] : [{ id: "open", title: gt("Open last run") }]),
            {
              id: "delete",
              title: gt("Delete"),
              attributes: { destructive: true, disabled: !props.canOperate },
            },
          ]}
          onPressAction={({ nativeEvent }) => {
            const action = nativeEvent.event;
            if (action === "edit") props.onEdit();
            else if (action === "run") void run();
            else if (action === "delete") confirmDelete();
            else if (action === "open" && lastResult !== null)
              props.onOpenThread({ environmentId, threadId: lastResult.threadId });
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Actions for {title}", { title: task.title })}
            className="h-11 w-9 items-center justify-center"
          >
            <SymbolView
              name="ellipsis"
              size={18}
              tintColorClassName="accent-icon"
              type="monochrome"
            />
          </Pressable>
        </Menu>
      </View>
      {disabledReason === null ? null : (
        <Text textRole="footnote" className="text-danger-foreground">
          {disabledReason}
        </Text>
      )}
      {props.routine.pausedWithBot ? (
        <Text textRole="footnote" className="text-foreground-muted">
          <T>Paused while its Bot is archived</T>
        </Text>
      ) : null}
      {task.schedule.type === "webhook" && !props.routine.fastApproved ? (
        <Text textRole="footnote" className="text-foreground-muted">
          <T>Starts at most once an hour, however often the webhook fires.</T>
        </Text>
      ) : null}
      {pendingChange === null ? null : (
        <PendingRoutineChange
          change={pendingChange}
          environmentId={environmentId}
          taskId={task.id}
          timeZone={props.timeZone}
          canDecide={props.canDecide}
        />
      )}
      <View className="flex-row items-center gap-2">
        {status.dot === null ? null : <View className={cn("size-2 rounded-full", status.dot)} />}
        <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
          {status.label}
          {lastRunAt === null ? null : (
            <>
              {" · "}
              <RelativeTime timestamp={lastRunAt} />
            </>
          )}
        </Text>
        {activeRunThreadId === null ? null : (
          <Button
            size="compact"
            tone="text"
            label={gt("Open run")}
            onPress={() => props.onOpenThread({ environmentId, threadId: activeRunThreadId })}
          />
        )}
      </View>
      {skip === null ? null : (
        <Text textRole="footnote" className="text-foreground-muted">
          <T>
            Skipped{" "}
            <Var>
              <RelativeTime timestamp={skip.at} />
            </Var>{" "}
            ago: <Var>{skip.reason}</Var>
          </T>
        </Text>
      )}
      {task.blockedByPolicy ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {task.blockedByPolicy}
        </Text>
      ) : null}
      {resultText === null ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={resultText}
          accessibilityHint={expanded ? gt("Shows less") : gt("Shows the whole result")}
          disabled={!mayTruncate(resultText)}
          onPress={() => setExpanded(!expanded)}
          className="gap-1 rounded-lg bg-subtle px-3 py-2 active:opacity-70"
        >
          <Text
            selectable={expanded}
            textRole="footnote"
            className={startFailed ? "text-danger-foreground" : "text-foreground"}
            numberOfLines={expanded ? undefined : 3}
          >
            {resultText}
          </Text>
          {mayTruncate(resultText) ? (
            <Text textRole="footnote" className="font-t3-medium text-primary-text">
              {expanded ? <T>Show less</T> : <T>Show more</T>}
            </Text>
          ) : null}
        </Pressable>
      )}
      <EarlierRuns
        title={task.title}
        runs={(props.routine.recentRuns ?? []).slice(1)}
        environmentId={environmentId}
        onOpenThread={props.onOpenThread}
      />
    </View>
  );
}

/** A Bot's change that runs faster than hourly, shown as it will run once approved. */
export function PendingRoutineChange(props: {
  readonly change: RoutinePendingChange;
  readonly environmentId: EnvironmentId;
  readonly taskId: ScheduledTaskId;
  readonly timeZone: string | undefined;
  readonly canDecide: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { change, environmentId } = props;
  const projects = useProjects();
  const [deciding, setDeciding] = useState(false);
  const decide = useAtomCommand(routineEnvironment.decide, {
    label: "routine decide",
    reportFailure: false,
  });
  const project =
    change.projectId === null
      ? null
      : projects.find(
          (entry) => entry.environmentId === environmentId && entry.id === change.projectId,
        );
  const projectLabel =
    change.projectId === null || project?.isScratch === true
      ? gt("No project")
      : (project?.title ?? gt("Unknown project"));
  const trigger = describeTrigger(change.schedule, { timeZone: props.timeZone, locale }, m);

  const answer = async (approve: boolean) => {
    if (deciding || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setDeciding(true);
    const result = await decide({ environmentId, input: { id: props.taskId, approve } });
    setDeciding(false);
    alertOnFailure(
      approve ? gt("Could not approve routine") : gt("Could not decline routine"),
      result,
    );
  };

  return (
    <View className="gap-2 rounded-lg bg-subtle px-3 py-2">
      <Text textRole="footnote" className="font-t3-medium text-warning-foreground">
        <T>Waiting for your OK</T>
      </Text>
      <View className="gap-0.5">
        <Text textRole="footnote" className="font-t3-medium text-foreground" numberOfLines={2}>
          {change.title}
        </Text>
        <Text textRole="footnote" className="text-foreground" numberOfLines={3}>
          {change.prompt}
        </Text>
        <Text textRole="footnote" className="text-foreground-muted">
          {change.enabled
            ? gt("{trigger} · {project}", { trigger, project: projectLabel })
            : gt("{trigger} · {project} · Paused", { trigger, project: projectLabel })}
        </Text>
      </View>
      <View className="flex-row gap-2">
        <Button
          size="compact"
          label={gt("Approve")}
          disabled={!props.canDecide || deciding}
          onPress={() => void answer(true)}
        />
        <Button
          size="compact"
          tone="secondary"
          label={gt("Decline")}
          disabled={!props.canDecide || deciding}
          onPress={() => void answer(false)}
        />
      </View>
    </View>
  );
}
