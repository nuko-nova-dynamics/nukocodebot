import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  heartbeatSaveInput,
  NEW_ROUTINE_DRAFT,
  routineLastSkip,
  routineRunStatus,
  type RoutineRunStatus,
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
import { CalendarClockIcon, CopyIcon, PencilIcon, PlayIcon, PlusIcon } from "lucide-react";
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
import { useProjects } from "~/state/entities";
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
import { routineEnvironment } from "./state";

type Editing = { readonly kind: "new" } | { readonly kind: "edit"; readonly routine: Routine };

const RESULT_DOT_CLASS: Record<string, string> = {
  nothing: "bg-muted-foreground/40",
  attention: "bg-warning",
  failed: "bg-destructive",
};

function useResultLabel() {
  const gt = useGT();
  return (kind: string) =>
    kind === "nothing"
      ? gt("Nothing to report")
      : kind === "attention"
        ? gt("Needs attention")
        : kind === "failed"
          ? gt("Failed", { $context: "routine run result" })
          : gt("Finished", { $context: "routine run result" });
}

const RUN_DOT_CLASS: Record<RoutineRunStatus, string> = {
  running: "bg-info",
  nothing: "bg-muted-foreground/40",
  attention: "bg-warning",
  failed: "bg-destructive",
  skipped: "bg-muted-foreground/40",
  abandoned: "bg-destructive",
  finished: "bg-muted-foreground/40",
};

function useRunStatusLabel() {
  const gt = useGT();
  const resultLabel = useResultLabel();
  return (status: RoutineRunStatus) =>
    status === "running"
      ? gt("Running", { $context: "routine run state" })
      : status === "skipped"
        ? gt("Skipped", { $context: "routine run state" })
        : status === "abandoned"
          ? gt("Did not finish", { $context: "routine run state" })
          : resultLabel(status);
}

/**
 * A routine's latest runs, newest first: when each ran, what it came to, and why a run failed,
 * was skipped or did not finish. A run with a thread opens it; the newest run shows its result.
 */
