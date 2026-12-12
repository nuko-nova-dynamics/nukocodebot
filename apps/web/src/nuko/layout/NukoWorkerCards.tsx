import { scopeThreadRef } from "@t3tools/client-runtime/environment";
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
import { deskShortMachine } from "~/nuko/desk/desk.logic";
import { useMachineById } from "~/nuko/desk/useDeskQueue";
import { useNukoWorkerTools } from "~/nuko/botUi/workerTools";
import { useQuietThreadShell } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { returnToBot } from "./navReturn";
import { useNukoConversations } from "./nukoLayout";

type WorkerStatus = "needsYou" | "working" | "done";

const STATUS_DOT: Record<WorkerStatus, string> = {
  needsYou: "bg-(--nuko-count)",
  working: "bg-(--nuko-working)",
  done: "bg-muted-foreground/45",
};

function useStatusLabel(status: WorkerStatus): string {
  const gt = useGT();
  switch (status) {
    case "needsYou":
      return gt({ context: "a worker thread's status" })`Needs you`;
    case "working":
      return gt({ context: "a worker thread's status" })`Working`;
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
  const at =
    props.status === "done"
      ? (worker.latestRun?.completedAt ?? worker.updatedAt)
      : (worker.latestRun?.startedAt ?? worker.createdAt);
  return (
    <button
      type="button"
      data-nuko-worker-card={props.status}
      aria-label={gt`${{ title: worker.title }}, ${{ status: statusLabel }}. Open in Threads`}
      onClick={() => props.onOpen(worker)}
      className={cn(
        "group/worker flex w-full min-w-0 flex-col gap-1.5 rounded-md border border-border bg-card px-3 py-2.5 text-left text-card-foreground outline-none transition-colors duration-150 ease-out hover:border-(--nuko-focus-edge) focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none",
        props.className,
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
        <span
          aria-hidden
          className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT[props.status])}
        />
        <span className="shrink-0 font-medium text-foreground">{statusLabel}</span>
        <span className="min-w-0 truncate">
          <RelativeTime timestamp={at} />
        </span>
        {props.machine === undefined ? null : (
          <span className="ms-auto min-w-0 truncate">{props.machine}</span>
        )}
      </span>
      <span className="line-clamp-2 text-sm leading-5 font-medium break-words">{worker.title}</span>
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

/**
 * A Bot's workers as cards, the ones that need the user first, then the ones at work. Finished
 * ones fold under Done.
 */
export function NukoWorkerCards(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const board = useBotBoard(props.threadRef);
  const [doneOpen, setDoneOpen] = useState(false);
  const active: ReadonlyArray<WorkerEntry> = [
    ...board.needsYou.map((worker) => ({ worker, status: "needsYou" as const })),
    ...board.working.map((worker) => ({ worker, status: "working" as const })),
  ];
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
      {board.done.length === 0 ? null : (
        <>
          <button
            type="button"
            aria-expanded={doneOpen}
            onClick={() => setDoneOpen(!doneOpen)}
            className="flex h-7 items-center gap-1.5 rounded-md px-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3 transition-transform duration-150 ease-out motion-reduce:transition-none",
                doneOpen && "rotate-90",
              )}
            />
            <span className="flex-1 text-left">
              <T>Done</T>
            </span>
            <span className="tabular-nums">{board.done.length}</span>
          </button>
          {doneOpen ? (
            <ul aria-label={gt`Finished workers`} className="flex flex-col gap-2">
              <WorkerCardItems
                botRef={props.threadRef}
                rows={board.done.map((worker) => ({ worker, status: "done" as const }))}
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
  const active: ReadonlyArray<WorkerEntry> = [
    ...board.needsYou.map((worker) => ({ worker, status: "needsYou" as const })),
    ...board.working.map((worker) => ({ worker, status: "working" as const })),
  ];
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
