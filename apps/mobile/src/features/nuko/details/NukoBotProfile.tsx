import { routinesForBot } from "@t3tools/client-runtime/nuko/routines";
import type { BotAvatarStatus } from "@t3tools/client-runtime/state/bot-avatar";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { BotWorkersBoard } from "@t3tools/client-runtime/state/thread-grouping";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import Animated, { ReduceMotion, ZoomIn } from "react-native-reanimated";

import { AppText as Text } from "../../../components/ui/AppText";
import { useEnvironmentQuery } from "../../../state/query";
import { resolveBotStatus } from "../../bots/useBotBoard";
import { useBotPressGreet, useBotScreenActive } from "../../bots/useBotFidget";
import { NukoAvatarPlate } from "../home/NukoBotHome";
import { routineEnvironment } from "../routines/routinesState";

/** What the rows of a Bot's details say before they are opened. */
export function useNukoBotDetailsFacts(
  bot: EnvironmentThreadShell,
  botRef: ScopedThreadRef,
  board: BotWorkersBoard<EnvironmentThreadShell>,
) {
  const gt = useGT();
  const live = useEnvironmentQuery(
    routineEnvironment.live({ environmentId: botRef.environmentId, input: {} }),
  );
  const status = resolveBotStatus(bot, board);
  const routines = live.data === null ? null : routinesForBot(live.data, botRef.threadId);
  return {
    status,
    routinesOn:
      routines === null ? null : routines.filter((routine) => routine.task.enabled).length,
    computer:
      status.state === "thinking" || status.state === "working"
        ? gt({ context: "a Bot's computer is in use" })`Working`
        : status.state === "blocked"
          ? gt({ context: "a Bot's status: it failed and stopped" })`Stopped`
          : gt({ context: "a Bot's computer is not in use" })`Idle`,
    projects: bot.botConfig?.projects?.length ?? 0,
  };
}

// The avatar springs up as the page opens, as if the Bot steps forward.
const AVATAR_ENTER = ZoomIn.springify()
  .damping(13)
  .stiffness(170)
  .reduceMotion(ReduceMotion.System);

/** The top of a Bot's details: its avatar large, its name and title, and Edit. */
export function NukoBotProfile(props: {
  readonly bot: EnvironmentThreadShell;
  readonly status: BotAvatarStatus;
  readonly canWrite: boolean;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const title = props.bot.botConfig?.title;
  const screenActive = useBotScreenActive();
  const { greeting, greet } = useBotPressGreet();
  const loopBusy =
    screenActive && (props.status.state === "working" || props.status.state === "waiting");
  return (
    <View className="items-center gap-1.5 pt-2 pb-5">
      <Animated.View entering={AVATAR_ENTER}>
        <Pressable accessibilityRole="button" accessibilityLabel={props.bot.title} onPress={greet}>
          <NukoAvatarPlate
            bot={props.bot}
            status={props.status}
            size={112}
            fidget
            greet={greeting}
            live={loopBusy}
          />
        </Pressable>
      </Animated.View>
      <Text
        role="heading"
        className="mt-2 text-center text-2xl font-semibold text-foreground"
        numberOfLines={2}
      >
        {props.bot.title}
      </Text>
      {title === undefined ? null : (
        <Text className="text-center text-sm text-foreground-muted" numberOfLines={1}>
          {title}
        </Text>
      )}
      {props.canWrite ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Edit ${{ name: props.bot.title }}`}
          onPress={props.onEdit}
          hitSlop={8}
          className="mt-1 rounded-full bg-user-bubble px-4 py-1.5 active:opacity-70"
        >
          <Text className="text-sm font-t3-medium text-foreground">
            {gt({ context: "button that edits a Bot's look and place" })`Edit`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
