import { useIsFocused } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { AppState } from "react-native";

const ARRIVING_MS = 1_500;

const same = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((key, index) => key === right[index]);

export function useSteadyOrder(current: ReadonlyArray<string>): ReadonlyArray<string> {
  const focused = useIsFocused();
  const [arriving, setArriving] = useState(true);
  const [held, setHeld] = useState(current);
  if ((!focused || arriving) && !same(held, current)) setHeld(current);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the order may change only while the app is away or its Bots are still arriving
  useEffect(() => {
    let timer = setTimeout(() => setArriving(false), ARRIVING_MS);
    const subscription = AppState.addEventListener("change", (state) => {
      clearTimeout(timer);
      if (state === "background") setArriving(true);
      if (state === "active") timer = setTimeout(() => setArriving(false), ARRIVING_MS);
    });
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
  }, []);
  return held;
}
