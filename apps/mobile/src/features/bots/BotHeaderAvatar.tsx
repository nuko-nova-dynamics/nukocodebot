import { StackActions, useNavigation } from "@react-navigation/native";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { AppText as Text } from "../../components/ui/AppText";
import { useQuietThreadShell } from "../../state/entities";
import { BotAvatar } from "./BotAvatar";
import { resolveBotStatus, useBotBoard } from "./useBotBoard";
import { useBotAvatarReaction } from "./useBotAvatarReaction";
import { botAvatarFor } from "@t3tools/client-runtime/state/bot-avatar";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { nukoAvatarPlateColor } from "../nuko/home/botHomeView";

/**
 * A Bot's avatar in a thread's bar, showing what the Bot and its workers are doing, and playing
 * each change once.
 */
export function BotHeaderAvatar(props: {
  readonly botRef: ScopedThreadRef;
  readonly size?: number;
}) {
  const bot = useQuietThreadShell(props.botRef);
  const board = useBotBoard(props.botRef);
  const status = bot?.botConfig == null ? null : resolveBotStatus(bot, board);
  const reaction = useBotAvatarReaction(scopedThreadKey(props.botRef), status?.state ?? "idle");
  if (bot?.botConfig == null || status === null) return null;
  return (
    <BotAvatar
      threadId={bot.id}
      choice={bot.botConfig.avatar}
      state={reaction.pose}
      mood={status.mood}
      size={props.size ?? 28}
      live={reaction.reacting}
    />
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
  const { themeAppearance } = useAppearancePreferences();
  const plate = nukoAvatarPlateColor(
    botAvatarFor(props.botRef.threadId, bot?.botConfig?.avatar).color,
    themeAppearance,
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      hitSlop={4}
      onPress={props.onPress}
      className="max-w-60 active:opacity-70"
    >
      <GlassSurface chrome="none" style={{ borderRadius: 999 }}>
        <View className="flex-row items-center gap-1.5 py-1 ps-1 pe-2.5">
          <View
            className="size-7 items-center justify-center rounded-full"
            style={{ backgroundColor: plate }}
          >
            <BotHeaderAvatar botRef={props.botRef} size={20} />
          </View>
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
