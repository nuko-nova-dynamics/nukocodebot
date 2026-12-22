import { homeDecisions } from "@t3tools/client-runtime/nuko/home-brief";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import Animated from "react-native-reanimated";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { cn } from "../../../lib/cn";
import { CountedHeadline } from "./CountedHeadline";
import { ActivitySummary, NukoHomeActivity, useNukoActivity } from "./NukoHomeActivity";
import { asksByBot, NukoHomeAsks } from "./NukoHomeAsks";
import { SETTLE } from "./settle";
import { TeamAtRest } from "./TeamAtRest";
import { useNukoDecisions } from "./useNukoDecisions";

type Shell = EnvironmentThreadShell;

const NONE: ReadonlyArray<string> = [];

export function NukoPhoneHome(props: {
  readonly pane: "screen" | "sidebar";
  readonly onSelect: (thread: Shell) => void;
}) {
  const gt = useGT();
  const { groups, shellByKey, queue } = useNukoDecisions();
  const activity = useNukoActivity(groups, shellByKey);
  const [activityOpen, setActivityOpen] = useState(false);
  const { bots } = groups;
  if (bots.length === 0) return null;
  const asks = asksByBot(homeDecisions(queue, NONE));
  const chief =
    bots.find((bot) => bot.botConfig?.chief === true) ??
    bots.find((bot) => bot.pinnedAt != null) ??
    bots[0]!;
  const hasActivity =
    activity.failures.length + activity.running.length + activity.finished.length > 0;
  return (
    <View className="pb-2">
      <View className={cn("pt-2 pb-1", props.pane === "sidebar" ? "px-3" : "px-5")}>
        {asks.length > 0 ? null : (
          <View className="pt-1 pb-3">
            <TeamAtRest
              chief={chief}
              bots={bots}
              busy={new Set(activity.running.map((row) => row.bot.id))}
            />
          </View>
        )}
        <CountedHeadline
          count={asks.length}
          text={
            asks.length === 0
              ? gt`Nothing needs you right now.`
              : gt`${plural({ count: asks.length }, { one: part`One Bot needs you.`, other: part`${{ count: asks.length }} Bots need you.` })}`
          }
        />
        {hasActivity ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: activityOpen }}
            hitSlop={8}
            onPress={() => setActivityOpen(!activityOpen)}
            className="min-h-8 flex-row items-center gap-2 self-start pt-1 active:opacity-60"
          >
            <ActivitySummary activity={activity} />
            <SymbolView
              name={activityOpen ? "chevron.up" : "chevron.down"}
              size={12}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
        ) : null}
      </View>
      {activityOpen ? (
        <NukoHomeActivity
          activity={activity}
          shellByKey={shellByKey}
          pane={props.pane}
          onSelect={props.onSelect}
        />
      ) : null}
      <Animated.View layout={SETTLE}>
        <NukoHomeAsks asks={asks} pane={props.pane} onSelect={props.onSelect} />
      </Animated.View>
    </View>
  );
}
