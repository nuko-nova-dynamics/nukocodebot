import { useAtomValue } from "@effect/atom-react";
import { nukoNeedsYou, type NukoNeedsYouItem } from "@t3tools/client-runtime/nuko/bot-chain";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { ThreadListV2SectionDivider } from "../threads/thread-list-v2-items";
import { THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME } from "../threads/thread-list-v2-row-appearance";
import { BotAvatar } from "../bots/BotAvatar";
import { botRowAppearance } from "../bots/bot-row-appearance";
import { environmentThreadShells } from "../../state/threads";
import { routineApprovalsAtom } from "./routines/routinesState";

type Pane = "screen" | "sidebar";

// One step of the reporting tree; a few levels still leave room for the name.
const INDENT = 16;

/** Shifts a Bot row's avatar right by its depth in the reporting tree. */
export function nukoTreeIndent(depth: number | undefined, avatar: ReactNode): ReactNode {
  if (depth === undefined || depth === 0) return avatar;
  return <View style={{ marginStart: depth * INDENT }}>{avatar}</View>;
}

/** The title Julio gave a Bot, after its name. */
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

function NeedsYouRow(props: {
  readonly item: NukoNeedsYouItem<EnvironmentThreadShell>;
  readonly pane: Pane;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const appearance = botRowAppearance(props.pane, false);
  const { bot, worker, kind } = props.item;
  const detail =
    kind === "routine"
      ? gt('Routine "{title}" waits for your OK', { title: props.item.routine?.title ?? "" })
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
              : gt("Asks you something");
  return (
    <RowPressable
      interactionClassName={appearance.interactionClassName}
      interactionOpacity={appearance.interactionOpacity}
      className={appearance.className}
      accessibilityRole="button"
      accessibilityLabel={`${bot.title}, ${detail}`}
      onPress={() => props.onSelect(bot)}
    >
      <View
        className={cn(
          THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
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
          <Text className={cn("text-xs", appearance.mutedForegroundClassName)} numberOfLines={1}>
            {detail}
          </Text>
        </View>
        <Text className={cn("shrink-0 text-xs", appearance.mutedForegroundClassName)}>
          <RelativeTime timestamp={props.item.since} />
        </Text>
      </View>
    </RowPressable>
  );
}

/**
 * Everything that waits on Julio across every Bot on every connected machine, newest first,
 * whatever machine the list below is filtered to. A row opens its Bot.
 */
export function NukoNeedsYou(props: {
  readonly pane: Pane;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const groups = groupBots(useAtomValue(environmentThreadShells.quietThreadShellsAtom));
  // Only machines with a Bot can hold a routine; sorted so the key is stable.
  const environmentIds = [...new Set(groups.bots.map((bot) => bot.environmentId))].sort();
  const approvals = useAtomValue(routineApprovalsAtom(JSON.stringify(environmentIds)));
  const items = nukoNeedsYou(groups, approvals);
  if (items.length === 0) return null;
  return (
    <View>
      <ThreadListV2SectionDivider label={gt("Needs you")} pane={props.pane} />
      {items.map((item) => (
        <NeedsYouRow key={item.key} item={item} pane={props.pane} onSelect={props.onSelect} />
      ))}
    </View>
  );
}
