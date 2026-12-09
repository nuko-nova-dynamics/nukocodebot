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
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";

import { ScheduledRelativeLabel } from "~/components/settings/ScheduledRelativeLabel";
import { scheduleLabel } from "~/components/settings/scheduledTasksSettings.logic";
import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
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
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "~/components/ui/popover";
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
import { nukoConsumeRoutineFocus, useNukoRoutineFocus } from "../botUi/botPanelFocus";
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
            view.attention ? "text-warning-foreground" : "text-foreground/85",
          )}
        >
          {routineRunLabel(view.status, m)}
        </span>
        <RelativeTime timestamp={run.startedAt} />
      </span>
      {view.summary === null ? null : (
        <span
          className={cn(
            "line-clamp-2 text-xs leading-snug",
            props.latest ? "text-foreground/80" : "text-muted-foreground",
          )}
        >
          {view.summary}
        </span>
      )}
      <span className="sr-only">{help}</span>
    </>
  );
  const threadId = run.threadId;
  const entryClass =
    "flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left text-xs";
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
              "cursor-pointer outline-none transition-colors hover:bg-black/[0.045] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.06]",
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
    <div className="flex min-w-0 flex-col gap-1">
      <div className="rounded-lg border border-border/45 bg-foreground/[0.025] p-0.5 dark:bg-white/[0.025]">
        <RoutineRunEntry run={lead.run} view={lead.view} latest onOpenRun={props.onOpenRun} />
      </div>
      {older.length === 0 ? null : (
        <>
          <button
            type="button"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen(!historyOpen)}
            className="flex w-fit cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
              className="m-0 ml-1.5 flex max-h-40 list-none flex-col gap-0.5 overflow-y-auto border-l border-border/60 p-0 pl-1.5"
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
  /** A line in the Bot's chat asked the panel to show this routine; timestamp bumps each click. */
  focusedAt: number | null;
  onEdit: () => void;
  onToggle: (enabled: boolean) => void;
  onRun: () => void;
  onDecide: (approve: boolean) => void;
  onUseBotModel: () => void;
  onBotServers: (allowed: boolean) => void;
  onPauseWhenAway: (pauseWhenAway: boolean) => void;
  onOpenRun: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { copyToClipboard } = useCopyToClipboard();
  const [detailOpen, setDetailOpen] = useState(false);
  const [openedFocusAt, setOpenedFocusAt] = useState<number | null>(null);
  const [promptOpen, setPromptOpen] = useState(false);
  const [rowElement, setRowElement] = useState<HTMLLIElement | null>(null);
  if (props.focusedAt !== null && props.focusedAt !== openedFocusAt) {
    setOpenedFocusAt(props.focusedAt);
    setDetailOpen(true);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM row into view and consumes the external one-shot focus store once mounted
  useEffect(() => {
    if (props.focusedAt === null || rowElement === null) return;
    rowElement.scrollIntoView({ block: "nearest" });
    nukoConsumeRoutineFocus(props.focusedAt);
  }, [props.focusedAt, rowElement]);
  const focused = props.focusedAt !== null || (detailOpen && openedFocusAt !== null);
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
  const { lead } = routinePanelRuns(runs, waitingThreadId);
  const running = activeRunThreadId !== null || task.lastRunStatus === "running";
  const waitingForYou = waitingThreadId !== null || lead?.view.status === "needsYou";
  const blockedByPolicy = task.blockedByPolicy !== undefined;
  const needsAttention =
    pendingChange !== null ||
    waitingForYou ||
    startFailed ||
    lead?.view.attention === true ||
    (blockedByPolicy && task.enabled && !retired);

  const scheduleText = scheduleLabel(
    task.schedule,
    timestampFormat,
    props.timeZone,
    task.nextRunAt,
    m,
  );
  const pausedWhileAway = props.routine.pausedWhileAway === true;
  const statusText = retired
    ? gt({ context: "routine state" })`Off`
    : props.routine.pausedWithBot
      ? gt`Paused while its Bot is archived`
      : pausedWhileAway
        ? gt`Paused while away`
        : !task.enabled
          ? gt({ context: "routine state" })`Paused`
          : blockedByPolicy
            ? task.blockedByPolicy
            : gt({ context: "routine state" })`Active`;
  const compactSubtitle =
    pendingChange !== null
      ? gt`Waiting for your OK`
      : waitingForYou
        ? routineRunLabel("needsYou", m)
        : blockedByPolicy
          ? task.blockedByPolicy
          : retired || props.routine.pausedWithBot || pausedWhileAway || !task.enabled
            ? statusText
            : scheduleText;

  return (
    <li
      ref={setRowElement}
      data-focused={focused ? "" : undefined}
      className="flex items-center transition-colors hover:bg-black/[0.035] data-focused:bg-accent/50 dark:hover:bg-white/[0.055] has-[[data-popup-open]]:bg-black/[0.045] dark:has-[[data-popup-open]]:bg-white/[0.07]"
    >
      <Popover
        open={detailOpen}
        onOpenChange={(open) => {
          setDetailOpen(open);
          if (!open) {
            setPromptOpen(false);
            setOpenedFocusAt(null);
          }
        }}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 py-2 pr-2 pl-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <span className="relative flex size-5 shrink-0 items-center justify-center text-muted-foreground/80">
            <CalendarClockIcon className="size-4" />
            {needsAttention ? (
              <span
                aria-hidden
                className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-warning ring-2 ring-popover"
              />
            ) : running ? (
              <span
                aria-hidden
                className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-info ring-2 ring-popover"
              />
            ) : null}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-xs leading-snug font-medium text-foreground/90">
              {task.title}
            </span>
            <span
              className={cn(
                "truncate text-2xs leading-tight",
                pendingChange !== null || waitingForYou || blockedByPolicy || pausedWhileAway
                  ? "text-warning"
                  : "text-muted-foreground",
              )}
            >
              {compactSubtitle}
            </span>
          </span>
        </PopoverTrigger>
        <PopoverPopup
          anchor={rowElement}
          side="left"
          align="start"
          sideOffset={20}
          width="md"
          padding="none"
        >
          <div className="flex flex-col">
            <div className="flex items-start justify-between gap-2 px-4 pt-3.5 pb-2.5">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <PopoverTitle className="break-words">{task.title}</PopoverTitle>
                <p
                  className={cn(
                    "text-2xs break-words",
                    blockedByPolicy && task.enabled && !retired && !props.routine.pausedWithBot
                      ? "text-warning"
                      : "text-muted-foreground",
                  )}
                >
                  {statusText}
                </p>
                {blockedByPolicy && (!task.enabled || retired || props.routine.pausedWithBot) ? (
                  <p className="text-2xs break-words text-warning">{task.blockedByPolicy}</p>
                ) : null}
              </div>
              <PopoverClose
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Close`}
                    className="-mt-1 -mr-1.5 shrink-0"
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                }
              />
            </div>

            <div className="flex flex-col gap-3 px-4 pb-3.5">
              {pendingChange === null ? null : (
                <RoutinePendingChangeBlock
                  environmentId={props.environmentId}
                  change={pendingChange}
                  timeZone={props.timeZone}
                  disabled={!props.canOperate || props.busy}
                  onDecide={props.onDecide}
                />
              )}

              <div className="flex flex-col gap-0.5">
                <span className="text-2xs text-muted-foreground">
                  <T>Runs</T>
                </span>
                <span className="text-xs font-medium text-foreground/90">{scheduleText}</span>
                <RoutineRateLine
                  routine={props.routine}
                  className="text-2xs text-muted-foreground"
                />
              </div>

              {task.enabled && !retired && task.nextRunAt !== null ? (
                <div className="flex flex-col gap-0.5">
                  <span className="text-2xs text-muted-foreground">
                    <T>Next run</T>
                  </span>
                  <span className="text-xs font-medium text-foreground/90">
                    <ScheduledRelativeLabel value={task.nextRunAt} />
                  </span>
                </div>
              ) : null}

              {webhookUrl === null ? null : (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/45 bg-foreground/[0.025] px-2.5 py-1.5 dark:bg-white/[0.025]">
                  <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
                    {webhookUrl}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={gt`Copy the webhook URL of ${{ title: task.title }}`}
                    onClick={() => copyToClipboard(webhookUrl, undefined)}
                  >
                    <CopyIcon className="size-3" />
                    <T>Copy</T>
                  </Button>
                </div>
              )}

              <div className="flex flex-col gap-1">
                <span className="text-2xs text-muted-foreground">
                  <T>Instructions</T>
                </span>
                <div className="rounded-lg border border-border/45 bg-foreground/[0.025] dark:bg-white/[0.03]">
                  <button
                    type="button"
                    aria-expanded={promptOpen}
                    onClick={() => setPromptOpen(!promptOpen)}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <span
                      className={cn(
                        "min-w-0 flex-1 text-xs leading-relaxed text-foreground/85",
                        promptOpen ? "max-h-40 overflow-y-auto whitespace-pre-wrap" : "truncate",
                      )}
                    >
                      {task.prompt}
                    </span>
                    <ChevronDownIcon
                      aria-hidden
                      className={cn(
                        "size-3.5 shrink-0 self-start text-muted-foreground transition-transform mt-0.5",
                        promptOpen && "rotate-180",
                      )}
                    />
                  </button>
                </div>
              </div>

              {retired ? (
                <p className="text-2xs text-muted-foreground">
                  <T>
                    Turned off for good: <Var>{disabledReason}</Var>
                  </T>
                </p>
              ) : null}

              {pausedWhileAway ? (
                <p className="rounded-lg border border-warning/35 bg-warning-surface/35 px-2.5 py-2 text-2xs leading-snug text-foreground/90">
                  <T>
                    Paused automatically while you were away to avoid wasted spend. Turn it back on
                    whenever you're ready.
                  </T>
                </p>
              ) : null}

              {props.routine.pauseWhenAway !== undefined && !retired ? (
                <label className="flex items-start gap-2 text-2xs text-muted-foreground">
                  <Switch
                    size="sm"
                    checked={props.routine.pauseWhenAway}
                    disabled={!props.canOperate || props.busy}
                    onCheckedChange={props.onPauseWhenAway}
                  />
                  <span className="leading-snug">
                    <T>
                      Pause automatically while you're away. Keep off for urgent alerts, mail
                      watchers, heartbeats, and nightly catch-up.
                    </T>
                  </span>
                </label>
              ) : null}

              {props.routine.botServers !== undefined ? (
                <label className="flex items-start gap-2 text-2xs text-muted-foreground">
                  <Switch
                    size="sm"
                    checked={props.routine.botServers}
                    disabled={!props.canOperate || props.busy || retired}
                    onCheckedChange={props.onBotServers}
                  />
                  <span className="leading-snug">
                    <T>
                      Use the Bot's servers and secrets. Off by default: outside events start these
                      runs.
                    </T>
                  </span>
                </label>
              ) : null}

              {props.routine.ownModel === true ? (
                <p className="text-2xs text-muted-foreground">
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

              {startFailed ? (
                <p className="text-2xs text-destructive">
                  <T>
                    Could not start: <Var>{task.lastRunError}</Var>
                  </T>
                </p>
              ) : null}

              {runs.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <span className="text-2xs text-muted-foreground">
                    <T>Recent runs</T>
                  </span>
                  <RoutineRuns
                    title={task.title}
                    runs={runs}
                    waitingThreadId={waitingThreadId}
                    onOpenRun={(threadId) => {
                      setDetailOpen(false);
                      props.onOpenRun(threadId);
                    }}
                  />
                </div>
              ) : (
                <p className="text-2xs text-muted-foreground">
                  {activeRunThreadId !== null ? (
                    <InlineButton
                      tone="muted"
                      aria-label={gt`Open the run of ${{ title: task.title }} in progress`}
                      onClick={() => {
                        setDetailOpen(false);
                        props.onOpenRun(activeRunThreadId);
                      }}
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
            </div>

            {props.canOperate ? (
              <div className="flex items-center justify-between gap-2 border-t border-border/45 px-4 py-2.5">
                {task.schedule.type === "webhook" ? (
                  <span />
                ) : (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={props.busy || retired || running}
                    onClick={props.onRun}
                  >
                    <PlayIcon className="size-3" />
                    <T>Run now</T>
                  </Button>
                )}
                <div className="flex items-center gap-1.5">
                  {!retired ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={props.busy}
                      onClick={() => props.onToggle(!task.enabled)}
                    >
                      {task.enabled ? (
                        <>
                          <PauseIcon className="size-3" />
                          <T>Pause</T>
                        </>
                      ) : (
                        <>
                          <PlayIcon className="size-3" />
                          <T>Resume</T>
                        </>
                      )}
                    </Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setDetailOpen(false);
                      props.onEdit();
                    }}
                  >
                    <PencilIcon className="size-3" />
                    <T>Edit</T>
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>
      <div className="flex shrink-0 items-center pr-2.5">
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
  const [pauseWhenAway, setPauseWhenAway] = useState<boolean>(
    () =>
      routine?.pauseWhenAway ??
      (routine?.kind !== "heartbeat" && trigger.kind !== "webhook" && trigger.kind !== "once"),
  );
  const [pauseWhenAwayTouched, setPauseWhenAwayTouched] = useState(false);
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
          ...(pauseWhenAwayTouched ? { pauseWhenAway } : {}),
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
                  if (known) {
                    setTrigger({ ...trigger, kind: known });
                    if (!pauseWhenAwayTouched) {
                      const nextScheduleType =
                        known === "hours" || known === "minutes"
                          ? "interval"
                          : known === "daily"
                            ? "fixed_time"
                            : known;
                      setPauseWhenAway(
                        routine !== null && nextScheduleType === routine.task.schedule.type
                          ? (routine.pauseWhenAway ??
                              (routine.kind !== "heartbeat" &&
                                nextScheduleType !== "webhook" &&
                                nextScheduleType !== "once"))
                          : routine?.kind !== "heartbeat" &&
                              nextScheduleType !== "webhook" &&
                              nextScheduleType !== "once",
                      );
                    }
                  }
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
          <label className="flex items-start gap-2.5 rounded-lg border border-border/45 bg-foreground/[0.02] px-3 py-2 text-xs text-muted-foreground dark:bg-white/[0.025]">
            <Switch
              size="sm"
              checked={pauseWhenAway}
              onCheckedChange={(checked) => {
                setPauseWhenAwayTouched(true);
                setPauseWhenAway(checked);
              }}
            />
            <span className="flex flex-col gap-0.5 leading-snug">
              <span className="font-medium text-foreground/90">
                <T>Pause while away</T>
              </span>
              <span className="text-2xs">
                <T>
                  Pauses automatically when you have been away for 24 hours to avoid wasted spend.
                  Leave off for urgent alerts, mail watchers, heartbeats, and nightly catch-up.
                </T>
              </span>
            </span>
          </label>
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

/** A Bot's routines on its page: compact rows with a toggle, and details/history on click. */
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
  const resolveAwayPause = useAtomCommand(routineEnvironment.resolveAwayPause, {
    label: "routine away pause resolve",
  });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const routines = routinesForBot(query.data, threadId);
  const pausedWhileAwayCount = routines.filter(
    (routine) => routine.pausedWhileAway === true,
  ).length;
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
      separated={false}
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
      <div className="px-0.5">
        {pausedWhileAwayCount > 0 ? (
          <div
            role="status"
            data-nuko-away-paused-card=""
            className="mb-1.5 flex flex-col gap-2 rounded-xl border border-warning/35 bg-warning-surface/35 px-2.5 py-2 text-2xs"
          >
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-foreground">
                <T>Routines paused while you were away</T>
              </span>
              <span className="leading-snug text-muted-foreground">
                {pausedWhileAwayCount === 1 ? (
                  <T>1 routine was paused to avoid wasted spend.</T>
                ) : (
                  <T>
                    <Var>{pausedWhileAwayCount}</Var> routines were paused to avoid wasted spend.
                  </T>
                )}
              </span>
            </div>
            {canOperate ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  variant="default"
                  disabled={busyId !== null}
                  onClick={() =>
                    void withBusy("away-resume", () =>
                      resolveAwayPause({
                        environmentId,
                        input: { action: "resume", botThreadId: threadId },
                      }),
                    )
                  }
                >
                  <PlayIcon className="size-3" />
                  <T>Resume routines</T>
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busyId !== null}
                  onClick={() =>
                    void withBusy("away-keep", () =>
                      resolveAwayPause({
                        environmentId,
                        input: { action: "keep_paused", botThreadId: threadId },
                      }),
                    )
                  }
                >
                  <T>Keep paused</T>
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
        {routines.length === 0 ? (
          <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3 py-2.5 text-xs text-muted-foreground dark:bg-white/[0.025]">
            {query.error ?? (
              <T>Routines are standing jobs this Bot runs by itself, on a clock or a webhook.</T>
            )}
          </p>
        ) : (
          <ul
            aria-label={gt`Routines`}
            className="m-0 list-none divide-y divide-border/35 overflow-hidden rounded-xl border border-border/45 bg-foreground/[0.025] p-0 dark:bg-white/[0.03]"
          >
            {routines.map((routine) => (
              <RoutineRow
                key={routine.task.id}
                environmentId={environmentId}
                routine={routine}
                timeZone={query.data?.timeZone}
                canOperate={canOperate}
                busy={busyId !== null}
                focusedAt={focus?.routineId === routine.task.id ? focus.at : null}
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
                onPauseWhenAway={(pauseWhenAway) =>
                  void withBusy(routine.task.id, () =>
                    save({
                      environmentId,
                      input: { id: routine.task.id, botThreadId: threadId, pauseWhenAway },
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
        {canOperate && (heartbeat !== null || dream !== null) ? (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {heartbeat !== null ? (
              <SharedTooltipTrigger
                label={
                  <T>
                    An hourly look around this Bot's area that only speaks up when something
                    changed.
                  </T>
                }
                render={
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={busyId !== null}
                    onClick={() =>
                      void withBusy("heartbeat", () => save({ environmentId, input: heartbeat }))
                    }
                  >
                    <PlusIcon className="size-3" />
                    <T>Turn on heartbeat</T>
                  </Button>
                }
              />
            ) : null}
            {dream !== null ? (
              <SharedTooltipTrigger
                label={
                  <T>
                    A read-only nightly review of recent chats that proposes memory updates when
                    enough changed.
                  </T>
                }
                render={
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={busyId !== null}
                    onClick={() =>
                      void withBusy("dream", () => save({ environmentId, input: dream }))
                    }
                  >
                    <PlusIcon className="size-3" />
                    <T>Turn on nightly dream</T>
                  </Button>
                }
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
