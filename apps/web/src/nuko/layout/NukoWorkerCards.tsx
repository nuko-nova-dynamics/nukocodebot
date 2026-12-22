import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  nukoEndedWorkers,
  nukoWorkerFailureReason,
  nukoWorkerOutcome,
} from "@t3tools/client-runtime/nuko/worker-outcome";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { nukoIsBot, nukoWorkerToolsBatches, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { useBotBoard } from "~/components/bot/useBotBoard";
import { RelativeTime } from "~/components/RelativeTime";
import { useSidebar } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import { deskShortMachine } from "@t3tools/client-runtime/nuko/desk";
import { useMachineById } from "~/nuko/desk/useDeskQueue";
import { useNukoWorkerTools } from "~/nuko/botUi/workerTools";
import { useQuietThreadShell } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { returnToBot } from "./navReturn";
import { useNukoConversations } from "./nukoLayout";

type WorkerStatus = "needsYou" | "working" | "failed" | "stopped" | "finished";

const STATUS_DOT: Record<WorkerStatus, string> = {
  needsYou: "bg-(--nuko-count)",
  working: "bg-(--nuko-working)",
  failed: "bg-destructive",
  stopped: "bg-muted-foreground/45",
  finished: "bg-muted-foreground/45",
};

function useStatusLabel(status: WorkerStatus): string {
  const gt = useGT();
  switch (status) {
    case "needsYou":
      return gt({ context: "a worker thread's status" })`Needs you`;
    case "working":
      return gt({ context: "a worker thread's status" })`Working`;
    case "failed":
      return gt({ context: "a worker thread's status" })`Failed`;
    case "stopped":
      return gt({ context: "a worker thread's status" })`Stopped`;
    default:
      return gt({ context: "a worker thread's status" })`Done`;
  }
}

/** Opens a worker in Threads; its back pill returns to this Bot's chat. */
function useOpenWorker(botRef: ScopedThreadRef): (worker: EnvironmentThreadShell) => void {
  const navigate = useNavigate();
  return (worker) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(worker.environmentId, worker.id)),
      state: returnToBot({ environmentId: botRef.environmentId, id: botRef.threadId }),
    });
}

/**
 * A worker as a card: how it is doing, where it runs, its title, and the way into the thread
 * workspace. The whole card is the one control, so it is one stop for the keyboard.
 */
function WorkerCard(props: {
  worker: EnvironmentThreadShell;
  status: WorkerStatus;
  machine: string | undefined;
  /** The Bot's own tools it handed this worker. */
  handed: ReadonlyArray<string> | undefined;
  onOpen: (worker: EnvironmentThreadShell) => void;
  className?: string;
}) {
  const gt = useGT();
  const statusLabel = useStatusLabel(props.status);
  const { worker } = props;
  const handed = props.handed ?? [];
  const reason = nukoWorkerFailureReason(worker);
  const active = props.status === "needsYou" || props.status === "working";
  const at = active
    ? (worker.latestRun?.startedAt ?? worker.createdAt)
    : (worker.latestRun?.completedAt ?? worker.updatedAt);
  return (
    <button
      type="button"
      data-nuko-worker-card={props.status}
      aria-label={gt`${{ title: worker.title }}, ${{ status: statusLabel }}. Open in Threads`}
      onClick={() => props.onOpen(worker)}
      className={cn(
        "group/worker flex w-full min-w-0 flex-col gap-1.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left text-card-foreground outline-none transition-colors duration-150 ease-out hover:border-(--nuko-focus-edge) focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none",
        props.className,
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
        <span
          aria-hidden
          className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT[props.status])}
        />
        <span
          className={cn(
            "shrink-0 font-medium",
            props.status === "failed" ? "text-destructive-foreground" : "text-foreground",
          )}
        >
          {statusLabel}
        </span>
        <span className="min-w-0 truncate">
          <RelativeTime timestamp={at} />
        </span>
        {props.machine === undefined ? null : (
          <span className="ms-auto min-w-0 truncate">{props.machine}</span>
        )}
      </span>
      <span className="line-clamp-2 text-sm leading-5 font-medium break-words">{worker.title}</span>
      {reason === null ? null : (
        <span className="line-clamp-2 text-xs leading-4.5 break-words text-muted-foreground">
          {reason}
        </span>
      )}
      {handed.length === 0 ? null : (
        <span className="truncate text-xs text-muted-foreground">
          {gt`Tools: ${{ names: handed.join(", ") }}`}
        </span>
      )}
      <span className="flex items-center gap-0.5 text-xs font-medium text-muted-foreground group-hover/worker:text-foreground group-focus-visible/worker:text-foreground">
        <T>Open in Threads</T>
        <ChevronRightIcon aria-hidden className="size-3.5" />
      </span>
    </button>
  );
}

function useMachineOf(): (worker: EnvironmentThreadShell) => string | undefined {
  const machineById = useMachineById();
  return (worker) => deskShortMachine(machineById.get(worker.environmentId));
}

interface WorkerEntry {
  readonly worker: EnvironmentThreadShell;
  readonly status: WorkerStatus;
}

