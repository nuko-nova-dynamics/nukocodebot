import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  createNukoBotsWorkerRequestsAtom,
  nukoNeedsYou,
  nukoLinkedWorkerApprovalItems,
  type NukoNeedsYouItem,
  nukoUnreportedWork,
  nukoWorkerApprovalItems,
} from "@t3tools/client-runtime/nuko/bot-chain";
import { routineApprovals } from "@t3tools/client-runtime/nuko/routines";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { BotGroups } from "@t3tools/client-runtime/state/thread-grouping";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProviderApprovalDecision,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { type ReactNode, useEffect, useState } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { botWorkerRequestsAtom, environmentThreadShells, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { botChatEnvironment } from "./botUi/state";
import { routineEnvironment } from "./routines/state";

// One step of the reporting tree; a few levels still leave room for the name.
const INDENT_PX = 12;

/** Shifts a Bot row's avatar right by its depth in the reporting tree. */
export function nukoTreeIndent(depth: number | undefined, avatar: ReactNode): ReactNode {
  if (depth === undefined || depth === 0) return avatar;
  return (
    <span className="flex shrink-0" style={{ marginInlineStart: depth * INDENT_PX }}>
      {avatar}
    </span>
  );
}

/** The title Julio gave a Bot, after its name. */
export function NukoBotTitle(props: { bot: EnvironmentThreadShell }) {
  const title = props.bot.botConfig?.title;
  if (title === undefined) return null;
  return (
    <span className="min-w-0 max-w-[45%] shrink truncate text-2xs text-sidebar-muted-foreground">
      {title}
    </span>
  );
}

/** Yes and No for the one request the Bot asked about, answered on the worker's own thread. */
function AnswerApproval(props: { approval: NonNullable<NukoNeedsYouItem<unknown>["approval"]> }) {
  const gt = useGT();
  const { thread, requestId } = props.approval;
  const connected = Option.isSome(usePreparedConnection(thread.environmentId));
  const canRespond =
    useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) &&
    connected &&
    props.approval.live;
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const answer = async (decision: ProviderApprovalDecision) => {
    if (!canRespond || responding) return;
    setResponding(true);
    await respond({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId, decision },
    });
    setResponding(false);
  };
  return (
    <div className="flex gap-1.5 ps-8 pe-2 pb-1.5">
      {props.approval.yes ? (
        <Button
          size="compact"
          disabled={!canRespond || responding}
          onClick={() => void answer("accept")}
        >
          {gt("Yes", { $context: "answer to a yes or no question" })}
        </Button>
      ) : null}
      {props.approval.no ? (
        <Button
          size="compact"
          variant="outline"
          disabled={!canRespond || responding}
          onClick={() => void answer("decline")}
        >
          {gt("No", { $context: "answer to a yes or no question" })}
        </Button>
      ) : null}
    </div>
  );
}

/** Work a Bot never reported: open the Bot to ask it, or dismiss the item from Julio's list. */
function UnreportedActions(props: {
  bot: EnvironmentThreadShell;
  itemId: string;
  onNavigate: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const { bot } = props;
  const dismiss = useAtomCommand(botChatEnvironment.dismissOpenWork, {
    label: "dismiss open work",
  });
  const canDismiss = useAtomValue(
    botChatEnvironment.dismissOpenWork.permissionAtom(bot.environmentId),
  );
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex gap-1.5 ps-8 pe-2 pb-1.5">
      <Button
        size="compact"
        variant="outline"
        onClick={() => props.onNavigate(scopeThreadRef(bot.environmentId, bot.id))}
      >
        {gt("Open Bot", { $context: "button: open the Bot's chat" })}
      </Button>
      <Button
        size="compact"
        variant="ghost"
        disabled={!canDismiss || busy}
        onClick={() => {
          setBusy(true);
          void dismiss({
            environmentId: bot.environmentId,
            input: { threadId: bot.id, itemId: props.itemId },
          }).finally(() => setBusy(false));
        }}
      >
        {gt("Dismiss", { $context: "button: remove an item from the Needs you list" })}
      </Button>
    </div>
  );
}

