import { homeDecisions } from "@t3tools/client-runtime/nuko/home-brief";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { View } from "react-native";

import { BotAvatar } from "../../bots/BotAvatar";
import { asksByBot, type BotAsk } from "./botAsks";
import { useLostMachines } from "./lostMachines";
import { useWaitingRow } from "./OutOfSight";
import { useAskLine } from "./useAskLine";
import { useNukoDecisions } from "./useNukoDecisions";

const NONE: ReadonlyArray<string> = [];
const FACES = 3;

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

export function WaitingFaces(props: { readonly bots: ReadonlyArray<EnvironmentThreadShell> }) {
  return (
    <View className="flex-row gap-0.5">
      {props.bots.slice(0, FACES).map((bot) => (
        <BotAvatar
          key={`${bot.environmentId}:${bot.id}`}
          threadId={bot.id}
          choice={bot.botConfig?.avatar}
          state="idle"
          size={20}
        />
      ))}
    </View>
  );
}