/** One batch of cards, which asks the Bot's machine once for the tools their workers hold. */
function WorkerCardBatch(props: {
  botRef: ScopedThreadRef;
  rows: ReadonlyArray<WorkerEntry>;
  itemClassName?: string;
  cardClassName?: string;
}) {
  const handed = useNukoWorkerTools(
    props.botRef,
    props.rows.map((row) => row.worker),
  );
  const open = useOpenWorker(props.botRef);
  const machineOf = useMachineOf();
  return props.rows.map(({ worker, status }) => (
    <li key={worker.id} className={props.itemClassName}>
      <WorkerCard
        worker={worker}
        status={status}
        machine={machineOf(worker)}
        handed={handed.get(worker.id)}
        onOpen={open}
        {...(props.cardClassName === undefined ? {} : { className: props.cardClassName })}
      />
    </li>
  ));
}

/** Worker cards in batches the server answers in one ask each, as the Classic rows ask. */
function WorkerCardItems(props: {
  botRef: ScopedThreadRef;
  rows: ReadonlyArray<WorkerEntry>;
  itemClassName?: string;
  cardClassName?: string;
}) {
  return nukoWorkerToolsBatches(props.rows).map((rows) => (
    <WorkerCardBatch
      key={rows[0]?.worker.id}
      botRef={props.botRef}
      rows={rows}
      {...(props.itemClassName === undefined ? {} : { itemClassName: props.itemClassName })}
      {...(props.cardClassName === undefined ? {} : { cardClassName: props.cardClassName })}
    />
  ));
}

function workersInView(board: ReturnType<typeof useBotBoard>): ReadonlyArray<WorkerEntry> {
  return [
    ...board.needsYou.map((worker) => ({ worker, status: "needsYou" as const })),
    ...nukoEndedWorkers(board.done).failed.map((worker) => ({
      worker,
      status: "failed" as const,
    })),
    ...board.working.map((worker) => ({ worker, status: "working" as const })),
  ];
}

/**
 * A Bot's workers as cards, the ones that need the user first. Ended ones fold away, each saying
 * how it ended; a failure stays in view until the user has opened it.
 */
export function NukoWorkerCards(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const board = useBotBoard(props.threadRef);
  const [endedOpen, setEndedOpen] = useState(false);
  const active = workersInView(board);
  const ended = nukoEndedWorkers(board.done).rest;
  return (
    <section
      aria-label={gt`Workers`}
      data-nuko-worker-cards=""
      className="flex flex-col gap-2 px-3 pb-3"
    >
      <h3 className="flex items-baseline gap-2 px-1 text-xs font-medium text-muted-foreground">
        <T>Workers</T>
        {active.length === 0 ? null : <span className="tabular-nums">{active.length}</span>}
      </h3>
      {active.length === 0 ? (
        <p className="px-1 text-sm text-muted-foreground">
          <T>No workers are running for this Bot.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          <WorkerCardItems botRef={props.threadRef} rows={active} />
        </ul>
      )}
      {ended.length === 0 ? null : (
        <>
          <button
            type="button"
            aria-expanded={endedOpen}
            onClick={() => setEndedOpen(!endedOpen)}
            className="flex h-7 items-center gap-1.5 rounded-md px-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3 transition-transform duration-150 ease-out motion-reduce:transition-none",
                endedOpen && "rotate-90",
              )}
            />
            <span className="flex-1 text-left">
              <T context="fold of worker threads that finished, failed or were stopped">Ended</T>
            </span>
            <span className="tabular-nums">{ended.length}</span>
          </button>
          {endedOpen ? (
            <ul aria-label={gt`Ended workers`} className="flex flex-col gap-2">
              <WorkerCardItems
                botRef={props.threadRef}
                rows={ended.map((worker) => ({ worker, status: nukoWorkerOutcome(worker) }))}
              />
            </ul>
          ) : null}
        </>
      )}
    </section>
  );
}

/**
 * On a phone, a Bot's active workers as a row of cards at the top of its chat. A tap opens the
 * thread full screen; its back pill returns here. Nothing on desktop or in Classic, which mount
 * nothing that reads the threads.
 */
export function NukoPhoneWorkerStrip(props: { threadRef: ScopedThreadRef }) {
  const conversations = useNukoConversations();
  const { isMobile } = useSidebar();
  return conversations && isMobile ? <PhoneWorkerStrip threadRef={props.threadRef} /> : null;
}

/** The strip itself: nothing for a thread that is not a Bot, or a Bot with no active worker. */
function PhoneWorkerStrip(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const bot = useQuietThreadShell(props.threadRef);
  const board = useBotBoard(props.threadRef);
  if (!nukoIsBot(bot)) return null;
  const active = workersInView(board);
  if (active.length === 0) return null;
  return (
    <section
      aria-label={gt`Workers`}
      data-nuko-worker-strip=""
      className="shrink-0 border-b border-border"
    >
      <ul className="flex snap-x snap-mandatory gap-2 overflow-x-auto overscroll-x-contain px-3 py-2 [scrollbar-width:none]">
        <WorkerCardItems
          botRef={props.threadRef}
          rows={active}
          itemClassName="w-[15rem] max-w-[80vw] shrink-0 snap-start"
          cardClassName="h-full"
        />
      </ul>
    </section>
  );
}
