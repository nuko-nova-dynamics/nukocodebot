import { useAtomValue } from "@effect/atom-react";
import {
  createNukoBotsWorkerRequestsAtom,
  nukoDismissMessageVisit,
  nukoNeedsYou,
  nukoLinkedWorkerApprovalItems,
  type NukoNeedsYouItem,
  nukoWorkerApprovalItems,
} from "@t3tools/client-runtime/nuko/bot-chain";
import { wakeRequest } from "@t3tools/client-runtime/nuko/answer-guard";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { part, plural, useGT } from "gt-react-native";
import { type ReactNode, useEffect, useState } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { ThreadListSectionDivider } from "../threads/thread-list-items";
import { THREAD_LIST_ROW_CONTENT_CLASS_NAME } from "../threads/thread-list-row-appearance";
import { BotAvatar } from "../bots/BotAvatar";
import { botRowAppearance } from "../bots/bot-row-appearance";
import {
  botWorkerRequestsAtom,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { questionsWaitingAtom } from "./botChat/botChatState";
import {
  type HeldDecision,
  heldInRow,
  holdDecision,
  keepOpenRow,
  type OpenRow,
  openedInRow,
} from "./home/heldDecision";
import { nukoDecidesInPlace, NukoDecision } from "./home/NukoDecision";
import { routineApprovalsAtom } from "./routines/routinesState";

type Pane = "screen" | "sidebar";

// One step of the reporting tree; a few levels still leave room for the name.
const INDENT = 16;

/** Shifts a Bot row's avatar right by its depth in the reporting tree. */
export function nukoTreeIndent(depth: number | undefined, avatar: ReactNode): ReactNode {
  if (depth === undefined || depth === 0) return avatar;
  return <View style={{ marginStart: depth * INDENT }}>{avatar}</View>;
}

/** The title the owner gave a Bot, after its name. */
export function NukoBotTitle(props: {
  readonly bot: EnvironmentThreadShell;
  readonly className: string;
}) {
  const title = props.bot.botConfig?.title;
  if (title === undefined) return null;
  return (
    <Text className={cn("max-w-[40%] shrink text-xs", props.className)} numberOfLines={1}>
      {title}
    </Text>
  );
}

function wakeDecision({ item, request }: HeldDecision) {
  const id = item.questionId ?? request?.requestId;
  if (id !== undefined) wakeRequest(id);
}

function DismissMessageAction(props: {
  readonly item: NukoNeedsYouItem<EnvironmentThreadShell>;
  readonly pane: Pane;
}) {
  const gt = useGT();
  const visit = useAtomCommand(threadEnvironment.visit, { label: "dismiss message" });
  const [busy, setBusy] = useState(false);
  const dismissal = nukoDismissMessageVisit(props.item);
  if (dismissal === null) return null;
  return (
    <View
      className={cn(
        THREAD_LIST_ROW_CONTENT_CLASS_NAME,
        "flex-row gap-2 pb-2 ps-[38px]",
        props.pane === "sidebar" && "px-3 ps-[50px]",
      )}
    >
      <Button
        size="compact"
        tone="secondary"
        label={gt({ context: "button: remove an item from the Needs you list" })`Dismiss`}
        loading={busy}
        onPress={() => {
          setBusy(true);
          void visit(dismissal).finally(() => setBusy(false));
        }}
      />
    </View>
  );
}

export function NeedsYouRow(props: {
  readonly item: NukoNeedsYouItem<EnvironmentThreadShell>;
  readonly pane: Pane;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly onSelect: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const appearance = botRowAppearance(props.pane, false);
  const [opened, setOpened] = useState<HeldDecision | null>(null);
  const nowOpened = openedInRow(opened, props.item, props.open);
  if (nowOpened !== opened) setOpened(nowOpened);
  const { shown: held, newer } = heldInRow(nowOpened, props.item);
  const { item } = held;
  const { bot, worker, kind } = item;
  const detail = item.answerFailed // nuko: a card's answer that did not reach the Bot
    ? item.question === undefined
      ? gt`Your answer did not reach it`
      : gt`Answer did not reach it: ${{ question: item.question }}`
    : (item.question ??
      (kind === "routine"
        ? gt`Routine "${{ title: item.routine?.title ?? "" }}" waits for your OK`
        : kind === "tools"
          ? gt`${plural({ count: item.toolsCount ?? 1 }, { one: part`A skill or tool needs you`, other: part`${{ count: item.toolsCount ?? 1 }} skills or tools need you` })}`
          : kind === "action"
            ? item.waitingOn === undefined
              ? worker === null
                ? gt`Waiting on you to finish a step`
                : gt`${{ title: worker.title }} waits on you to finish a step`
              : worker === null
                ? gt`Waiting on you: ${{ task: item.waitingOn }}`
                : gt`${{ title: worker.title }} waits on you: ${{ task: item.waitingOn }}`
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
  // worker's wait opens the worker, which says what to do.
  const inPlace = nukoDecidesInPlace(item);
  const opens = (kind === "approval" || kind === "action") && worker !== null ? worker : bot;
  return (
    <View>
      <RowPressable
        interactionClassName={appearance.interactionClassName}
        interactionOpacity={appearance.interactionOpacity}
        className={appearance.className}
        accessibilityRole="button"
        accessibilityLabel={[bot.title, detail, item.machine].filter(Boolean).join(", ")}
        {...(inPlace ? { accessibilityState: { expanded: props.open } } : {})}
        onPress={() => (inPlace ? props.onToggle() : props.onSelect(opens))}
      >
        <View
          className={cn(
            THREAD_LIST_ROW_CONTENT_CLASS_NAME,
            "min-h-[44px] flex-row items-center gap-3 py-2",
            props.pane === "sidebar" && "px-3",
          )}
        >
          <BotAvatar threadId={bot.id} choice={bot.botConfig?.avatar} state="waiting" size={26} />
          <View className="min-w-0 flex-1">
            <Text
              className={cn("text-base font-t3-medium", appearance.foregroundClassName)}
              numberOfLines={1}
            >
              {bot.title}
            </Text>
            {inPlace && props.open && kind === "question" ? null : (
              <Text
                className={cn("text-xs", appearance.mutedForegroundClassName)}
                numberOfLines={props.open ? undefined : 3}
              >
                {detail}
                {item.machine === undefined ? null : ` · ${item.machine}`}
              </Text>
            )}
          </View>
          <Text className={cn("shrink-0 text-xs", appearance.mutedForegroundClassName)}>
            <RelativeTime timestamp={item.since} />
          </Text>
        </View>
      </RowPressable>
      {inPlace && opened !== null ? (
        <View className={props.open ? undefined : "hidden"}>
          <NukoDecision
            held={held}
            onOpen={() => props.onSelect(opens)}
            onShowNewer={
              newer === null
                ? null
                : () => {
                    wakeDecision(newer);
                    setOpened(newer);
                  }
            }
          />
        </View>
      ) : null}
      <DismissMessageAction item={item} pane={props.pane} />
    </View>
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

/**
 * Everything that waits on the owner across every Bot on every connected machine, newest first,
 * whatever machine the list below is filtered to. A row opens its Bot.
 */
export function NukoNeedsYou(props: {
  readonly pane: Pane;
  readonly onSelect: (thread: EnvironmentThreadShell) => void;
  /** Leaves out unread messages, for a list whose Bot rows already mark them. */
  readonly omitMessages?: boolean;
}) {
  const gt = useGT();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const groups = groupBots(shells);
  // Only machines with a Bot can hold a routine; sorted so the key is stable.
  const environmentIds = [...new Set(groups.bots.map((bot) => bot.environmentId))].sort();
  const approvals = useAtomValue(routineApprovalsAtom(JSON.stringify(environmentIds)));
  const questionsWaiting = useAtomValue(questionsWaitingAtom(JSON.stringify(environmentIds)));
  const workerRequests = useAtomValue(botsWorkerRequestsAtom(groups.bots));
  const [nextChangeAt, setNextChangeAt] = useState<number | null>(null);
  const [openRow, setOpenRow] = useState<OpenRow>("first");
  const now = useNow(nextChangeAt);
  const workerApprovals = nukoWorkerApprovalItems(groups, workerRequests, now);
  const linkedApprovals = nukoLinkedWorkerApprovalItems(groups, shells, now);
  const deadlines = [workerApprovals.nextChangeAt, linkedApprovals.nextChangeAt].filter(
    (time) => time !== null,
  );
  const deadline = deadlines.length === 0 ? null : Math.min(...deadlines);
  if (deadline !== nextChangeAt) setNextChangeAt(deadline);
  const items = nukoNeedsYou(
    groups,
    approvals,
    [...workerApprovals.items, ...linkedApprovals.items],
    questionsWaiting,
  ).filter((item) => !props.omitMessages || item.kind !== "message");
  const nextOpenRow = keepOpenRow(
    openRow,
    items.filter(nukoDecidesInPlace).map((item) => item.key),
  );
  if (nextOpenRow !== openRow) setOpenRow(nextOpenRow);
  if (items.length === 0) return null;
  const openKey = typeof nextOpenRow === "string" ? null : nextOpenRow.key;
  return (
    <View>
      <ThreadListSectionDivider label={gt`Needs you`} pane={props.pane} />
      {items.map((item) => (
        <NeedsYouRow
          key={item.key}
          item={item}
          pane={props.pane}
          open={item.key === openKey}
          onToggle={() => {
            wakeDecision(holdDecision(item));
            setOpenRow(item.key === openKey ? "none" : { key: item.key });
          }}
          onSelect={props.onSelect}
        />
      ))}
    </View>
  );
}