function RoutineRuns(props: {
  title: string;
  runs: ReadonlyArray<RoutineRun>;
  onOpenRun: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const statusLabel = useRunStatusLabel();
  return (
    <ol
      aria-label={gt("Recent runs of {title}", { title: props.title })}
      className="m-0 list-none p-0"
    >
      {props.runs.map((run, index) => {
        const { status, reason } = routineRunStatus(run);
        const detail =
          reason ??
          (index === 0 && (status === "attention" || status === "nothing") && run.text.trim() !== ""
            ? run.text
            : null);
        const body = (
          <>
            <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
              <span
                aria-hidden
                className={cn("size-1.5 shrink-0 rounded-full", RUN_DOT_CLASS[status])}
              />
              <span className="font-medium text-foreground/80">{statusLabel(status)}</span>
              <RelativeTime timestamp={run.startedAt} />
            </span>
            {detail === null ? null : (
              <span
                className={cn(
                  "whitespace-pre-line",
                  index === 0 ? "line-clamp-3" : "line-clamp-2",
                  reason === null ? "text-foreground/80" : "text-muted-foreground",
                )}
              >
                {detail}
              </span>
            )}
          </>
        );
        const threadId = run.threadId;
        return (
          <li key={`${run.startedAt}:${run.state}:${run.threadId ?? ""}`}>
            {threadId === null ? (
              <div className="ml-4 flex min-w-0 flex-col gap-0.5 px-1.5 py-1 text-xs">{body}</div>
            ) : (
              <button
                type="button"
                onClick={() => props.onOpenRun(threadId)}
                className="ml-4 flex w-[calc(100%-1rem)] min-w-0 flex-col gap-0.5 rounded-md px-1.5 py-1 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                aria-label={gt("Open the run of {title}", { title: props.title })}
              >
                {body}
              </button>
            )}
          </li>
        );
      })}
    </ol>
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
  onOpenRun: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const resultLabel = useResultLabel();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { copyToClipboard } = useCopyToClipboard();
  const { task, lastResult, pendingChange, disabledReason, activeRunThreadId } = props.routine;
  const skip = routineLastSkip(props.routine);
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
  // Servers before run history send none; they still show the last result alone.
  const runs = props.routine.recentRuns;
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
                aria-label={gt("Copy the webhook URL of {title}", { title: task.title })}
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
                aria-label={gt("Run {title} now", { title: task.title })}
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
              aria-label={gt("Edit {title}", { title: task.title })}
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
            task.enabled
              ? gt("Pause {title}", { title: task.title })
              : gt("Resume {title}", { title: task.title })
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
      {task.schedule.type === "webhook" && !props.routine.fastApproved ? (
        <p className="pl-5.5 text-2xs text-muted-foreground">
          <T>Starts at most once an hour.</T>
        </p>
      ) : null}
      <p className="truncate pl-5.5 text-2xs text-muted-foreground">
        {activeRunThreadId !== null ? (
          <InlineButton
            tone="muted"
            aria-label={gt("Open the run of {title} in progress", { title: task.title })}
            onClick={() => props.onOpenRun(activeRunThreadId)}
          >
            <T>Running now</T>
          </InlineButton>
        ) : task.lastRunStatus === "running" ? (
          <T>Running now</T>
        ) : task.lastRunAt === null ? (
          <T>Not run yet</T>
        ) : (
          <T>
            Last run <RelativeTime timestamp={task.lastRunAt} />
          </T>
        )}
      </p>
      {skip === null || runs !== undefined ? null : (
        <p className="pl-5.5 text-2xs text-muted-foreground">
          <T>
            Skipped <RelativeTime timestamp={skip.at} />: <Var>{skip.reason}</Var>
          </T>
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
      {runs !== undefined && runs.length > 0 ? (
        <RoutineRuns title={task.title} runs={runs} onOpenRun={props.onOpenRun} />
      ) : startFailed || lastResult === null ? null : (
        <button
          type="button"
          onClick={() => props.onOpenRun(lastResult.threadId)}
          className="ml-4 flex min-w-0 flex-col gap-0.5 rounded-md px-1.5 py-1 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          aria-label={gt("Open the last run of {title}", { title: task.title })}
        >
          <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
            <span
              aria-hidden
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                RESULT_DOT_CLASS[lastResult.kind] ?? "bg-muted-foreground/40",
              )}
            />
            {resultLabel(lastResult.kind)}
          </span>
          {lastResult.text === "" ? null : (
            <span className="line-clamp-3 whitespace-pre-line text-foreground/80">
              {lastResult.text}
            </span>
          )}
        </button>
      )}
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
      ? gt("Every few hours")
      : kind === "minutes"
        ? gt("Every few minutes")
        : kind === "daily"
          ? gt("Every day at a time")
          : kind === "once"
            ? gt("Once")
            : gt("On webhook");
  const projectLabel = (id: string) =>
    id === ""
      ? gt("No project")
      : (namedProjects.find((project) => project.id === id)?.title ?? id);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (title.trim() === "" || prompt.trim() === "") {
      setError(gt("A routine needs a name and a job."));
      return;
    }
    const scheduled = scheduleFromTrigger(trigger, new Date());
    if ("error" in scheduled) {
      setError(
        scheduled.error === "every"
          ? gt("Enter a whole number of 1 or more.")
          : scheduled.error === "timeOfDay"
            ? gt("Enter a time as HH:MM.")
            : gt("Pick a time in the future."),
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
              placeholder={gt("Check the PR queue")}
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
              placeholder={gt("What each run does, as a complete task for a fresh thread.")}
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
                  <SelectTrigger size="sm" aria-label={gt("When it runs")}>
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
                      trigger.kind === "hours" ? gt("Number of hours") : gt("Number of minutes")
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
                  aria-label={gt("Time of day")}
                  value={trigger.timeOfDay}
                  onChange={(event) => setTrigger({ ...trigger, timeOfDay: event.target.value })}
                />
              ) : trigger.kind === "once" ? (
                <Input
                  className="w-56"
                  size="sm"
                  type="datetime-local"
                  aria-label={gt("Date and time")}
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
                <SelectTrigger size="sm" aria-label={gt("Project")}>
                  <SelectValue>{projectLabel(projectId)}</SelectValue>
                </SelectTrigger>
              </div>
              <SelectPopup>
                <SelectItem value="">{gt("No project")}</SelectItem>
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
      title={gt("Routines")}
      actions={
        canOperate ? (
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt("New routine")}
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
          <ul aria-label={gt("Routines")} className="m-0 list-none p-0">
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
                onDecide={(approve) =>
                  void withBusy(routine.task.id, () =>
                    decide({ environmentId, input: { id: routine.task.id, approve } }),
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
      </div>
    </ThreadDetailsSection>
  );
}
