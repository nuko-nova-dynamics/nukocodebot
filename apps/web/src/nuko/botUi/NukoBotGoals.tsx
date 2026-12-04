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
import { CheckIcon, CircleIcon, PlayIcon, PlusIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "~/components/chat/threadDetailsPanelStyles";
import { RelativeTime } from "~/components/RelativeTime";
import { useNowMinute } from "~/hooks/useNowMinute";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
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
  const { goal } = props;
  const open = goal.state === "open";
  const change = (state: NukoBotGoal["state"]) =>
    void props.save({ changeGoal: { id: goal.id, state, changedAt: new Date().toISOString() } });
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
  const overdue = open && goal.due !== undefined && goal.due < props.today;
  const details = [
    open
      ? goal.priority === "normal"
        ? null
        : priorityLabel(goal.priority)
      : goal.state === "done"
        ? gt({ context: "goal state" })`Done`
        : gt({ context: "goal state" })`Dropped`,
    open && goal.cadence === "active"
      ? gt({ context: "goal cadence" })`Active`
      : open && goal.cadence === "heartbeat"
        ? gt({ context: "goal cadence" })`Heartbeat`
        : null,
    open && goal.due !== undefined
      ? overdue
        ? gt`Overdue since ${{ date: dueLabel(goal.due, props.today) }}`
        : gt`Due ${{ date: dueLabel(goal.due, props.today) }}`
      : null,
    goal.setBy === "julio"
      ? gt({ context: "who set a Bot's goal" })`Set by you`
      : gt({ context: "who set a Bot's goal" })`Set by the Bot`,
  ].filter((part) => part !== null);
  return (
    <li
      className={cn(
        "flex items-start gap-1.5 rounded-lg py-1.5",
        THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
      )}
    >
      {open ? (
        <CircleIcon
          className={cn(
            THREAD_DETAILS_PANEL_ICON_CLASS,
            "mt-0.5",
            goal.priority === "high" && "text-warning",
          )}
        />
      ) : (
        <CheckIcon className={cn(THREAD_DETAILS_PANEL_ICON_CLASS, "mt-0.5")} />
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <span
          className={cn(
            "text-sm break-words",
            open ? "font-medium text-foreground/80" : "text-muted-foreground line-through",
          )}
        >
          {goal.text}
        </span>
        <span className={cn("text-2xs", overdue ? "text-warning" : "text-muted-foreground")}>
          {details.join(" · ")}
          {open ? null : (
            <>
              {" · "}
              <RelativeTime timestamp={goal.changedAt} />
            </>
          )}
        </span>
        {open && goal.waitingOn !== undefined ? (
          <span className="text-2xs break-words text-warning">
            {gt`Waiting on ${{ blocker: goal.waitingOn }}`}
          </span>
        ) : null}
        {goal.criteria !== undefined ? (
          <span className="text-2xs break-words text-muted-foreground">
            {gt`Criteria: ${{ criteria: goal.criteria }}`}
          </span>
        ) : null}
        {goal.verifyCommand !== undefined ? (
          <span className="font-mono text-2xs break-all text-muted-foreground">
            {gt`Verify: ${{ command: goal.verifyCommand }}`}
          </span>
        ) : null}
      </div>
      {props.canWrite ? (
        <div className="flex shrink-0 items-center">
          {open && goal.waitingOn !== undefined ? (
            <IconAction label={gt`Clear blocker`} onClick={clearBlocker}>
              <PlayIcon className="size-3.5" />
            </IconAction>
          ) : null}
          {open ? (
            <IconAction label={gt`Mark done`} onClick={() => change("done")}>
              <CheckIcon className="size-3.5" />
            </IconAction>
          ) : (
            <IconAction label={gt`Reopen`} onClick={() => change("open")}>
              <RotateCcwIcon className="size-3.5" />
            </IconAction>
          )}
          <IconAction
            label={gt`Remove goal`}
            onClick={() => void props.save({ removeGoal: goal.id })}
          >
            <XIcon className="size-3.5" />
          </IconAction>
        </div>
      ) : null}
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
      className="flex flex-col gap-2 px-2.5 pb-2"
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
 * A Bot's standing goals: what it works toward until each is met. Julio adds, completes, reopens
 * and removes them here; the Bot changes its own with t3_bot_goals_update.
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
      actions={
        canWrite && !adding ? (
          <IconAction label={gt`Add a goal`} onClick={() => setAdding(true)}>
            <PlusIcon className="size-3.5" />
          </IconAction>
        ) : null
      }
    >
      {adding ? (
        <AddGoalForm
          onCancel={() => setAdding(false)}
          onDone={() => setAdding(false)}
          onAdd={(goal) => save({ addGoal: goal })}
        />
      ) : null}
      {open.length === 0 && !adding ? (
        <p className="px-2.5 text-xs text-muted-foreground">
          <T>Lasting aims this Bot works toward until each is met.</T>
        </p>
      ) : null}
      {open.length === 0 ? null : (
        <ul aria-label={gt`Goals`} className="m-0 list-none p-0">
          {open.map((goal) => (
            <GoalRow key={goal.id} goal={goal} today={today} canWrite={canWrite} save={save} />
          ))}
        </ul>
      )}
      {settled.length === 0 ? null : (
        <>
          <h4 className="px-2.5 pt-2 pb-1 text-xs font-medium text-muted-foreground">
            {gt`Done or dropped`}
          </h4>
          <ul aria-label={gt`Done or dropped`} className="m-0 list-none p-0">
            {settled.map((goal) => (
              <GoalRow key={goal.id} goal={goal} today={today} canWrite={canWrite} save={save} />
            ))}
          </ul>
        </>
      )}
    </ThreadDetailsSection>
  );
}
