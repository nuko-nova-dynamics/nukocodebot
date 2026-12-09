import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  NUKO_BOT_GOAL_TEXT_MAX_CHARS,
  type NukoBotChainUpdate,
  type NukoBotGoal,
  type NukoBotGoalPriority,
  nukoBotGoalsInOrder,
  nukoIsBot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  CircleIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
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
import { toastManager } from "~/components/ui/toast";
import { useNowMinute } from "~/hooks/useNowMinute";
import { m } from "~/i18n/messages";
import { cn, randomUUID } from "~/lib/utils";
import { botFilesEnvironment } from "~/state/botFiles";
import { useQuietThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

const localDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** A due day in the host's regional format, with the year only when it is not this year. */
const dueLabel = (due: string, today: string) =>
  new Date(`${due}T00:00:00`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(due.slice(0, 4) === today.slice(0, 4) ? {} : { year: "numeric" }),
  });

function usePriorityLabel() {
  const gt = useGT();
  return (priority: NukoBotGoalPriority) =>
    priority === "high"
      ? gt({ context: "goal priority" })`High`
      : priority === "low"
        ? gt({ context: "goal priority" })`Low`
        : gt({ context: "goal priority" })`Normal`;
}

function IconAction(props: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <SharedTooltipTrigger
      render={
        <ThreadDetailsControl
          size="icon-xs"
          variant="ghost"
          part="icon"
          aria-label={props.label}
          onClick={props.onClick}
        >
          {props.children}
        </ThreadDetailsControl>
      }
      label={props.label}
    />
  );
}

