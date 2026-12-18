import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  createNukoBotsWorkerRequestsAtom,
  nukoDismissMessageVisit,
  nukoNeedsYou,
  nukoLinkedWorkerApprovalItems,
  type NukoBotQuestionsWaiting,
  type NukoNeedsYouItem,
  nukoQuestionsWaitingOn,
  nukoUnreportedWork,
  nukoWorkerApprovalItems,
} from "@t3tools/client-runtime/nuko/bot-chain";
import { routineApprovals } from "@t3tools/client-runtime/nuko/routines";
import { NukoAlwaysAllowButton, useNukoWorkerBot } from "./approvalRules/NukoApprovalRuleActions";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { BotGroups } from "@t3tools/client-runtime/state/thread-grouping";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProviderApprovalDecision,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { nukoQuestionTicks } from "@t3tools/shared/nuko/chatCards";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { part, plural, T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { botWorkerRequestsAtom, environmentThreadShells, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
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

/** Yes and No for the one request the Bot asked about, answered on the worker's own thread. */
function AnswerApproval(props: { approval: NonNullable<NukoNeedsYouItem<unknown>["approval"]> }) {
  const gt = useGT();
  const { thread, requestId } = props.approval;
  const botRef = useNukoWorkerBot(thread);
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
    <div className="flex flex-wrap gap-1.5 ps-8 pe-2 pb-1.5">
      {props.approval.yes ? (
        <Button
          size="compact"
          disabled={!canRespond || responding}
          onClick={() => void answer("accept")}
        >
          {gt({ context: "answer to a yes or no question" })`Yes`}
        </Button>
      ) : null}
      {props.approval.no ? (
        <Button
          size="compact"
          variant="outline"
          disabled={!canRespond || responding}
          onClick={() => void answer("decline")}
        >
          {gt({ context: "answer to a yes or no question" })`No`}
        </Button>
      ) : null}
      {props.approval.yes ? (
        <NukoAlwaysAllowButton
          botRef={botRef}
          worker={thread}
          approval={{
            requestId,
            requestKind: props.approval.requestKind,
            detail: props.approval.detail,
            live: props.approval.live && connected,
          }}
          className="flex w-full min-w-0 flex-col items-start gap-1"
        />
      ) : null}
    </div>
  );
}

/** Work a Bot never reported: open the Bot to ask it, or dismiss the item from the owner's list. */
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
        {gt({ context: "button: open the Bot's chat" })`Open Bot`}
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
        {gt({ context: "button: remove an item from the Needs you list" })`Dismiss`}
      </Button>
    </div>
  );
}

/** Dismiss an open or failed question card right from the Needs you list without messaging the Bot. */
function DismissQuestionButton(props: { bot: EnvironmentThreadShell; questionId: string }) {
  const gt = useGT();
  const { bot, questionId } = props;
  const dismiss = useAtomCommand(botChatEnvironment.dismissQuestion, {
    label: "dismiss question",
  });
  const canDismiss = useAtomValue(
    botChatEnvironment.dismissQuestion.permissionAtom(bot.environmentId),
  );
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      aria-label={gt({
        context: "button: dismiss a question card from the Needs you list",
      })`Dismiss question from ${{ name: bot.title }}`}
      title={gt({ context: "button: remove an item from the Needs you list" })`Dismiss`}
      disabled={!canDismiss || busy}
      onClick={() => {
        setBusy(true);
        void dismiss({
          environmentId: bot.environmentId,
          input: { threadId: bot.id, questionId },
        })
          .then((result) => {
            if (result._tag === "Success") {
              nukoQuestionTicks.clear(questionId);
            }
          })
          .finally(() => setBusy(false));
      }}
      className="mt-1 me-1 shrink-0"
    >
      <XIcon className="size-3.5" />
    </Button>
  );
}

