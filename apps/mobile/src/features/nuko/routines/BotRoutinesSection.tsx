import { useAtomValue } from "@effect/atom-react";
import {
  dreamSaveInput,
  heartbeatSaveInput,
  routineLastSkip,
  routineRunHelp,
  routineRunLabel,
  routinePanelRuns,
  type RoutinePanelRun,
  routineRuns,
  type RoutineRunStatus,
  type RoutineRunView,
  routinesForBot,
  routineRunsFast,
} from "@t3tools/client-runtime/nuko/routines";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type Routine,
  type RoutinePendingChange,
  type RoutineRun,
  ROUTINE_UNAPPROVED_MIN_INTERVAL_MS,
} from "@t3tools/contracts/nuko/routines";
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
import { useProjects, useQuietThreadShell } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useAnswerGuard } from "../useAnswerGuard";
import { AwayPausedRoutinesCard } from "./awayPause";
import { alertOnFailure } from "./routineFailure";
import { RoutineEditor } from "./RoutineEditor";
import { describeTrigger, webhookRateLabel } from "./routineTrigger";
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
  const pausedWhileAwayCount = routines.filter(
    (routine) => routine.pausedWhileAway === true,
  ).length;
  const heartbeat = live.data === null ? null : heartbeatSaveInput(props.botRef.threadId, routines);
  const dream = live.data === null ? null : dreamSaveInput(props.botRef.threadId, routines);
  const save = useAtomCommand(routineEnvironment.save, {
    label: "routine save",
    reportFailure: false,
  });
  const [turningOn, setTurningOn] = useState<"heartbeat" | "dream" | null>(null);
  const turnOnHeartbeat = async () => {
    if (heartbeat === null || turningOn !== null) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setTurningOn("heartbeat");
    const result = await save({ environmentId, input: heartbeat });
    setTurningOn(null);
    alertOnFailure(gt`Could not turn on the heartbeat`, result);
  };
  const turnOnDream = async () => {
    if (dream === null || turningOn !== null) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setTurningOn("dream");
    const result = await save({ environmentId, input: dream });
    setTurningOn(null);
    alertOnFailure(gt`Could not turn on the nightly dream`, result);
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
        title={gt`Routines`}
        trailing={
          canSave ? (
            <Button
              size="compact"
              tone="text"
              icon="plus"
              label={gt`New routine`}
              onPress={() => setEditing({ kind: "new" })}
            />
          ) : undefined
        }
      >
        {pausedWhileAwayCount > 0 ? (
          <View className="border-b border-separator">
            <AwayPausedRoutinesCard
              environmentId={environmentId}
              botThreadId={props.botRef.threadId}
              pausedCount={pausedWhileAwayCount}
            />
          </View>
        ) : null}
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
              label={gt`Turn on heartbeat`}
              disabled={turningOn !== null}
              onPress={() => void turnOnHeartbeat()}
            />
          </View>
        ) : null}
        {canSave && dream !== null ? (
          <View className="gap-2 border-t border-separator p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              <T>
                A read-only nightly review of recent chats that proposes memory updates when enough
                changed.
              </T>
            </Text>
            <Button
              size="compact"
              tone="secondary"
              label={gt`Turn on nightly dream`}
              disabled={turningOn !== null}
              onPress={() => void turnOnDream()}
            />
          </View>
        ) : null}
      </ListSection>
    </View>
  );
}

// Room above the routine for the sheet's header.
const SCROLL_MARGIN = 96;

const RUN_DOT_CLASS: Record<RoutineRunStatus, string> = {
  running: "bg-primary",
  nothing: "bg-foreground-tertiary",
  blind: "bg-foreground-muted",
  reported: "bg-foreground-muted",
  needsYou: "bg-warning",
  failed: "bg-foreground-muted",
  skipped: "bg-foreground-tertiary",
  abandoned: "bg-foreground-tertiary",
  finished: "bg-foreground-tertiary",
};

/**
 * One run: its status, when it started and its result's first line. The latest run also says in a
 * line what its status means. A run with a thread opens it.
 */
