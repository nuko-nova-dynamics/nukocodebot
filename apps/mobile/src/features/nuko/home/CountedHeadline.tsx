import { View } from "react-native";
import Animated, {
  Easing,
  FadeInDown,
  FadeOutUp,
  LayoutAnimationConfig,
  LinearTransition,
  ReduceMotion,
} from "react-native-reanimated";

import { AppText as Text } from "../../../components/ui/AppText";

const EASE_OUT = Easing.bezier(0.22, 1, 0.36, 1);
const ROLL_IN = FadeInDown.duration(260).easing(EASE_OUT).reduceMotion(ReduceMotion.System);
const ROLL_OUT = FadeOutUp.duration(200).reduceMotion(ReduceMotion.System);
const MAKE_ROOM = LinearTransition.duration(220).reduceMotion(ReduceMotion.System);
const TYPE = "font-t3-bold text-3xl text-foreground";

export function CountedHeadline(props: { readonly count: number; readonly text: string }) {
  const digits = String(props.count);
  const at = props.text.indexOf(digits);
  if (at < 0)
    return (
      <Text accessibilityRole="header" className={TYPE}>
        {props.text}
      </Text>
    );
  const before = props.text.slice(0, at).trimEnd();
  const after = props.text.slice(at + digits.length).trimStart();
  return (
    <LayoutAnimationConfig skipEntering>
      <View
        accessible
        accessibilityRole="header"
        accessibilityLabel={props.text}
        className="flex-row flex-wrap items-baseline gap-x-2"
      >
        {before === "" ? null : <Text className={TYPE}>{before}</Text>}
        <Animated.View key={digits} entering={ROLL_IN} exiting={ROLL_OUT}>
          <Text className={TYPE}>{digits}</Text>
        </Animated.View>
        {after === "" ? null : (
          <Animated.View layout={MAKE_ROOM} className="shrink">
            <Text className={TYPE}>{after}</Text>
          </Animated.View>
        )}
      </View>
    </LayoutAnimationConfig>
  );
}
