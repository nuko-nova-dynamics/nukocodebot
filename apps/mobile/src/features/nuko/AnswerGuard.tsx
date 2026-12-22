import {
  requestSleeps,
  subscribeAnswerGuard,
  wakeRequest,
} from "@t3tools/client-runtime/nuko/answer-guard";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { type ReactNode, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";

import { cn } from "../../lib/cn";

export function AnswerGuard(props: {
  readonly request: string;
  readonly open?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { request, open = true } = props;
  const asleep = useSyncExternalStore(subscribeAnswerGuard, () => requestSleeps(request)) && open;
  return (
    <View>
      <View
        pointerEvents={asleep ? "none" : "auto"}
        accessibilityElementsHidden={asleep}
        importantForAccessibility={asleep ? "no-hide-descendants" : "auto"}
        className={cn(props.className, asleep && "opacity-50")}
      >
        {props.children}
      </View>
      {asleep ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt({
            context: "button over a request that waits a moment after another one was answered",
          })`Answer this one`}
          className="absolute inset-0"
          onPress={() => {
            void Haptics.selectionAsync();
            wakeRequest(request);
          }}
        />
      ) : null}
    </View>
  );
}
