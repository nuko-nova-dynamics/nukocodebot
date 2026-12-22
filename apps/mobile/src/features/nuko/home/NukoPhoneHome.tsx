import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { View } from "react-native";
import Animated from "react-native-reanimated";

import { DECK_SETTLE } from "./DeckCard";
import { ActivitySummary, NukoHomeActivity, useNukoActivity } from "./NukoHomeActivity";
import { NukoHomeDeck } from "./NukoHomeDeck";
import { useNukoDecisions } from "./useNukoDecisions";

export function NukoPhoneHome(props: {
  readonly pane: "screen" | "sidebar";
  readonly onSelect: (thread: EnvironmentThreadShell) => void;
  readonly onShowTop: () => void;
}) {
  const { groups, shellByKey, queue } = useNukoDecisions();
  const activity = useNukoActivity(groups, shellByKey);
  const { bots } = groups;
  if (bots.length === 0) return null;
  const chief =
    bots.find((bot) => bot.botConfig?.chief === true) ??
    bots.find((bot) => bot.pinnedAt != null) ??
    bots[0] ??
    null;
  return (
    <View>
      <NukoHomeDeck
        queue={queue}
        chief={chief}
        bots={bots}
        busy={new Set(activity.running.map((row) => row.bot.id))}
        summary={<ActivitySummary activity={activity} />}
        pane={props.pane}
        onSelect={props.onSelect}
        onShowTop={props.onShowTop}
      />
      <Animated.View layout={DECK_SETTLE}>
        <NukoHomeActivity
          activity={activity}
          shellByKey={shellByKey}
          pane={props.pane}
          onSelect={props.onSelect}
        />
      </Animated.View>
    </View>
  );
}
