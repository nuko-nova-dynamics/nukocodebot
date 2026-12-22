import { Easing, LinearTransition, ReduceMotion } from "react-native-reanimated";

export const EASE_OUT = Easing.bezier(0.22, 1, 0.36, 1);
export const SETTLE = LinearTransition.duration(300)
  .easing(EASE_OUT)
  .reduceMotion(ReduceMotion.System);
