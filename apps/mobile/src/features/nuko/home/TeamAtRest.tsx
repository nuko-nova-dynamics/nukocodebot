import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { View } from "react-native";
import Animated, { Easing, FadeInDown, ReduceMotion } from "react-native-reanimated";

import { BotAvatar } from "../../bots/BotAvatar";
import { useBotFidget } from "../../bots/useBotFidget";

type Shell = EnvironmentThreadShell;

const TEAM_MAX = 6;
const EASE_OUT = Easing.bezier(0.22, 1, 0.36, 1);
const arrive = (place: number) =>
  FadeInDown.delay(place * 55)
    .duration(320)
    .easing(EASE_OUT)
    .reduceMotion(ReduceMotion.System);

function Teammate(props: { readonly bot: Shell; readonly busy: boolean; readonly size: number }) {
  const { bot, busy, size } = props;
  const fidgeting = useBotFidget(!busy, 7000, 9000);
  return (
    <BotAvatar
      threadId={bot.id}
      choice={bot.botConfig?.avatar}
      state={busy ? "working" : "idle"}
      mood={busy ? "neutral" : "happy"}
      size={size}
      live={busy}
      act={fidgeting ? "idle" : null}
    />
  );
}

export function TeamAtRest(props: {
  readonly chief: Shell;
  readonly bots: ReadonlyArray<Shell>;
  readonly busy: ReadonlySet<string>;
}) {
  const { chief, busy } = props;
  const isBusy = (bot: Shell) => busy.has(bot.id) || threadRuntimeIsActive(bot.runtime);
  const others = props.bots
    .filter((bot) => bot.id !== chief.id)
    .sort((left, right) => Number(isBusy(right)) - Number(isBusy(left)))
    .slice(0, TEAM_MAX - 1);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="flex-row items-end gap-2.5"
    >
      <Animated.View entering={arrive(0)}>
        <Teammate bot={chief} busy={isBusy(chief)} size={84} />
      </Animated.View>
      {others.map((bot, index) => (
        <Animated.View key={bot.id} entering={arrive(index + 1)}>
          <Teammate bot={bot} busy={isBusy(bot)} size={40} />
        </Animated.View>
      ))}
    </View>
  );
}
