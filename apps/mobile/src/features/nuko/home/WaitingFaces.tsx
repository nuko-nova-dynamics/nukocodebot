import { homeDecisions } from "@t3tools/client-runtime/nuko/home-brief";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useState } from "react";
import { Platform, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { BotAvatar } from "../../bots/BotAvatar";
import { asksByBot, type BotAsk } from "./botAsks";
import { FACE, facesBeside, GAP } from "./facesBeside";
import { useLostMachines } from "./lostMachines";
import { useWaitingRow } from "./OutOfSight";
import { useAskLine } from "./useAskLine";
import { useNukoDecisions } from "./useNukoDecisions";

const NONE: ReadonlyArray<string> = [];
const NATIVE_SWITCH_LABEL = { fontSize: 13, lineHeight: 16 };

export function useWaitingBots(): ReadonlyArray<BotAsk> {
  const lost = useLostMachines();
  return asksByBot(homeDecisions(useNukoDecisions().queue, NONE)).filter(
    ({ first }) => !lost.has(first.bot.environmentId),
  );
}

export function WaitingAtSwitch(props: {
  readonly ask: BotAsk;
  readonly onOpen: (bot: EnvironmentThreadShell) => void;
}) {
  const { first, key } = props.ask;
  const view = useWaitingRow(key, {
    bot: first.bot,
    line: useAskLine(first),
    onOpen: props.onOpen,
    covers: 0,
  });
  return <View ref={view} collapsable={false} className="absolute inset-0" />;
}

export function WaitingFaces(props: {
  readonly label: string;
  readonly spoken: string;
  readonly bots: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const [half, setHalf] = useState(0);
  const [label, setLabel] = useState(0);
  const ios = Platform.OS === "ios";
  return (
    <View
      className="flex-1 flex-row items-center justify-center"
      onLayout={(event) => setHalf(event.nativeEvent.layout.width)}
    >
      <Text
        aria-hidden
        textRole="footnote"
        className="font-t3-bold opacity-0"
        numberOfLines={1}
        allowFontScaling={!ios}
        style={ios ? NATIVE_SWITCH_LABEL : undefined}
        onLayout={(event) => setLabel(event.nativeEvent.layout.width)}
      >
        {props.label}
      </Text>
      {half === 0 || label === 0 ? null : (
        <View
          accessible
          accessibilityLabel={props.spoken}
          className="absolute flex-row gap-0.5"
          style={{ start: (half + label) / 2 + GAP }}
        >
          {props.bots.slice(0, facesBeside(half, label)).map((bot) => (
            <BotAvatar
              key={`${bot.environmentId}:${bot.id}`}
              threadId={bot.id}
              choice={bot.botConfig?.avatar}
              state="idle"
              size={FACE}
            />
          ))}
        </View>
      )}
    </View>
  );
}