function DismissMessageButton(props: { item: NukoNeedsYouItem<EnvironmentThreadShell> }) {
  const gt = useGT();
  const { bot } = props.item;
  const visit = useAtomCommand(threadEnvironment.visit, { label: "dismiss message" });
  const [busy, setBusy] = useState(false);
  const dismissal = nukoDismissMessageVisit(props.item);
  if (dismissal === null) return null;
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      aria-label={gt({
        context: "button: dismiss a Bot's message from the Needs you list",
      })`Dismiss message from ${{ name: bot.title }}`}
      title={gt({ context: "button: remove an item from the Needs you list" })`Dismiss`}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void visit(dismissal).finally(() => setBusy(false));
      }}
      className="mt-1 me-1 shrink-0"
    >
      <XIcon className="size-3.5" />
    </Button>
  );
}

function NeedsYouRow(props: {
  item: NukoNeedsYouItem<EnvironmentThreadShell>;
  onNavigate: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const { bot, worker, kind } = props.item;
  const detail = props.item.answerFailed // nuko: a card's answer that did not reach the Bot
    ? props.item.question === undefined
      ? gt`Your answer did not reach it`
      : gt`Answer did not reach it: ${{ question: props.item.question }}`
    : (props.item.question ??
      (kind === "routine"
        ? gt`Routine "${{ title: props.item.routine?.title ?? "" }}" waits for your OK`
        : kind === "unreported"
          ? gt`${{ title: props.item.openWork?.title ?? "" }} finished, not reported`
          : kind === "tools"
            ? gt`${plural({ count: props.item.toolsCount ?? 1 }, { one: part`A skill or tool needs you`, other: part`${{ count: props.item.toolsCount ?? 1 }} skills or tools need you` })}`
            : kind === "action"
              ? props.item.waitingOn === undefined
                ? worker === null
                  ? gt`Waiting on you to finish a step`
                  : gt`${{ title: worker.title }} waits on you to finish a step`
                : worker === null
                  ? gt`Waiting on you: ${{ task: props.item.waitingOn }}`
                  : gt`${{ title: worker.title }} waits on you: ${{ task: props.item.waitingOn }}`
              : worker !== null
                ? kind === "approval"
                  ? gt`${{ title: worker.title }} needs an approval`
                  : kind === "guest"
                    ? gt`${{ title: worker.title }} has a guest message`
                    : gt`${{ title: worker.title }} asks you something`
                : kind === "approval"
                  ? gt`Needs an approval`
                  : kind === "guest"
                    ? gt`Has a guest message`
                    : kind === "message"
                      ? gt`Sent you a message`
                      : gt`Asks you something`));
  // A worker's approval opens the worker, where every choice the request offers is shown, and a
  // worker's wait opens the worker, which says what to do; unreported work opens its thread.
  const opens =
    props.item.openWork?.thread ??
    ((kind === "approval" || kind === "action") && worker !== null
      ? scopeThreadRef(worker.environmentId, worker.id)
      : scopeThreadRef(bot.environmentId, bot.id));
  return (
    <li>
      <div className="flex min-w-0 items-start">
        <button
          type="button"
          onClick={() => props.onNavigate(opens)}
          className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
                props.item.question === undefined && props.item.waitingOn === undefined
                  ? "truncate text-xs text-sidebar-muted-foreground"
                  : "line-clamp-3 text-xs text-sidebar-muted-foreground"
              }
            >
              {detail}
              {props.item.machine === undefined ? null : ` · ${props.item.machine}`}
            </span>
          </span>
        </button>
        {props.item.questionId === undefined ? null : (
          <DismissQuestionButton bot={bot} questionId={props.item.questionId} />
        )}
        <DismissMessageButton item={props.item} />
      </div>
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

/**
 * Everything that waits on the owner across all Bots, newest first: the list behind Needs you, shared
 * by the sidebar and the Desk.
 */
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
  return [
    ...nukoNeedsYou(
      botGroups,
      approvals,
      [...workerApprovals.items, ...linkedApprovals.items],
      questionsWaiting,
    ),
    ...nukoUnreportedWork(botGroups),
  ].toSorted((left, right) => right.since.localeCompare(left.since));
}

/** Everything that waits on the owner across all Bots, newest first. Opening a row opens its Bot. */
export function NukoNeedsYou(props: {
  botGroups: BotGroups<EnvironmentThreadShell>;
  onNavigate: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const items = useNukoNeedsYouItems(props.botGroups);
  if (items.length === 0) return null;
  return (
    <section aria-label={gt`Needs you`} className="mb-2">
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
