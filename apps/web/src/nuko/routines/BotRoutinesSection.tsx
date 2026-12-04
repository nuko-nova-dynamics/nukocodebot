import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  dreamSaveInput,
  heartbeatSaveInput,
  NEW_ROUTINE_DRAFT,
  routineLastSkip,
  routineRunHelp,
  routineRunLabel,
  routinePanelRuns,
  routineRuns,
  type RoutineRunStatus,
  type RoutineRunView,
  routineSaveInput,
  routinesForBot,
} from "@t3tools/client-runtime/nuko/routines";
import type {
  EnvironmentId,
  Routine,
  RoutineRun,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CalendarClockIcon,
  ChevronRightIcon,
  CopyIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
} from "lucide-react";
import { useState, type FormEvent } from "react";

import { ScheduledRelativeLabel } from "~/components/settings/ScheduledTasksSettings";
import { scheduleLabel } from "~/components/settings/scheduledTasksSettings.logic";
import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "~/components/chat/threadDetailsPanelStyles";
import { RelativeTime } from "~/components/RelativeTime";
import { Button, InlineButton } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { useClientSettings } from "~/hooks/useSettings";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { useProjects, useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import {
  scheduleFromTrigger,
  type TriggerDraft,
  type TriggerKind,
  triggerDraftFor,
} from "./routineTrigger.logic";
import { useNukoRoutineFocus } from "../botUi/botPanelFocus";
import { RoutinePendingChangeBlock } from "./RoutinePendingChangeBlock";
import { RoutineRateLine } from "./RoutineRateLine";
import { routineEnvironment } from "./state";

type Editing = { readonly kind: "new" } | { readonly kind: "edit"; readonly routine: Routine };

const RUN_DOT_CLASS: Record<RoutineRunStatus, string> = {
  running: "bg-info",
  nothing: "bg-muted-foreground/30",
  reported: "bg-foreground/45",
  needsYou: "bg-warning",
  failed: "bg-foreground/45",
  skipped: "bg-muted-foreground/30",
  abandoned: "bg-muted-foreground/30",
  finished: "bg-muted-foreground/30",
};

/**
 * One run: its status, when it started and its result's first line. Hovering explains the status;
 * a run with a thread opens it.
 */
function RoutineRunEntry(props: {
  run: RoutineRun;
  view: RoutineRunView;
  latest: boolean;
  onOpenRun: (threadId: ThreadId) => void;
}) {
  const m = useMessages();
  const { run, view } = props;
  const help = routineRunHelp(view, m);
  const body = (
    <>
      <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            view.attention ? "bg-warning" : RUN_DOT_CLASS[view.status],
          )}
        />
        <span
          className={cn(
            "font-medium",
            view.attention ? "text-warning-foreground" : "text-foreground/80",
          )}
        >
          {routineRunLabel(view.status, m)}
        </span>
        <RelativeTime timestamp={run.startedAt} />
      </span>
      {view.summary === null ? null : (
        <span
          className={cn("truncate", props.latest ? "text-foreground/80" : "text-muted-foreground")}
        >
          {view.summary}
        </span>
      )}
      <span className="sr-only">{help}</span>
    </>
  );
  const threadId = run.threadId;
  const entryClass =
    "flex w-full min-w-0 flex-col gap-0.5 rounded-md px-1.5 py-1 text-left text-xs";
  return (
    <SharedTooltipTrigger
      label={help}
      side="left"
      render={
        threadId === null ? (
          <div className={entryClass}>{body}</div>
        ) : (
          <button
            type="button"
            onClick={() => props.onOpenRun(threadId)}
            className={cn(
              entryClass,
              "outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )}
          >
            {body}
          </button>
        )
      }
    />
  );
}

/** The lead run in full, and the others behind a History toggle that starts closed. */
function RoutineRuns(props: {
  title: string;
  runs: ReadonlyArray<RoutineRun>;
  waitingThreadId: ThreadId | null;
  onOpenRun: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const [historyOpen, setHistoryOpen] = useState(false);
  const { lead, older } = routinePanelRuns(props.runs, props.waitingThreadId);
  if (lead === undefined) return null;
  return (
    <div className="ml-4 flex min-w-0 flex-col">
      <RoutineRunEntry run={lead.run} view={lead.view} latest onOpenRun={props.onOpenRun} />
      {older.length === 0 ? null : (
        <>
          <button
            type="button"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen(!historyOpen)}
            className="flex w-fit items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn("size-3 transition-transform", historyOpen && "rotate-90")}
            />
            <T>
              History (<Var>{older.length}</Var>)
            </T>
          </button>
          {historyOpen ? (
            <ol
              aria-label={gt`Earlier runs of ${{ title: props.title }}`}
              className="m-0 list-none border-l border-border/60 p-0 pl-1.5 ml-[0.6rem]"
            >
              {older.map(({ run, view }) => (
                <li key={`${run.startedAt}:${run.state}:${run.threadId ?? ""}`}>
                  <RoutineRunEntry
                    run={run}
                    view={view}
                    latest={false}
                    onOpenRun={props.onOpenRun}
                  />
                </li>
              ))}
            </ol>
          ) : null}
        </>
      )}
    </div>
  );
}

function RoutineRow(props: {
  environmentId: EnvironmentId;
  routine: Routine;
  timeZone: string | undefined;
  canOperate: boolean;
  busy: boolean;
  /** A line in the Bot's chat asked the panel to show this routine. */
  focused: boolean;
  onEdit: () => void;
  onToggle: (enabled: boolean) => void;
  onRun: () => void;
  onDecide: (approve: boolean) => void;
  onUseBotModel: () => void;
  onBotServers: (allowed: boolean) => void;
  onOpenRun: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { copyToClipboard } = useCopyToClipboard();
  const { task, lastResult, pendingChange, disabledReason, activeRunThreadId } = props.routine;
  // Turned off for good: the switch could not bring it back.
  const retired = disabledReason !== null;
  // A run that failed to start leaves no result, only the task's error. A skipped occurrence
  // also ends as a failed start upstream; its skip line already says why.
  const startFailed =
    routineLastSkip(props.routine) === null &&
    task.lastRunStatus === "failed" &&
    task.lastRunError !== null &&
    (lastResult === null || (task.lastRunAt !== null && lastResult.at < task.lastRunAt));
  const webhookUrl = task.webhook?.url ?? null;
  const runs = routineRuns(props.routine);
  const activeWorker =
    activeRunThreadId === null ? null : scopeThreadRef(props.environmentId, activeRunThreadId);
  const waitingThreadId =
    useQuietThreadShell(activeWorker)?.hasPendingUserInput === true ? activeRunThreadId : null;
  return (
    <li
      ref={(node) => {
        if (node !== null && props.focused) node.scrollIntoView({ block: "nearest" });
      }}
      data-focused={props.focused ? "" : undefined}
      className={cn(
        "flex flex-col gap-0.5 rounded-lg py-1.5 data-focused:bg-accent/50",
        THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
      )}
    >
      <div className="flex items-center gap-1.5">
        <CalendarClockIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/80">
          {task.title}
        </span>
        {webhookUrl === null ? null : (
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt`Copy the webhook URL of ${{ title: task.title }}`}
                onClick={() => copyToClipboard(webhookUrl, undefined)}
              >
                <CopyIcon className="size-3.5" />
              </ThreadDetailsControl>
            }
            label={<T>Copy webhook URL</T>}
          />
        )}
        {/* A webhook routine starts on a request to its URL. */}
        {task.schedule.type === "webhook" ? null : (
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt`Run ${{ title: task.title }} now`}
                disabled={
                  !props.canOperate ||
                  props.busy ||
                  retired ||
                  task.lastRunStatus === "running" ||
                  activeRunThreadId !== null
                }
                onClick={props.onRun}
              >
                <PlayIcon className="size-3.5" />
              </ThreadDetailsControl>
            }
            label={<T>Run now</T>}
          />
        )}
        <SharedTooltipTrigger
          render={
            <ThreadDetailsControl
              size="icon-xs"
              variant="ghost"
              part="icon"
              aria-label={gt`Edit ${{ title: task.title }}`}
              disabled={!props.canOperate}
              onClick={props.onEdit}
            >
              <PencilIcon className="size-3.5" />
            </ThreadDetailsControl>
          }
          label={<T>Edit routine</T>}
        />
        <Switch
          size="sm"
          checked={task.enabled}
          disabled={!props.canOperate || props.busy || retired}
          aria-label={
            task.enabled ? gt`Pause ${{ title: task.title }}` : gt`Resume ${{ title: task.title }}`
          }
          onCheckedChange={props.onToggle}
        />
      </div>
      <p className="truncate pl-5.5 text-2xs text-muted-foreground">
        {scheduleLabel(task.schedule, timestampFormat, props.timeZone, task.nextRunAt, m)}
        {task.blockedByPolicy !== undefined ? (
          ` · ${task.blockedByPolicy}`
        ) : retired ? (
          <>
            {" · "}
            <T context="routine state">off</T>
          </>
        ) : props.routine.pausedWithBot ? (
          <>
            {" · "}
            <T>paused while its Bot is archived</T>
          </>
        ) : !task.enabled ? (
          <>
            {" · "}
            <T context="routine state">paused</T>
          </>
        ) : task.nextRunAt === null ? null : (
          <>
            {" · "}
            <T>
              next <ScheduledRelativeLabel value={task.nextRunAt} />
            </T>
          </>
        )}
      </p>
      {retired ? (
        <p className="pl-5.5 text-2xs text-muted-foreground">
          <T>
            Turned off for good: <Var>{disabledReason}</Var>
          </T>
        </p>
      ) : null}
      <RoutineRateLine routine={props.routine} />
      {props.routine.botServers !== undefined ? (
        <label className="flex items-center gap-2 pl-5.5 text-2xs text-muted-foreground">
          <Switch
            size="sm"
            checked={props.routine.botServers}
            disabled={!props.canOperate || props.busy || retired}
            onCheckedChange={props.onBotServers}
          />
          <T>Use the Bot's servers and secrets. Off by default: outside events start these runs.</T>
        </label>
      ) : null}
      {props.routine.ownModel === true ? (
        <p className="pl-5.5 text-2xs text-muted-foreground">
          <T>
            Model: <Var>{task.modelSelection.model}</Var>, set for this routine.
          </T>{" "}
          <InlineButton
            tone="muted"
            disabled={!props.canOperate || props.busy}
            onClick={props.onUseBotModel}
          >
            <T>Use the Bot's model</T>
          </InlineButton>
        </p>
      ) : null}
      {runs.length > 0 ? null : (
        <p className="truncate pl-5.5 text-2xs text-muted-foreground">
          {activeRunThreadId !== null ? (
            <InlineButton
              tone="muted"
              aria-label={gt`Open the run of ${{ title: task.title }} in progress`}
              onClick={() => props.onOpenRun(activeRunThreadId)}
            >
              <T>Running now</T>
            </InlineButton>
          ) : task.lastRunStatus === "running" ? (
            <T>Running now</T>
          ) : (
            <T>Not run yet</T>
          )}
        </p>
      )}
      {pendingChange === null ? null : (
        <RoutinePendingChangeBlock
          environmentId={props.environmentId}
          change={pendingChange}
          timeZone={props.timeZone}
          disabled={!props.canOperate || props.busy}
          onDecide={props.onDecide}
        />
      )}
      {startFailed ? (
        <p className="pl-5.5 text-2xs text-destructive">
          <T>
            Could not start: <Var>{task.lastRunError}</Var>
          </T>
        </p>
      ) : null}
      <RoutineRuns
        title={task.title}
        runs={runs}
        waitingThreadId={waitingThreadId}
        onOpenRun={props.onOpenRun}
      />
    </li>
  );
}

