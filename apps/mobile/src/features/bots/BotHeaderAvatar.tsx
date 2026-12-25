import { StackActions, useNavigation } from "@react-navigation/native";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { AppText as Text } from "../../components/ui/AppText";
import { useQuietThreadShell } from "../../state/entities";
import { BotAvatar } from "./BotAvatar";
import { BotAvatarFeedback } from "./BotAvatarFeedback";
import { resolveBotStatus, useBotBoard } from "./useBotBoard";
import { useBotAvatarReaction } from "./useBotAvatarReaction";
import { useBotPressGreet } from "./useBotFidget";

/**
 * A Bot's avatar in a thread's bar, showing what the Bot and its workers are doing, and playing
 * each change once.
 */
export function BotHeaderAvatar(props: {
  readonly botRef: ScopedThreadRef;
  readonly size?: number;
  readonly act?: "idle" | "greet" | null;
  /** In the Bot's own chat: perks up, shakes and dozes, as web's chat header avatar does. */
  readonly feedback?: boolean;
}) {
  const bot = useQuietThreadShell(props.botRef);
  const board = useBotBoard(props.botRef);
  const status = bot?.botConfig == null ? null : resolveBotStatus(bot, board);
  const reaction = useBotAvatarReaction(scopedThreadKey(props.botRef), status?.state ?? "idle");
  if (bot?.botConfig == null || status === null) return null;
  const size = props.size ?? 28;
  const avatar = (
    <BotAvatar
      threadId={bot.id}
      choice={bot.botConfig.avatar}
      state={reaction.pose}
      mood={status.mood}
      size={size}
      live={reaction.reacting}
      act={props.act ?? null}
    />
  );
  if (props.feedback !== true) return avatar;
  return (
    <BotAvatarFeedback
      threadId={bot.id}
      idle={status.state === "idle" && status.needsYou === 0}
      size={size}
      poked={props.act === "greet"}
    >
      {avatar}
    </BotAvatarFeedback>
  );
}

/**
 * A Bot chat's title: one glass pill with its avatar on its color and its name, opening its
 * details. One line, so the bar stays a clean bar.
 */
export function BotHeaderTitle(props: {
  readonly botRef: ScopedThreadRef;
  readonly accessibilityLabel: string;
  readonly onPress: () => void;
}) {
  // Read here, not passed in: iOS keeps the first title element it was given.
  const bot = useQuietThreadShell(props.botRef);
  const name = bot?.title ?? "";
  const { greeting, greet } = useBotPressGreet();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      hitSlop={4}
      onPress={() => {
        greet();
        props.onPress();
      }}
      className="max-w-60 active:opacity-70"
    >
      <GlassSurface chrome="none" style={{ borderRadius: 999 }}>
        <View className="flex-row items-center gap-1.5 py-1 ps-2 pe-2.5">
          <BotHeaderAvatar
            botRef={props.botRef}
            size={24}
            act={greeting ? "greet" : null}
            feedback
          />
          <Text className="shrink text-sm font-semibold text-header-foreground" numberOfLines={1}>
            {name}
          </Text>
          <SymbolView
            name="chevron.right"
            size={9}
            tintColorClassName="accent-header-foreground"
            type="monochrome"
          />
        </View>
      </GlassSurface>
    </Pressable>
  );
}

/** Drills into a Bot's thread, or one of its workers'; goes back when that is the page below. */
export function useOpenBotThread() {
  const navigation = useNavigation();
  return (target: ScopedThreadRef) => {
    const state = navigation.getState();
    const below = state === undefined ? undefined : state.routes[state.index - 1];
    const params = below?.params;
    if (
      below?.name === "Thread" &&
      params !== undefined &&
      "environmentId" in params &&
      params.environmentId === target.environmentId &&
      "threadId" in params &&
      params.threadId === target.threadId
    ) {
      navigation.goBack();
      return;
    }
    navigation.dispatch(
      StackActions.push("Thread", {
        environmentId: target.environmentId,
        threadId: target.threadId,
      }),
    );
  };
}
