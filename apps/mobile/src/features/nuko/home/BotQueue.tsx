import { deskDecisionKey, type DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { Pressable, ScrollView } from "react-native";
import Animated, {
  Easing,
  LinearTransition,
  ReduceMotion,
  useAnimatedStyle,
  useDerivedValue,
  withTiming,
  ZoomIn,
  ZoomOut,
} from "react-native-reanimated";

import { BotAvatar } from "../../bots/BotAvatar";
import { useBotFidget } from "../../bots/useBotFidget";
import { useDecisionStatement } from "./useDecisionStatement";

type Item = DeskItem<EnvironmentThreadShell>;

const FRONT = 58;
const BEHIND = 34;
const LINE_HEIGHT = 74;
const EASE_OUT = Easing.bezier(0.22, 1, 0.36, 1);
const WALK = LinearTransition.duration(420).easing(EASE_OUT).reduceMotion(ReduceMotion.System);
const ARRIVE = ZoomIn.duration(240).easing(EASE_OUT).reduceMotion(ReduceMotion.System);
const LEAVE = ZoomOut.duration(200).reduceMotion(ReduceMotion.System);
const GROW = { duration: 420, easing: EASE_OUT, reduceMotion: ReduceMotion.System };

function BotInLine(props: {
  readonly item: Item;
  readonly front: boolean;
  readonly answered: boolean;
  readonly skipped: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { item, front, answered } = props;
  const statement = useDecisionStatement(item);
  const fidgeting = useBotFidget(!front, 6000, 7000);
  const size = useDerivedValue(() => withTiming(front ? 1 : 0, GROW));
  const slotStyle = useAnimatedStyle(() => ({
    width: BEHIND + 14 + size.value * (FRONT - BEHIND),
  }));
  const bodyStyle = useAnimatedStyle(() => ({
    opacity: 0.78 + size.value * 0.22,
    transform: [{ scale: BEHIND / FRONT + size.value * (1 - BEHIND / FRONT) }],
  }));
  return (
    <Animated.View layout={WALK} entering={ARRIVE} exiting={LEAVE}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[
          item.bot.title,
          statement,
          props.skipped ? gt({ context: "a decision the user put off for now" })`Skipped` : null,
        ]
          .filter((part) => part !== null)
          .join(", ")}
        accessibilityState={{ selected: front }}
        disabled={front}
        onPress={props.onPress}
        className="active:opacity-60"
      >
        <Animated.View
          className="items-center justify-end"
          style={[{ height: LINE_HEIGHT }, slotStyle]}
        >
          <Animated.View style={[{ transformOrigin: "bottom" }, bodyStyle]}>
            <BotAvatar
              threadId={item.bot.id}
              choice={item.bot.botConfig?.avatar}
              state={answered ? "done" : "waiting"}
              mood={answered ? "happy" : "neutral"}
              size={FRONT}
              live={front}
              act={fidgeting ? "idle" : null}
            />
          </Animated.View>
        </Animated.View>
      </Pressable>
    </Animated.View>
  );
}

export function BotQueue(props: {
  readonly items: ReadonlyArray<Item>;
  readonly answered: boolean;
  readonly skipped: ReadonlyArray<string>;
  readonly gutter: number;
  readonly onPick: (decision: string) => void;
}) {
  const gt = useGT();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      accessibilityLabel={gt`Waiting`}
      className="z-10 -mt-2 -mb-1.5 overflow-visible"
      contentContainerStyle={{ paddingHorizontal: props.gutter }}
    >
      {props.items.map((item, index) => {
        const key = deskDecisionKey(item);
        return (
          <BotInLine
            key={key}
            item={item}
            front={index === 0}
            answered={index === 0 && props.answered}
            skipped={props.skipped.includes(key)}
            onPress={() => props.onPick(key)}
          />
        );
      })}
    </ScrollView>
  );
}
