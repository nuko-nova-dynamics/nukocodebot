import { useAtomValue } from "@effect/atom-react";
import {
  createNukoBotsWorkerRequestsAtom,
  nukoNeedsYou,
  nukoLinkedWorkerApprovalItems,
  type NukoBotQuestionsWaiting,
  type NukoNeedsYouItem,
  nukoQuestionsWaitingOn,
  nukoWorkerApprovalItems,
} from "@t3tools/client-runtime/nuko/bot-chain";
import { routineApprovals } from "@t3tools/client-runtime/nuko/routines";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { BotGroups } from "@t3tools/client-runtime/state/thread-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type ReactNode, useEffect, useState } from "react";

import { botWorkerRequestsAtom, environmentThreadShells } from "~/state/threads";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { cn } from "~/lib/utils";
import { botChatEnvironment } from "./botUi/state";
import type { NukoTreeGuide } from "./botUi/sidebarBotTree.logic";
import { routineEnvironment } from "./routines/state";

// One step of the reporting tree: wide enough that the branch line, which drops from the middle
// of the manager's avatar, shows a short elbow before it reaches the report's avatar.
const INDENT_PX = 24;
// The row's px-2, so the lines line up with avatars in both the button and the rename row.
const ROW_INSET_PX = 8;
const LINE_GAP_PX = 1;

/** Shifts a Bot row's avatar right by its depth in the reporting tree. */
export function nukoTreeIndent(depth: number | undefined, avatar: ReactNode): ReactNode {
  if (depth === undefined || depth === 0) return avatar;
  return (
    <span className="flex shrink-0" style={{ marginInlineStart: depth * INDENT_PX }}>
      {avatar}
    </span>
  );
}

/**
 * The lines that tie a Bot row to the Bot it reports to and to its own reports, so a step in reads
 * as a branch. Drawn inside a `relative` row; each segment runs 1px past the row to bridge the gap
 * to the next one.
 */
export function NukoTreeGuides(props: { guide: NukoTreeGuide | undefined; avatarPx: number }) {
  if (props.guide === undefined) return null;
  const { continues, hasReports } = props.guide;
  const depth = continues.length;
  if (depth === 0 && !hasReports) return null;
  const column = (level: number) => ROW_INSET_PX + level * INDENT_PX + props.avatarPx / 2;
  const line =
    "pointer-events-none absolute border-s border-sidebar-muted-foreground/40 in-data-dragging-bot:hidden";
  // Out of the row's flex flow, so no wrapper here: one would take a gap before the avatar.
  return (
    <>
      {continues.slice(0, -1).map((through, level) =>
        through ? (
          <span
            aria-hidden
            // oxlint-disable-next-line react/no-array-index-key -- a level is its column
            key={level}
            className={cn(line, "top-0 -bottom-px")}
            style={{ insetInlineStart: column(level) }}
          />
        ) : null,
      )}
      {depth === 0 ? null : (
        <>
          <span
            aria-hidden
            className={cn(line, "top-0 h-1/2 border-b", !continues[depth - 1] && "rounded-es-md")}
            style={{
              insetInlineStart: column(depth - 1),
              width: ROW_INSET_PX + depth * INDENT_PX - LINE_GAP_PX - column(depth - 1),
            }}
          />
          {continues[depth - 1] ? (
            <span
              aria-hidden
              className={cn(line, "top-1/2 -bottom-px")}
              style={{ insetInlineStart: column(depth - 1) }}
            />
          ) : null}
        </>
      )}
      {hasReports ? (
        <span
          aria-hidden
          className={cn(line, "-bottom-px")}
          style={{
            insetInlineStart: column(depth),
            top: `min(calc(50% + ${props.avatarPx / 2 + LINE_GAP_PX}px), 100%)`,
          }}
        />
      ) : null}
    </>
  );
}

const botsWorkerRequestsAtom = createNukoBotsWorkerRequestsAtom(botWorkerRequestsAtom);

const NO_THREAD_SHELLS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]).pipe(
  Atom.withLabel("web-nuko-needs-you-no-bots"),
);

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
// nuko: each machine's question cards that wait on the owner, read from the cards themselves.
const questionsWaitingAtom = environmentAtomList("web-nuko-questions-needs-you", (environmentId) =>
  botChatEnvironment.questionsWaiting({ environmentId, input: {} }),
);

/** Each Bot's question cards that wait on the user, as the server counts them, on every machine. */
export function useNukoQuestionsWaiting(
  botGroups: BotGroups<EnvironmentThreadShell>,
): ReadonlyArray<NukoBotQuestionsWaiting> {
  const environmentIds = [
    ...new Set<EnvironmentId>(botGroups.bots.map((bot) => bot.environmentId)),
  ].toSorted();
  const waitingLists = useAtomValue(questionsWaitingAtom(environmentIdsKey(environmentIds)));
  return environmentIds.flatMap((environmentId, index) =>
    nukoQuestionsWaitingOn(
      environmentId,
      AsyncResult.getOrElse(waitingLists[index]!, () => null),
    ),
  );
}

/** Everything that waits on the owner across all Bots, newest first, for their rows and the Desk. */
export function useNukoNeedsYouItems(
  botGroups: BotGroups<EnvironmentThreadShell>,
): ReadonlyArray<NukoNeedsYouItem<EnvironmentThreadShell>> {
  // Routines belong to Bots, so only environments with a Bot are asked for them.
  const environmentIds = [
    ...new Set<EnvironmentId>(botGroups.bots.map((bot) => bot.environmentId)),
  ].toSorted();
  const routineLists = useAtomValue(routineListsAtom(environmentIdsKey(environmentIds)));
  const approvals = environmentIds.flatMap((environmentId, index) =>
    routineApprovals(
      environmentId,
      AsyncResult.getOrElse(routineLists[index]!, () => null),
    ),
  );
  const questionsWaiting = useNukoQuestionsWaiting(botGroups);
  // Without a Bot nothing here can wait, so no thread is read.
  const shells = useAtomValue(
    botGroups.bots.length === 0
      ? NO_THREAD_SHELLS_ATOM
      : environmentThreadShells.quietThreadShellsAtom,
  );
  const workerRequests = useAtomValue(botsWorkerRequestsAtom(botGroups.bots));
  const [nextChangeAt, setNextChangeAt] = useState<number | null>(null);
  const now = useNow(nextChangeAt);
  const workerApprovals = nukoWorkerApprovalItems(botGroups, workerRequests, now);
  const linkedApprovals = nukoLinkedWorkerApprovalItems(botGroups, shells, now);
  const deadlines = [workerApprovals.nextChangeAt, linkedApprovals.nextChangeAt].filter(
    (time) => time !== null,
  );
  const deadline = deadlines.length === 0 ? null : Math.min(...deadlines);
  if (deadline !== nextChangeAt) setNextChangeAt(deadline);
  // A Bot's work that ended unreported is the Bot's bookkeeping: it stays in its open work, not here.
  return nukoNeedsYou(
    botGroups,
    approvals,
    [...workerApprovals.items, ...linkedApprovals.items],
    questionsWaiting,
  );
}
