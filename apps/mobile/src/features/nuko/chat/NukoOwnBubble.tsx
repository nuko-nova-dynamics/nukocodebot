import { View } from "react-native";
import Animated, { FadeInDown, ReduceMotion } from "react-native-reanimated";

import { AppText as Text } from "../../../components/ui/AppText";
import { useUniwindTheme } from "../../../lib/useUniwindTheme";
import { nukoTintedBubble } from "./bubbleTint";
import { EASE_OUT } from "../home/settle";

const SAID = FadeInDown.delay(180).duration(260).easing(EASE_OUT).reduceMotion(ReduceMotion.System);

export function NukoOwnBubble(props: {
  readonly bot: Parameters<typeof nukoTintedBubble>[0];
  readonly text: string;
}) {
  const theme = useUniwindTheme();
  return (
    <Animated.View entering={SAID} className="mb-2 items-end px-1">
      <View
        className="max-w-[85%] rounded-[20px] px-3.5 py-2.5"
        style={{ backgroundColor: nukoTintedBubble(props.bot, theme, true) }}
      >
        <Text selectable className="text-base text-user-bubble-foreground">
          {props.text}
        </Text>
      </View>
    </Animated.View>
  );
}
