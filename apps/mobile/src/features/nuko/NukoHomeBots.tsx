import { type NukoNeedsYouItem } from "@t3tools/client-runtime/nuko/bot-chain";
import { tapRequest } from "@t3tools/client-runtime/nuko/answer-guard";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { part, plural, useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { THREAD_LIST_ROW_CONTENT_CLASS_NAME } from "../threads/thread-list-row-appearance";
import { BotAvatar } from "../bots/BotAvatar";
import { botRowAppearance } from "../bots/bot-row-appearance";
import { type HeldDecision, heldInRow, openedInRow } from "./home/heldDecision";
import { nukoDecidesInPlace, NukoDecision } from "./home/NukoDecision";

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
  if (id !== undefined) tapRequest(id);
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
    </View>
  );
}