function RoutineRunEntry(props: {
  readonly run: RoutineRun;
  readonly view: RoutineRunView;
  readonly latest: boolean;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { run, view } = props;
  const threadId = run.threadId;
  const help = routineRunHelp(view, m);
  return (
    <Pressable
      accessibilityRole={threadId === null ? undefined : "button"}
      accessibilityHint={threadId === null ? undefined : gt`Opens the run`}
      disabled={threadId === null}
      onPress={() => {
        if (threadId !== null) props.onOpenThread({ environmentId: props.environmentId, threadId });
      }}
      className="gap-0.5 rounded-lg py-1 active:opacity-70"
    >
      <View className="flex-row items-center gap-2">
        <View
          className={cn(
            "size-2 rounded-full",
            view.attention ? "bg-warning" : RUN_DOT_CLASS[view.status],
          )}
        />
        <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
          <Text
            textRole="footnote"
            className={cn(
              "font-t3-medium",
              view.attention ? "text-warning-foreground" : "text-foreground",
            )}
          >
            {routineRunLabel(view.status, m)}
          </Text>
          {" · "}
          <RelativeTime timestamp={run.startedAt} />
        </Text>
      </View>
      {view.summary === null ? null : (
        <Text
          textRole="footnote"
          className={cn("pl-4", props.latest ? "text-foreground" : "text-foreground-muted")}
          numberOfLines={1}
        >
          {view.summary}
        </Text>
      )}
      {props.latest || view.superseded ? (
        <Text textRole="footnote" className="pl-4 text-foreground-muted">
          {help}
        </Text>
      ) : null}
    </Pressable>
  );
}

/** Runs other than the lead one, behind a History toggle that starts closed. */
function RunHistory(props: {
  readonly title: string;
  readonly runs: ReadonlyArray<RoutinePanelRun>;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  if (props.runs.length === 0) return null;
  return (
    <View className="gap-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={gt`Earlier runs of ${{ title: props.title }}`}
        onPress={() => setOpen(!open)}
        className="min-h-9 flex-row items-center gap-1.5 self-start active:opacity-70"
      >
        <SymbolView
          name={open ? "chevron.down" : "chevron.right"}
          size={11}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          <T>
            History (<Var>{props.runs.length}</Var>)
          </T>
        </Text>
      </Pressable>
      {open ? (
        <View className="ml-1 gap-0.5 border-l border-separator pl-3">
          {props.runs.map(({ run, view }) => (
            <RoutineRunEntry
              key={`${run.startedAt}:${run.state}:${run.threadId ?? ""}`}
              run={run}
              view={view}
              latest={false}
              environmentId={props.environmentId}
              onOpenThread={props.onOpenThread}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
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
  const save = useAtomCommand(routineEnvironment.save, {
    label: "routine save",
    reportFailure: false,
  });
  const [resetting, setResetting] = useState(false);

  const followBotModel = async () => {
    if (resetting || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setResetting(true);
    const result = await save({
      environmentId,
      input: { id: task.id, botThreadId: props.routine.botThreadId, modelSelection: null },
    });
    setResetting(false);
    alertOnFailure(gt`Could not update routine`, result);
  };
  const setBotServers = async (botServers: boolean) => {
    if (resetting || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setResetting(true);
    const result = await save({
      environmentId,
      input: { id: task.id, botThreadId: props.routine.botThreadId, botServers },
    });
    setResetting(false);
    alertOnFailure(gt`Could not update routine`, result);
  };

  const setPauseWhenAway = async (pauseWhenAway: boolean) => {
    if (resetting || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setResetting(true);
    const result = await save({
      environmentId,
      input: { id: task.id, botThreadId: props.routine.botThreadId, pauseWhenAway },
    });
    setResetting(false);
    alertOnFailure(gt`Could not update routine`, result);
  };

  const toggle = async (enabled: boolean) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setPendingEnabled(enabled);
    const result = await setEnabled({ environmentId, input: { id: task.id, enabled } });
    setPendingEnabled(null);
    alertOnFailure(gt`Could not update routine`, result);
  };
  const run = async () => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    alertOnFailure(
      gt`Could not run routine`,
      await runNow({ environmentId, input: { id: task.id } }),
    );
  };
  const confirmDelete = () =>
    Dialog.confirm({
      title: gt`Delete routine "${{ title: task.title }}"?`,
      message: gt`It stops running.`,
      confirmText: gt`Delete`,
      destructive: true,
      onConfirm: () => {
        if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
        void remove({ environmentId, input: { id: task.id } }).then((result) =>
          alertOnFailure(gt`Could not delete routine`, result),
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
  const runs = routineRuns(props.routine);
  const waitingThreadId =
    useQuietThreadShell(
      activeRunThreadId === null ? null : { environmentId, threadId: activeRunThreadId },
    )?.hasPendingUserInput === true
      ? activeRunThreadId
      : null;
  const { lead, older } = routinePanelRuns(runs, waitingThreadId);
  const enabled = pendingEnabled ?? task.enabled;
  const pausedWhileAway = props.routine.pausedWhileAway === true && !enabled;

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
          accessibilityLabel={gt`Edit ${{ title: task.title }}`}
          accessibilityHint={trigger}
          onPress={props.onEdit}
          className="min-w-0 flex-1 gap-0.5 active:opacity-70"
        >
          <Text textRole="body" className="text-foreground" numberOfLines={2}>
            {task.title}
          </Text>
          <Text
            textRole="footnote"
            className={pausedWhileAway ? "text-warning-foreground" : "text-foreground-muted"}
          >
            {enabled
              ? trigger
              : pausedWhileAway
                ? gt`${{ trigger }} · Paused while away`
                : gt`${{ trigger }} · Paused`}
          </Text>
        </Pressable>
        <ThemedSwitch
          accessibilityLabel={gt`${{ title: task.title }} runs`}
          disabled={!props.canOperate || pendingEnabled !== null || disabledReason !== null}
          value={enabled}
          onValueChange={(next) => void toggle(next)}
        />
        <Menu
          actions={[
            { id: "edit", title: gt`Edit` },
            ...(task.schedule.type === "webhook"
              ? []
              : [
                  {
                    id: "run",
                    title: gt`Run now`,
                    attributes: { disabled: !props.canOperate },
                  },
                ]),
            ...(lastResult === null ? [] : [{ id: "open", title: gt`Open last run` }]),
            {
              id: "delete",
              title: gt`Delete`,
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
            accessibilityLabel={gt`Actions for ${{ title: task.title }}`}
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
      {pausedWhileAway ? (
        <Text textRole="footnote" className="text-foreground-muted">
          <T>
            Paused automatically while you were away to avoid wasted spend. Turn it back on whenever
            you're ready.
          </T>
        </Text>
      ) : null}
      <RoutineRateLine routine={props.routine} />
      {props.routine.pauseWhenAway !== undefined && disabledReason === null ? (
        <View className="flex-row items-center gap-2">
          <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
            <T>
              Pause automatically while you're away. Keep off for urgent alerts, mail watchers,
              heartbeats, and nightly catch-up.
            </T>
          </Text>
          <ThemedSwitch
            accessibilityLabel={gt`Pause ${{ title: task.title }} while you're away`}
            disabled={!props.canOperate || resetting}
            value={props.routine.pauseWhenAway}
            onValueChange={(next) => void setPauseWhenAway(next)}
          />
        </View>
      ) : null}
      {props.routine.botServers !== undefined ? (
        <View className="flex-row items-center gap-2">
          <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
            <T>
              Use the Bot's servers and secrets. Off by default: outside events start these runs.
            </T>
          </Text>
          <ThemedSwitch
            accessibilityLabel={gt`Use the Bot's servers and secrets`}
            disabled={!props.canOperate || resetting || disabledReason !== null}
            value={props.routine.botServers}
            onValueChange={(next) => void setBotServers(next)}
          />
        </View>
      ) : null}
      {props.routine.ownModel === true ? (
        <View className="flex-row items-center gap-2">
          <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
            <T>
              Model: <Var>{task.modelSelection.model}</Var>, set for this routine
            </T>
          </Text>
          <Button
            size="compact"
            tone="secondary"
            label={gt`Use the Bot's model`}
            disabled={!props.canOperate || resetting}
            onPress={() => void followBotModel()}
          />
        </View>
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
      {startFailed ? (
        <View className="gap-0.5">
          <View className="flex-row items-center gap-2">
            <View className="size-2 rounded-full bg-warning" />
            <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
              <Text textRole="footnote" className="font-t3-medium text-warning-foreground">
                <T>Could not start</T>
              </Text>
              {task.lastRunAt === null ? null : (
                <>
                  {" · "}
                  <RelativeTime timestamp={task.lastRunAt} />
                </>
              )}
            </Text>
          </View>
          <Text textRole="footnote" className="pl-4 text-foreground">
            {task.lastRunError}
          </Text>
        </View>
      ) : lead !== undefined ? (
        <RoutineRunEntry
          run={lead.run}
          view={lead.view}
          latest
          environmentId={environmentId}
          onOpenThread={props.onOpenThread}
        />
      ) : (
        <Text textRole="footnote" className="text-foreground-muted">
          {activeRunThreadId !== null || task.lastRunStatus === "running" ? (
            <T>Running now</T>
          ) : (
            <T>Not run yet</T>
          )}
        </Text>
      )}
      {task.blockedByPolicy ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {task.blockedByPolicy}
        </Text>
      ) : null}
      <RunHistory
        title={task.title}
        runs={startFailed && lead !== undefined ? [lead, ...older] : older}
        environmentId={environmentId}
        onOpenThread={props.onOpenThread}
      />
    </View>
  );
}

/** How often a webhook routine may start, and who let a routine run faster than hourly. */
function RoutineRateLine(props: { readonly routine: Routine }) {
  const gt = useGT();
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
  const approvedBy =
    approval === null
      ? null
      : approval.by === "message"
        ? gt`You allowed it in a message to the Bot.`
        : approval.by === "card"
          ? gt`You allowed it in the Bot's chat.`
          : gt`You allowed it on this page.`;
  if (rate === null && approvedBy === null) return null;
  return (
    <Text textRole="footnote" className="text-foreground-muted">
      {[rate === null ? null : `${rate}.`, approvedBy].filter((part) => part !== null).join(" ")}
    </Text>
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
  const guard = useAnswerGuard(change.requestId ?? props.taskId);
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
      ? gt`No project`
      : (project?.title ?? gt`Unknown project`);
  const trigger =
    change.webhookEveryMs === undefined
      ? describeTrigger(change.schedule, { timeZone: props.timeZone, locale }, m)
      : webhookRateLabel(change.webhookEveryMs, m);

  const answer = async (approve: boolean) => {
    if (deciding || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return false;
    setDeciding(true);
    const result = await decide({
      environmentId,
      input: {
        id: props.taskId,
        approve,
        ...(change.requestId === undefined ? {} : { requestId: change.requestId }),
      },
    });
    setDeciding(false);
    alertOnFailure(approve ? gt`Could not approve routine` : gt`Could not decline routine`, result);
    return result;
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
            ? gt`${{ trigger }} · ${{ project: projectLabel }}`
            : gt`${{ trigger }} · ${{ project: projectLabel }} · Paused`}
        </Text>
      </View>
      <View className={cn("flex-row gap-2", guard.dimmed)}>
        <Button
          size="compact"
          label={gt`Approve`}
          disabled={!props.canDecide || deciding}
          accessibilityHint={guard.hint}
          onPress={() => guard.press(() => answer(true))}
        />
        <Button
          size="compact"
          tone="secondary"
          label={gt`Decline`}
          disabled={!props.canDecide || deciding}
          accessibilityHint={guard.hint}
          onPress={() => guard.press(() => answer(false))}
        />
      </View>
    </View>
  );
}
