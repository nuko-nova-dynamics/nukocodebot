import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { View } from "react-native";

import { NukoHomeActivity } from "./NukoHomeActivity";
import { NukoHomeDeck } from "./NukoHomeDeck";
import { useNukoDecisions } from "./useNukoDecisions";

export function NukoPhoneHome(props: {
  readonly pane: "screen" | "sidebar";
  readonly onSelect: (thread: EnvironmentThreadShell) => void;
  readonly onShowTop: () => void;
}) {
  const { groups, shellByKey, queue } = useNukoDecisions();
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
        pane={props.pane}
        onSelect={props.onSelect}
        onShowTop={props.onShowTop}
      />
      <NukoHomeActivity
        groups={groups}
        shellByKey={shellByKey}
        pane={props.pane}
        onSelect={props.onSelect}
      />
    </View>
  );
}