const TRIGGER_KINDS: ReadonlyArray<TriggerKind> = ["hours", "minutes", "daily", "once", "webhook"];

function RoutineForm(props: { threadRef: ScopedThreadRef; editing: Editing; onClose: () => void }) {
  const gt = useGT();
  const { environmentId, threadId } = props.threadRef;
  const routine = props.editing.kind === "edit" ? props.editing.routine : null;
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const scratchIds = new Set(
    projects.filter((project) => project.isScratch === true).map((project) => project.id),
  );
  const namedProjects = projects.filter((project) => project.isScratch !== true);
  const save = useAtomCommand(routineEnvironment.save, { label: "routine save" });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, { label: "routine delete" });
  const [title, setTitle] = useState(routine?.task.title ?? NEW_ROUTINE_DRAFT.title);
  const [prompt, setPrompt] = useState(routine?.task.prompt ?? NEW_ROUTINE_DRAFT.prompt);
  const [projectId, setProjectId] = useState<string>(
    routine === null || scratchIds.has(routine.task.projectId) ? "" : routine.task.projectId,
  );
  const [trigger, setTrigger] = useState<TriggerDraft>(() =>
    triggerDraftFor(routine?.task.schedule ?? null, new Date()),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const kindLabel = (kind: TriggerKind) =>
    kind === "hours"
      ? gt`Every few hours`
      : kind === "minutes"
        ? gt`Every few minutes`
        : kind === "daily"
          ? gt`Every day at a time`
          : kind === "once"
            ? gt`Once`
            : gt`On webhook`;
  const projectLabel = (id: string) =>
    id === "" ? gt`No project` : (namedProjects.find((project) => project.id === id)?.title ?? id);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (title.trim() === "" || prompt.trim() === "") {
      setError(gt`A routine needs a name and a job.`);
      return;
    }
    const scheduled = scheduleFromTrigger(trigger, new Date());
    if ("error" in scheduled) {
      setError(
        scheduled.error === "every"
          ? gt`Enter a whole number of 1 or more.`
          : scheduled.error === "timeOfDay"
            ? gt`Enter a time as HH:MM.`
            : gt`Pick a time in the future.`,
      );
      return;
    }
    setError(null);
    setBusy(true);
    const named = namedProjects.find((project) => project.id === projectId);
    const result = await save({
      environmentId,
      input: routineSaveInput({
        botThreadId: threadId,
        ...(routine === null ? {} : { id: routine.task.id }),
        draft: {
          title,
          prompt,
          enabled: routine?.task.enabled ?? true,
          schedule: scheduled.schedule,
          projectId: named?.id ?? null,
        },
        isScratch: named === undefined,
      }),
    });
    setBusy(false);
    if (result._tag === "Success") props.onClose();
  };

  const deleteRoutine = async () => {
    if (routine === null) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    const result = await remove({ environmentId, input: { id: routine.task.id } });
    setBusy(false);
    if (result._tag === "Success") props.onClose();
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="contents">
      <DialogPanel>
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="routine-title">
              <T>Name</T>
            </Label>
            <Input
              id="routine-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={gt`Check the PR queue`}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="routine-prompt">
              <T>Job</T>
            </Label>
            <Textarea
              id="routine-prompt"
              rows={5}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={gt`What each run does, as a complete task for a fresh thread.`}
            />
            <p className="text-2xs text-muted-foreground">
              <T>
                Each run starts a new worker thread for this Bot. A run that finds nothing ends
                quietly; one that finds something tells the Bot.
              </T>
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label render={<span />}>
              <T>When it runs</T>
            </Label>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={trigger.kind}
                onValueChange={(kind) => {
                  const known = TRIGGER_KINDS.find((candidate) => candidate === kind);
                  if (known) setTrigger({ ...trigger, kind: known });
                }}
              >
                <div className="grid w-48 shrink-0 grid-cols-1">
                  <SelectTrigger size="sm" aria-label={gt`When it runs`}>
                    <SelectValue>{kindLabel(trigger.kind)}</SelectValue>
                  </SelectTrigger>
                </div>
                <SelectPopup>
                  {TRIGGER_KINDS.map((kind) => (
                    <SelectItem key={kind} value={kind}>
                      {kindLabel(kind)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {trigger.kind === "hours" || trigger.kind === "minutes" ? (
                <div className="flex items-center gap-2 text-sm">
                  <Input
                    className="w-20"
                    size="sm"
                    type="number"
                    min={1}
                    aria-label={
                      trigger.kind === "hours" ? gt`Number of hours` : gt`Number of minutes`
                    }
                    value={trigger.every}
                    onChange={(event) => setTrigger({ ...trigger, every: event.target.value })}
                  />
                  {trigger.kind === "hours" ? <T>hours</T> : <T>minutes</T>}
                </div>
              ) : trigger.kind === "daily" ? (
                <Input
                  className="w-32"
                  size="sm"
                  type="time"
                  aria-label={gt`Time of day`}
                  value={trigger.timeOfDay}
                  onChange={(event) => setTrigger({ ...trigger, timeOfDay: event.target.value })}
                />
              ) : trigger.kind === "once" ? (
                <Input
                  className="w-56"
                  size="sm"
                  type="datetime-local"
                  aria-label={gt`Date and time`}
                  value={trigger.runAt}
                  onChange={(event) => setTrigger({ ...trigger, runAt: event.target.value })}
                />
              ) : null}
            </div>
            {trigger.kind === "webhook" ? (
              <p className="text-2xs text-muted-foreground">
                <T>
                  After you save, copy the routine's URL from its row. Signatures and filters are in
                  Settings.
                </T>
              </p>
            ) : null}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label render={<span />}>
              <T>Project</T>
            </Label>
            <Select value={projectId} onValueChange={(value) => setProjectId(value ?? "")}>
              <div className="grid w-64 grid-cols-1">
                <SelectTrigger size="sm" aria-label={gt`Project`}>
                  <SelectValue>{projectLabel(projectId)}</SelectValue>
                </SelectTrigger>
              </div>
              <SelectPopup>
                <SelectItem value="">{gt`No project`}</SelectItem>
                {namedProjects.map((project) => (
                  <SelectItem key={project.id} value={project.id}>
                    {project.title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          {error === null ? null : (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        {routine === null ? null : (
          <Button
            type="button"
            variant="ghost-destructive"
            size="sm"
            className="sm:mr-auto"
            disabled={busy}
            onClick={() => void deleteRoutine()}
          >
            {confirmDelete ? <T>Delete this routine?</T> : <T>Delete</T>}
          </Button>
        )}
        <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" size="sm" disabled={busy}>
          <T>Save</T>
        </Button>
      </DialogFooter>
    </form>
  );
}

/** A Bot's routines on its page: each one's trigger, last run and result, and a pause switch. */
export function BotRoutinesSection(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId, threadId } = props.threadRef;
  const query = useEnvironmentQuery(routineEnvironment.live({ environmentId, input: {} }), m);
  const canOperate = useAtomValue(routineEnvironment.save.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "routine pause",
  });
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, { label: "routine run" });
  const decide = useAtomCommand(routineEnvironment.decide, { label: "routine decide" });
  const save = useAtomCommand(routineEnvironment.save, { label: "routine save" });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const routines = routinesForBot(query.data, threadId);
  const heartbeat = query.data === undefined ? null : heartbeatSaveInput(threadId, routines);
  const dream = query.data === undefined ? null : dreamSaveInput(threadId, routines);
  const focus = useNukoRoutineFocus(props.threadRef);

  const withBusy = async (id: string, action: () => Promise<unknown>) => {
    if (busyId !== null) return;
    setBusyId(id);
    await action();
    setBusyId(null);
  };

  return (
    <ThreadDetailsSection
      headingId="bot-board-routines"
      title={gt`Routines`}
      actions={
        canOperate ? (
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt`New routine`}
                onClick={() => setEditing({ kind: "new" })}
              >
                <PlusIcon className="size-3.5" />
              </ThreadDetailsControl>
            }
            label={<T>New routine</T>}
          />
        ) : null
      }
    >
      <Dialog open={editing !== null} onOpenChange={(open) => (open ? null : setEditing(null))}>
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {editing?.kind === "edit" ? <T>Edit routine</T> : <T>New routine</T>}
            </DialogTitle>
          </DialogHeader>
          {editing === null ? null : (
            <RoutineForm
              key={editing.kind === "edit" ? editing.routine.task.id : "new"}
              threadRef={props.threadRef}
              editing={editing}
              onClose={() => setEditing(null)}
            />
          )}
        </DialogPopup>
      </Dialog>
      {/* Kept last and never empty, so the section always shows. */}
      <div>
        {routines.length === 0 ? (
          <p className="px-2.5 text-xs text-muted-foreground">
            {query.error ?? (
              <T>Routines are standing jobs this Bot runs by itself, on a clock or a webhook.</T>
            )}
          </p>
        ) : (
          <ul aria-label={gt`Routines`} className="m-0 list-none p-0">
            {routines.map((routine) => (
              <RoutineRow
                key={routine.task.id}
                environmentId={environmentId}
                routine={routine}
                timeZone={query.data?.timeZone}
                canOperate={canOperate}
                busy={busyId !== null}
                focused={focus?.routineId === routine.task.id}
                onEdit={() => setEditing({ kind: "edit", routine })}
                onToggle={(enabled) =>
                  void withBusy(routine.task.id, () =>
                    setEnabled({ environmentId, input: { id: routine.task.id, enabled } }),
                  )
                }
                onRun={() =>
                  void withBusy(routine.task.id, () =>
                    runNow({ environmentId, input: { id: routine.task.id } }),
                  )
                }
                onBotServers={(allowed) =>
                  void withBusy(routine.task.id, () =>
                    save({
                      environmentId,
                      input: { id: routine.task.id, botThreadId: threadId, botServers: allowed },
                    }),
                  )
                }
                onUseBotModel={() =>
                  void withBusy(routine.task.id, () =>
                    save({
                      environmentId,
                      input: { id: routine.task.id, botThreadId: threadId, modelSelection: null },
                    }),
                  )
                }
                onDecide={(approve) =>
                  void withBusy(routine.task.id, () =>
                    decide({
                      environmentId,
                      input: {
                        id: routine.task.id,
                        approve,
                        ...(routine.pendingChange?.requestId === undefined
                          ? {}
                          : { requestId: routine.pendingChange.requestId }),
                      },
                    }),
                  )
                }
                onOpenRun={(runThreadId) =>
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(scopeThreadRef(environmentId, runThreadId)),
                  })
                }
              />
            ))}
          </ul>
        )}
        {canOperate && heartbeat !== null ? (
          <p className="mt-1 px-2.5 text-2xs text-muted-foreground">
            <InlineButton
              tone="muted"
              disabled={busyId !== null}
              onClick={() =>
                void withBusy("heartbeat", () => save({ environmentId, input: heartbeat }))
              }
            >
              <T>Turn on heartbeat</T>
            </InlineButton>{" "}
            <T>An hourly look around this Bot's area that only speaks up when something changed.</T>
          </p>
        ) : null}
        {canOperate && dream !== null ? (
          <p className="mt-1 px-2.5 text-2xs text-muted-foreground">
            <InlineButton
              tone="muted"
              disabled={busyId !== null}
              onClick={() => void withBusy("dream", () => save({ environmentId, input: dream }))}
            >
              <T>Turn on nightly dream</T>
            </InlineButton>{" "}
            <T>
              A read-only nightly review of recent chats that proposes memory updates when enough
              changed.
            </T>
          </p>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