function GoalRow(props: {
  goal: NukoBotGoal;
  today: string;
  canWrite: boolean;
  save: (update: NukoBotChainUpdate) => Promise<boolean>;
}) {
  const gt = useGT();
  const priorityLabel = usePriorityLabel();
  const [detailOpen, setDetailOpen] = useState(false);
  const [rowElement, setRowElement] = useState<HTMLLIElement | null>(null);
  const { goal } = props;
  const open = goal.state === "open";
  const overdue = open && goal.due !== undefined && goal.due < props.today;
  const blocked = open && goal.waitingOn !== undefined;

  const change = (state: NukoBotGoal["state"]) =>
    void props
      .save({ changeGoal: { id: goal.id, state, changedAt: new Date().toISOString() } })
      .then((saved) => {
        if (saved) setDetailOpen(false);
      });

  const clearBlocker = () => {
    if (goal.waitingOn === undefined) return;
    void props.save({
      changeGoal: {
        id: goal.id,
        waitingOn: null,
        expectedWaitingOn: goal.waitingOn,
        expectedRevision: goal.revision ?? 0,
        changedAt: new Date().toISOString(),
      },
    });
  };

  const remove = () =>
    void props.save({ removeGoal: goal.id }).then((saved) => {
      if (saved) setDetailOpen(false);
    });

  // Compact row shows only high-signal cues; full metadata lives in the detail popover.
  const compactMeta = [
    open && goal.due !== undefined
      ? overdue
        ? gt`Overdue since ${{ date: dueLabel(goal.due, props.today) }}`
        : gt`Due ${{ date: dueLabel(goal.due, props.today) }}`
      : null,
    blocked
      ? gt({ context: "goal status" })`Blocked`
      : open && goal.cadence === "active"
        ? gt({ context: "goal cadence" })`Active`
        : open && goal.cadence === "heartbeat"
          ? gt({ context: "goal cadence" })`Heartbeat`
          : null,
    !open
      ? goal.state === "done"
        ? gt({ context: "goal state" })`Done`
        : gt({ context: "goal state" })`Dropped`
      : null,
  ].filter((part): part is string => part !== null);

  const fullMeta = [
    open
      ? priorityLabel(goal.priority)
      : goal.state === "done"
        ? gt({ context: "goal state" })`Done`
        : gt({ context: "goal state" })`Dropped`,
    open && goal.cadence === "active"
      ? gt({ context: "goal cadence" })`Active`
      : open && goal.cadence === "heartbeat"
        ? gt({ context: "goal cadence" })`Heartbeat`
        : null,
    goal.setBy === "julio"
      ? gt({ context: "who set a Bot's goal" })`Set by you`
      : gt({ context: "who set a Bot's goal" })`Set by the Bot`,
  ].filter((part): part is string => part !== null);

  const highlightSubtitle = overdue || blocked;

  return (
    <li
      ref={setRowElement}
      className="flex items-center transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.055] has-[[data-popup-open]]:bg-black/[0.045] dark:has-[[data-popup-open]]:bg-white/[0.07]"
    >
      {props.canWrite ? (
        <SharedTooltipTrigger
          label={open ? gt`Mark done` : gt`Reopen`}
          render={
            <button
              type="button"
              aria-label={open ? gt`Mark done` : gt`Reopen`}
              onClick={() => change(open ? "done" : "open")}
              className="flex size-8 shrink-0 cursor-pointer items-center justify-center pl-1.5 text-muted-foreground/80 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {open ? (
                <CircleIcon
                  className={cn("size-4", (overdue || goal.priority === "high") && "text-warning")}
                />
              ) : (
                <CheckCircle2Icon className="size-4 text-muted-foreground/70" />
              )}
            </button>
          }
        />
      ) : (
        <span className="flex size-8 shrink-0 items-center justify-center pl-1.5 text-muted-foreground/80">
          {open ? (
            <CircleIcon
              className={cn("size-4", (overdue || goal.priority === "high") && "text-warning")}
            />
          ) : (
            <CheckCircle2Icon className="size-4 text-muted-foreground/70" />
          )}
        </span>
      )}
      <Popover open={detailOpen} onOpenChange={setDetailOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-2 pr-2.5 pl-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className={cn(
                "truncate text-xs leading-snug",
                open ? "font-medium text-foreground/90" : "text-muted-foreground line-through",
              )}
            >
              {goal.text}
            </span>
            {compactMeta.length > 0 || !open ? (
              <span
                className={cn(
                  "truncate text-2xs leading-tight",
                  highlightSubtitle ? "text-warning" : "text-muted-foreground",
                )}
              >
                {compactMeta.join(" · ")}
                {open ? null : (
                  <>
                    {" · "}
                    <RelativeTime timestamp={goal.changedAt} />
                  </>
                )}
              </span>
            ) : null}
          </span>
          {blocked ? (
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
          ) : null}
        </PopoverTrigger>
        <PopoverPopup
          anchor={rowElement}
          side="left"
          align="start"
          sideOffset={20}
          width="md"
          padding="none"
          data-nuko-popover=""
        >
          <div className="flex flex-col">
            <div className="flex items-start justify-between gap-2 px-4 pt-3.5 pb-2.5">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <PopoverTitle className="break-words">
                  <span className={cn(!open && "text-muted-foreground line-through")}>
                    {goal.text}
                  </span>
                </PopoverTitle>
                <p className="text-2xs text-muted-foreground">
                  {fullMeta.join(" · ")}
                  {open ? null : (
                    <>
                      {" · "}
                      <RelativeTime timestamp={goal.changedAt} />
                    </>
                  )}
                </p>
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

            {goal.due !== undefined ||
            (open && goal.waitingOn !== undefined) ||
            goal.criteria !== undefined ||
            goal.verifyCommand !== undefined ? (
              <div className="flex flex-col gap-3 px-4 pb-3.5">
                {goal.due !== undefined ? (
                  <div className="flex flex-col gap-0.5">
                    <span className="text-2xs text-muted-foreground">
                      <T>Due date</T>
                    </span>
                    <span
                      className={cn(
                        "text-xs font-medium",
                        overdue ? "text-warning" : "text-foreground/90",
                      )}
                    >
                      {overdue
                        ? gt`Overdue since ${{ date: dueLabel(goal.due, props.today) }}`
                        : dueLabel(goal.due, props.today)}
                    </span>
                  </div>
                ) : null}

                {open && goal.waitingOn !== undefined ? (
                  <div className="flex flex-col gap-1.5 rounded-lg border border-warning/30 bg-warning-surface px-2.5 py-2">
                    <span className="text-2xs font-medium text-warning-foreground">
                      {gt`Waiting on ${{ blocker: goal.waitingOn }}`}
                    </span>
                    {props.canWrite ? (
                      <div>
                        <Button size="xs" variant="outline" onClick={clearBlocker}>
                          <PlayIcon className="size-3" />
                          {gt`Clear blocker`}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {goal.criteria !== undefined ? (
                  <div className="flex flex-col gap-0.5">
                    <span className="text-2xs text-muted-foreground">
                      <T>Criteria</T>
                    </span>
                    <p className="text-xs leading-relaxed break-words text-foreground/85">
                      {goal.criteria}
                    </p>
                  </div>
                ) : null}

                {goal.verifyCommand !== undefined ? (
                  <div className="flex flex-col gap-1">
                    <span className="text-2xs text-muted-foreground">
                      <T>Verify</T>
                    </span>
                    <code className="rounded-lg border border-border/50 bg-foreground/[0.03] px-2.5 py-1.5 font-mono text-2xs break-words text-foreground/85">
                      {goal.verifyCommand}
                    </code>
                  </div>
                ) : null}
              </div>
            ) : null}

            {props.canWrite ? (
              <div className="flex items-center justify-between gap-2 border-t border-border/45 px-4 py-2.5">
                <Button size="xs" variant="ghost-destructive" onClick={remove}>
                  <Trash2Icon className="size-3.5" />
                  {gt`Remove goal`}
                </Button>
                {open ? (
                  <Button size="xs" variant="outline" onClick={() => change("done")}>
                    <CheckIcon className="size-3.5" />
                    {gt`Mark done`}
                  </Button>
                ) : (
                  <Button size="xs" variant="outline" onClick={() => change("open")}>
                    <RotateCcwIcon className="size-3.5" />
                    {gt`Reopen`}
                  </Button>
                )}
              </div>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>
    </li>
  );
}

/** The draft stays until `onAdd` resolves true, so a goal the server refuses is not lost. */
function AddGoalForm(props: {
  onAdd: (goal: NukoBotGoal) => Promise<boolean>;
  onDone: () => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const priorityLabel = usePriorityLabel();
  const [text, setText] = useState("");
  const [priority, setPriority] = useState<NukoBotGoalPriority>("normal");
  const [due, setDue] = useState("");
  const [saving, setSaving] = useState(false);
  const submit = () => {
    const trimmed = text.trim();
    if (trimmed === "" || saving) return;
    const at = new Date().toISOString();
    setSaving(true);
    void props
      .onAdd({
        id: randomUUID().slice(0, 8),
        text: trimmed,
        priority,
        ...(due === "" ? {} : { due }),
        state: "open",
        setBy: "julio",
        createdAt: at,
        changedAt: at,
      })
      .then((saved) => {
        setSaving(false);
        if (saved) props.onDone();
      });
  };
  return (
    <form
      className="mb-2 flex flex-col gap-2 rounded-xl border border-border/50 bg-foreground/[0.025] p-2.5 dark:bg-white/[0.03]"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Input
        autoFocus
        size="sm"
        value={text}
        maxLength={NUKO_BOT_GOAL_TEXT_MAX_CHARS}
        placeholder={gt`Such as Keep the release notes current`}
        aria-label={gt`Goal`}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") props.onCancel();
        }}
      />
      <div className="flex items-center gap-2">
        <Select
          value={priority}
          onValueChange={(value) => setPriority((value as NukoBotGoalPriority | null) ?? "normal")}
        >
          <SelectTrigger aria-label={gt`Priority`} size="compact" className="w-auto min-w-0">
            <SelectValue>{priorityLabel(priority)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            {(["high", "normal", "low"] as const).map((value) => (
              <SelectItem key={value} value={value}>
                {priorityLabel(value)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Input
          size="compact"
          type="date"
          nativeInput
          value={due}
          aria-label={gt`Due date`}
          className="w-auto min-w-0 flex-1"
          onChange={(event) => setDue(event.target.value)}
        />
      </div>
      <div className="flex justify-end gap-1.5">
        <Button size="xs" variant="ghost" type="button" onClick={props.onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" type="submit" disabled={text.trim() === "" || saving}>
          <T>Add goal</T>
        </Button>
      </div>
    </form>
  );
}

/**
 * A Bot's standing goals: compact scannable rows by default, with full criteria, verification
 * command, blocker controls and actions in an anchored detail popover.
 */
export function NukoBotGoals(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const bot = useQuietThreadShell(props.threadRef);
  const canWrite = useAtomValue(
    botFilesEnvironment.writeNote.permissionAtom(props.threadRef.environmentId),
  );
  const setChain = useOrchestrationCommand(threadEnvironment.setNukoBotChain, {
    reportFailure: false,
  });
  const [adding, setAdding] = useState(false);
  const [settledOpen, setSettledOpen] = useState(false);
  const minute = useNowMinute();
  if (!nukoIsBot(bot)) return null;
  const goals = nukoBotGoalsInOrder(bot.botConfig.goals);
  const open = goals.filter((goal) => goal.state === "open");
  const settled = goals.filter((goal) => goal.state !== "open");
  const today = localDay(new Date(Date.parse(`${minute}:00Z`)));

  /** Resolves true once the server took the change. */
  const save = (nukoBotChain: NukoBotChainUpdate) =>
    setChain({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, nukoBotChain },
    }).then((result) => {
      if (result._tag !== "Failure") return true;
      if (isAtomCommandInterrupted(result)) return false;
      toastManager.add({
        type: "error",
        title: gt`Failed to update Bot`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
      });
      return false;
    });

  return (
    <ThreadDetailsSection
      headingId="bot-board-goals"
      title={gt`Goals`}
      separated={false}
      actions={
        canWrite && !adding ? (
          <IconAction label={gt`Add a goal`} onClick={() => setAdding(true)}>
            <PlusIcon className="size-3.5" />
          </IconAction>
        ) : null
      }
    >
      <div className="px-0.5">
        {adding ? (
          <AddGoalForm
            onCancel={() => setAdding(false)}
            onDone={() => setAdding(false)}
            onAdd={(goal) => save({ addGoal: goal })}
          />
        ) : null}
        {open.length === 0 && !adding ? (
          <p className="rounded-xl border border-border/45 bg-foreground/[0.02] px-3 py-2.5 text-xs text-muted-foreground dark:bg-white/[0.025]">
            <T>Lasting aims this Bot works toward until each is met.</T>
          </p>
        ) : null}
        {open.length === 0 ? null : (
          <ul
            aria-label={gt`Goals`}
            className="m-0 list-none divide-y divide-border/35 overflow-hidden rounded-xl border border-border/45 bg-foreground/[0.025] p-0 dark:bg-white/[0.03]"
          >
            {open.map((goal) => (
              <GoalRow key={goal.id} goal={goal} today={today} canWrite={canWrite} save={save} />
            ))}
          </ul>
        )}
        {settled.length === 0 ? null : (
          <div className="mt-1.5">
            <button
              type="button"
              aria-expanded={settledOpen}
              onClick={() => setSettledOpen(!settledOpen)}
              className="flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 text-2xs font-medium text-muted-foreground outline-none transition-colors hover:bg-black/[0.035] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.055]"
            >
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 transition-transform",
                  !settledOpen && "-rotate-90",
                )}
              />
              <span className="min-w-0 flex-1 truncate text-left">{gt`Done or dropped`}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground/80">
                {settled.length}
              </span>
            </button>
            {settledOpen ? (
              <ul
                aria-label={gt`Done or dropped`}
                className="mt-1 m-0 list-none divide-y divide-border/35 overflow-hidden rounded-xl border border-border/45 bg-foreground/[0.02] p-0 dark:bg-white/[0.025]"
              >
                {settled.map((goal) => (
                  <GoalRow
                    key={goal.id}
                    goal={goal}
                    today={today}
                    canWrite={canWrite}
                    save={save}
                  />
                ))}
              </ul>
            ) : null}
          </div>
        )}
      </div>
    </ThreadDetailsSection>
  );
}
