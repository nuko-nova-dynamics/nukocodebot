import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildMovingNow,
  deskMovingDoing,
  type DeskMovingRow,
} from "@t3tools/client-runtime/nuko/desk";
import {
  type HomeFailure,
  homeFailures,
  type HomeFinished,
  homeFinished,
} from "@t3tools/client-runtime/nuko/home-brief";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { BotGroups } from "@t3tools/client-runtime/state/thread-grouping";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import { useNowMinute } from "~/hooks/useNowMinute";
import { newMessageId } from "~/lib/utils";
import { WorkElapsed } from "~/nuko/layout/BotsSidebarSections";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

import { DeskControls } from "./deskParts";
import { useMachineById, useOpenDeskThread } from "./useDeskQueue";

type Shell = EnvironmentThreadShell;

const SHOWN_FIRST = 4;

function ActivitySection<Row extends { readonly key: string }>(props: {
  title: ReactNode;
  rows: ReadonlyArray<Row>;
  children: (row: Row) => ReactNode;
}) {
  const gt = useGT();
  const id = useId();
  const [all, setAll] = useState(false);
  if (props.rows.length === 0) return null;
  const rows = all ? props.rows : props.rows.slice(0, SHOWN_FIRST);
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-1">
      <h2 id={id} className="flex items-baseline gap-2 text-sm font-semibold text-foreground">
        {props.title}
        <span className="font-normal text-muted-foreground tabular-nums">{props.rows.length}</span>
      </h2>
      <ul className="-mx-2 flex flex-col">
        {rows.map((row) => (
          <li key={row.key}>{props.children(row)}</li>
        ))}
      </ul>
      {props.rows.length <= SHOWN_FIRST ? null : (
        <Button
          size="sm"
          variant="ghost-muted"
          className="-mx-2 self-start"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? gt`Show fewer` : gt`Show all ${{ count: props.rows.length }}`}
        </Button>
      )}
    </section>
  );
}

function ActivityRow(props: {
  bot: Shell;
  state: "idle" | "working";
  title: string;
  onOpen: () => void;
  aside: ReactNode;
  children?: ReactNode;
}) {
  return (
    <button type="button" data-nuko-activity-row="" onClick={props.onOpen}>
      <BotAvatar
        threadId={props.bot.id}
        choice={props.bot.botConfig?.avatar}
        state={props.state}
        size={22}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-3">
          <span className="line-clamp-2 min-w-0 flex-1 text-sm break-words text-foreground">
            {props.title}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{props.aside}</span>
        </span>
        {props.children}
      </span>
    </button>
  );
}

function useTryAgain(worker: Shell): {
  readonly can: boolean;
  readonly ask: () => Promise<boolean>;
} {
  const gt = useGT();
  const can = useEnvironmentScope(worker.environmentId, AuthOrchestrationOperateScope);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { label: "try again" });
  const text = gt({ context: "message sent to a worker thread that failed" })`Try again.`;
  return {
    can,
    ask: async () => {
      const result = await startTurn({
        environmentId: worker.environmentId,
        input: {
          threadId: worker.id,
          modelSelection: worker.modelSelection,
          message: { messageId: newMessageId(), role: "user", text, attachments: [] },
          runtimeMode: worker.runtimeMode,
          interactionMode: worker.interactionMode,
        },
      });
      return result._tag === "Success";
    },
  };
}

function FailureRow(props: { row: HomeFailure<Shell> }) {
  const gt = useGT();
  const openThread = useOpenDeskThread();
  const { bot, worker, reason, at, botIsWorking } = props.row;
  const { can, ask } = useTryAgain(worker);
  const visit = useAtomCommand(threadEnvironment.visit, { label: "clear a failure" });
  const [asking, setAsking] = useState(false);
  const thread = scopeThreadRef(worker.environmentId, worker.id);
  return (
    <div data-nuko-failure="" className="flex flex-col pb-2">
      <ActivityRow
        bot={bot}
        state="idle"
        title={worker.title}
        aside={<RelativeTime timestamp={at} />}
        onOpen={() => openThread(thread, bot)}
      >
        <span className="line-clamp-3 text-sm leading-5 break-words text-destructive-foreground">
          {reason ?? <T>It stopped without saying why.</T>}
        </span>
      </ActivityRow>
      <DeskControls className="flex items-center gap-1 ps-10">
        <Button
          size="sm"
          variant="outline"
          disabled={!can || asking}
          onClick={() => {
            setAsking(true);
            void ask().then((sent) => {
              if (!sent) setAsking(false);
            });
          }}
        >
          {asking ? <T>Trying again</T> : <T>Try again</T>}
        </Button>
        {botIsWorking ? (
          <span className="min-w-0 truncate ps-2 text-xs text-muted-foreground">
            {gt({
              context: "beside a failed worker: its Bot is running now",
            })`${{ name: bot.title }} is on it`}
          </span>
        ) : null}
        <Button
          size="icon-sm"
          variant="ghost-muted"
          className="ms-auto"
          aria-label={gt`Clear ${{ title: worker.title }}`}
          onClick={() =>
            void visit({
              environmentId: worker.environmentId,
              input: { threadId: worker.id, visitedAt: at },
            })
          }
        >
          <XIcon aria-hidden strokeWidth={1.75} />
        </Button>
      </DeskControls>
    </div>
  );
}

function RunningRow(props: { row: DeskMovingRow<Shell> }) {
  const gt = useGT();
  const openThread = useOpenDeskThread();
  const { row } = props;
  const doing = deskMovingDoing(row);
  return (
    <ActivityRow
      bot={row.bot}
      state="working"
      title={row.title}
      aside={<WorkElapsed environmentId={row.clockEnvironmentId} startedAt={row.startedAt} />}
      onOpen={() => openThread(row.thread, row.bot)}
    >
      {doing === null ? null : (
        <span className="truncate text-xs text-muted-foreground">
          {doing.kind === "stalled" ? gt`No activity for a while` : doing.text}
        </span>
      )}
    </ActivityRow>
  );
}

function FinishedRow(props: { row: HomeFinished<Shell> }) {
  const openThread = useOpenDeskThread();
  const { bot, worker, at } = props.row;
  return (
    <ActivityRow
      bot={bot}
      state="idle"
      title={worker.title}
      aside={<RelativeTime timestamp={at} />}
      onOpen={() => openThread(scopeThreadRef(worker.environmentId, worker.id), bot)}
    />
  );
}

export function HomeActivity(props: { groups: BotGroups<Shell>; threads: ReadonlyArray<Shell> }) {
  const machineById = useMachineById();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const { groups, threads } = props;
  const shellByKey = new Map(
    threads.map(
      (thread) =>
        [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
    ),
  );
  const failures = homeFailures(groups);
  const running = buildMovingNow({ groups, shellByKey, machineById });
  const finished = homeFinished(groups, now);
  return (
    <div data-nuko-home-activity="">
      <ActivitySection title={<T>Went wrong</T>} rows={failures}>
        {(row) => <FailureRow row={row} />}
      </ActivitySection>
      <ActivitySection title={<T>Running</T>} rows={running}>
        {(row) => <RunningRow row={row} />}
      </ActivitySection>
      <ActivitySection
        title={<T context="heading: workers that finished in the last day">Finished today</T>}
        rows={finished}
      >
        {(row) => <FinishedRow row={row} />}
      </ActivitySection>
    </div>
  );
}
