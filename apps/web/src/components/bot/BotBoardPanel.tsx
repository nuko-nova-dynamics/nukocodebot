import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  nukoEndedWorkers,
  nukoWorkerFailureReason,
  nukoWorkerOutcome,
} from "@t3tools/client-runtime/nuko/worker-outcome";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { nukoWorkerToolsBatches } from "@t3tools/contracts/nuko/botTools";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useState, type ComponentProps } from "react";

import { cn } from "~/lib/utils";
import { useProject } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { BotNotes } from "./BotNotes";
import { NukoBotPanel } from "~/nuko/botUi/NukoBotPanel"; // nuko: header, Activity, Library and Settings tabs
import { useNukoWorkerTools } from "~/nuko/botUi/workerTools"; // nuko: the tools a Bot handed each worker
import { useBotBoard } from "./useBotBoard";

const STATUS_DOT = {
  needsYou: "bg-warning",
  working: "bg-info",
  failed: "bg-destructive",
  stopped: "bg-muted-foreground/40",
  finished: "bg-muted-foreground/40",
} as const;

function WorkerRow(props: {
  thread: EnvironmentThreadShell;
  status: keyof typeof STATUS_DOT;
  onOpen: (threadRef: ScopedThreadRef) => void;
  handed?: ReadonlyArray<string> | undefined; // nuko:
}) {
  const gt = useGT();
  const project = useProject(scopeProjectRef(props.thread.environmentId, props.thread.projectId));
  const projectName = project?.isScratch ? gt`No project` : (project?.title ?? null);
  const handed = props.handed ?? []; // nuko:
  const reason = nukoWorkerFailureReason(props.thread);
  const failed =
    props.status !== "failed"
      ? null
      : reason === null
        ? gt({ context: "a worker thread's status" })`Failed`
        : gt({ context: "a failed worker thread and why it failed" })`Failed: ${{ reason }}`;
  return (
    <li>
      <ThreadDetailsControl
        multiline={handed.length > 0 || failed !== null} // nuko:
        onClick={() => props.onOpen(scopeThreadRef(props.thread.environmentId, props.thread.id))}
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <span aria-hidden className={cn("size-1.5 rounded-full", STATUS_DOT[props.status])} />
        </span>
        {/* nuko: the Bot's own tools this worker was handed, under its title. */}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 truncate")}>
            {props.thread.title}
          </span>
          {failed === null ? null : (
            <span className="block min-w-0 truncate text-xs font-normal text-destructive-foreground">
              {failed}
            </span>
          )}
          {handed.length === 0 ? null : (
            <span className="block min-w-0 truncate text-xs font-normal text-muted-foreground">
              {gt`Tools: ${{ names: handed.join(", ") }}`}
            </span>
          )}
        </span>
        {projectName === null ? null : (
          <span className="max-w-1/3 shrink-0 truncate text-xs font-normal text-muted-foreground">
            {projectName}
          </span>
        )}
      </ThreadDetailsControl>
    </li>
  );
}

type WorkerEntry = {
  readonly thread: EnvironmentThreadShell;
  readonly status: keyof typeof STATUS_DOT;
};

const entries = (status: keyof typeof STATUS_DOT, workers: ReadonlyArray<EnvironmentThreadShell>) =>
  workers.map((thread): WorkerEntry => ({ thread, status }));

// nuko: each batch of rows on screen asks for what its workers were handed.
function WorkerRowsBatch(props: {
  botRef: ScopedThreadRef;
  rows: ReadonlyArray<WorkerEntry>;
  onOpen: (threadRef: ScopedThreadRef) => void;
}) {
  const handed = useNukoWorkerTools(
    props.botRef,
    props.rows.map((row) => row.thread),
  );
  return props.rows.map(({ thread, status }) => (
    <WorkerRow
      key={thread.id}
      thread={thread}
      status={status}
      onOpen={props.onOpen}
      handed={handed.get(thread.id)}
    />
  ));
}

function WorkerRows(props: {
  botRef: ScopedThreadRef; // nuko:
  rows: ReadonlyArray<WorkerEntry>;
  onOpen: (threadRef: ScopedThreadRef) => void;
}) {
  return nukoWorkerToolsBatches(props.rows).map((rows) => (
    <WorkerRowsBatch
      key={rows[0]?.thread.id}
      botRef={props.botRef}
      rows={rows}
      onOpen={props.onOpen}
    />
  ));
}

/** Workers that need you or are working stay in view; finished ones fold away, like lineage. */
function BotWorkers(props: {
  botRef: ScopedThreadRef; // nuko:
  board: ReturnType<typeof useBotBoard>;
  onOpen: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [doneOpen, setDoneOpen] = useState(false);
  const { needsYou, working, done } = props.board;
  const ended = nukoEndedWorkers(done);
  return (
    <div>
      {needsYou.length + working.length + ended.failed.length === 0 ? null : (
        <ul aria-label={gt`Active workers`} className="m-0 list-none p-0">
          <WorkerRows
            botRef={props.botRef}
            rows={[
              ...entries("needsYou", needsYou),
              ...entries("failed", ended.failed),
              ...entries("working", working),
            ]}
            onOpen={props.onOpen}
          />
        </ul>
      )}
      {ended.rest.length === 0 ? null : (
        <>
          <ThreadDetailsControl aria-expanded={doneOpen} onClick={() => setDoneOpen(!doneOpen)}>
            <CheckIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
            <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
              {gt({
                context: "fold of worker threads that finished, failed or were stopped",
              })`Ended`}
            </span>
            {doneOpen ? null : (
              <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
                {ended.rest.length}
              </span>
            )}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                "transition-transform",
                !doneOpen && "-rotate-90",
              )}
            />
          </ThreadDetailsControl>
          {doneOpen ? (
            <ul
              aria-label={gt`Ended workers`}
              className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0"
            >
              <WorkerRows
                botRef={props.botRef}
                rows={ended.rest.map((thread) => ({ thread, status: nukoWorkerOutcome(thread) }))}
                onOpen={props.onOpen}
              />
            </ul>
          ) : null}
        </>
      )}
    </div>
  );
}

/** A Bot's page panel: its instructions and notes, then its workers. */
export function BotBoardPanel(
  props: Pick<ComponentProps<typeof ThreadDetailsCard>, "anchor" | "handle"> & {
    threadRef: ScopedThreadRef;
  },
) {
  const gt = useGT();
  const navigate = useNavigate();
  const board = useBotBoard(props.threadRef);
  const open = (threadRef: ScopedThreadRef) =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  const workerCount = board.needsYou.length + board.working.length + board.done.length;
  return (
    <ThreadDetailsCard
      threadRef={props.threadRef}
      anchor={props.anchor}
      handle={props.handle}
      contentKey="bot-board"
    >
      {() => (
        // nuko: the Bot's sections arranged under a header and tabs.
        <NukoBotPanel
          threadRef={props.threadRef}
          notes={<BotNotes threadRef={props.threadRef} />}
          workers={
            workerCount === 0 ? null : (
              <ThreadDetailsSection headingId="bot-board-workers" title={gt`Workers`}>
                <BotWorkers botRef={props.threadRef} board={board} onOpen={open} />
              </ThreadDetailsSection>
            )
          }
        />
      )}
    </ThreadDetailsCard>
  );
}