function NeedsYouRow(props: {
  item: NukoNeedsYouItem<EnvironmentThreadShell>;
  onNavigate: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const { bot, worker, kind } = props.item;
  const detail =
    props.item.question ??
    (kind === "routine"
      ? gt('Routine "{title}" waits for your OK', { title: props.item.routine?.title ?? "" })
      : kind === "unreported"
        ? gt("{title} finished, not reported", { title: props.item.openWork?.title ?? "" })
        : worker !== null
          ? kind === "approval"
            ? gt("{title} needs an approval", { title: worker.title })
            : kind === "guest"
              ? gt("{title} has a guest message", { title: worker.title })
              : gt("{title} asks you something", { title: worker.title })
          : kind === "approval"
            ? gt("Needs an approval")
            : kind === "guest"
              ? gt("Has a guest message")
              : kind === "message"
                ? gt("Sent you a message")
                : gt("Asks you something"));
  // A worker's approval opens the worker, where every choice the request offers is shown;
  // unreported work opens the thread that did it.
  const opens =
    props.item.openWork?.thread ??
    (kind === "approval" && worker !== null
      ? scopeThreadRef(worker.environmentId, worker.id)
      : scopeThreadRef(bot.environmentId, bot.id));
  return (
    <li>
      <button
        type="button"
        onClick={() => props.onNavigate(opens)}
        className="flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="mt-0.5 flex shrink-0">
          <BotAvatar threadId={bot.id} choice={bot.botConfig?.avatar} state="waiting" size={16} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate font-medium">{bot.title}</span>
            <span className="shrink-0 text-2xs text-sidebar-muted-foreground">
              <RelativeTime timestamp={props.item.since} />
            </span>
          </span>
          <span
            className={
              props.item.question === undefined
                ? "truncate text-xs text-sidebar-muted-foreground"
                : "line-clamp-3 text-xs text-sidebar-muted-foreground"
            }
          >
            {detail}
            {props.item.machine === undefined ? null : ` · ${props.item.machine}`}
          </span>
        </span>
      </button>
      {props.item.approval === undefined ||
      (!props.item.approval.yes && !props.item.approval.no) ? null : (
        <AnswerApproval approval={props.item.approval} />
      )}
      {props.item.openWork === undefined ? null : (
        <UnreportedActions
          bot={bot}
          itemId={props.item.openWork.id}
          onNavigate={props.onNavigate}
        />
      )}
    </li>
  );
}

const botsWorkerRequestsAtom = createNukoBotsWorkerRequestsAtom(botWorkerRequestsAtom);

/** The current time, moved on when the next worker approval comes due. */
function useNow(nextChangeAt: number | null) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the clock is outside React: a row appears when the Bot's time to answer runs out
  useEffect(() => {
    if (nextChangeAt === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, nextChangeAt - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [nextChangeAt]);
  return now;
}

const routineListsAtom = environmentAtomList("web-nuko-routines-needs-you", (environmentId) =>
  routineEnvironment.live({ environmentId, input: {} }),
);

/** Everything that waits on Julio across all Bots, newest first. Opening a row opens its Bot. */
export function NukoNeedsYou(props: {
  botGroups: BotGroups<EnvironmentThreadShell>;
  onNavigate: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  // Routines belong to Bots, so only environments with a Bot are asked for them.
  const environmentIds = [
    ...new Set<EnvironmentId>(props.botGroups.bots.map((bot) => bot.environmentId)),
  ].toSorted();
  const routineLists = useAtomValue(routineListsAtom(environmentIdsKey(environmentIds)));
  const approvals = environmentIds.flatMap((environmentId, index) =>
    routineApprovals(
      environmentId,
      AsyncResult.getOrElse(routineLists[index]!, () => null),
    ),
  );
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const workerRequests = useAtomValue(botsWorkerRequestsAtom(props.botGroups.bots));
  const [nextChangeAt, setNextChangeAt] = useState<number | null>(null);
  const now = useNow(nextChangeAt);
  const workerApprovals = nukoWorkerApprovalItems(props.botGroups, workerRequests, now);
  const linkedApprovals = nukoLinkedWorkerApprovalItems(props.botGroups, shells, now);
  const deadlines = [workerApprovals.nextChangeAt, linkedApprovals.nextChangeAt].filter(
    (time) => time !== null,
  );
  const deadline = deadlines.length === 0 ? null : Math.min(...deadlines);
  if (deadline !== nextChangeAt) setNextChangeAt(deadline);
  const items = [
    ...nukoNeedsYou(props.botGroups, approvals, [
      ...workerApprovals.items,
      ...linkedApprovals.items,
    ]),
    ...nukoUnreportedWork(props.botGroups),
  ].toSorted((left, right) => right.since.localeCompare(left.since));
  if (items.length === 0) return null;
  return (
    <section aria-label={gt("Needs you")} className="mb-2">
      <h2 className="px-2 pb-1 text-2xs font-medium text-sidebar-muted-foreground">
        <T>Needs you</T>
      </h2>
      <ul className="flex flex-col gap-px">
        {items.map((item) => (
          <NeedsYouRow key={item.key} item={item} onNavigate={props.onNavigate} />
        ))}
      </ul>
    </section>
  );
}
