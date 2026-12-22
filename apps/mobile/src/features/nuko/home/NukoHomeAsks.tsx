import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { View } from "react-native";
import Animated, { FadeOut, ReduceMotion } from "react-native-reanimated";

import { RelativeTime } from "../../../components/RelativeTime";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { RowPressable } from "../../../components/ui/RowPressable";
import { cn } from "../../../lib/cn";
import { BotAvatar } from "../../bots/BotAvatar";
import { SETTLE } from "./settle";
import { useDecisionStatement } from "./useDecisionStatement";

type Shell = EnvironmentThreadShell;
type Item = DeskItem<Shell>;

const LEAVE = FadeOut.duration(160).reduceMotion(ReduceMotion.System);

export interface BotAsk {
  readonly key: string;
  readonly first: Item;
  readonly more: number;
}

export function asksByBot(items: ReadonlyArray<Item>): ReadonlyArray<BotAsk> {
  const asks = new Map<string, BotAsk>();
  for (const item of items) {
    const key = scopedThreadKey(scopeThreadRef(item.bot.environmentId, item.bot.id));
    const ask = asks.get(key);
    asks.set(
      key,
      ask === undefined ? { key, first: item, more: 0 } : { ...ask, more: ask.more + 1 },
    );
  }
  return [...asks.values()];
}

function AskRow(props: {
  readonly ask: BotAsk;
  readonly gutter: string;
  readonly onSelect: (bot: Shell) => void;
}) {
  const gt = useGT();
  const { first, more } = props.ask;
  const statement = useDecisionStatement(first);
  const others =
    more === 0
      ? null
      : gt({
          context: "a Bot's row: how many further things it needs from the user",
        })`and ${{ count: more }} more`;
  return (
    <RowPressable
      interactionClassName="bg-row-hover"
      accessibilityRole="button"
      accessibilityLabel={[first.bot.title, statement, others]
        .filter((part) => part !== null)
        .join(", ")}
      accessibilityHint={gt`Opens the chat.`}
      onPress={() => props.onSelect(first.bot)}
    >
      <View className={cn("min-h-[72px] flex-row items-center gap-3.5 py-2.5", props.gutter)}>
        <BotAvatar
          threadId={first.bot.id}
          choice={first.bot.botConfig?.avatar}
          state="waiting"
          size={46}
          live
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row items-baseline gap-2">
            <Text
              className="min-w-0 shrink font-t3-bold text-base text-foreground"
              numberOfLines={1}
            >
              {first.bot.title}
            </Text>
            <Text className="shrink-0 text-sm text-foreground-muted">
              <RelativeTime timestamp={first.since} />
            </Text>
          </View>
          <Text className="text-base text-foreground-secondary" numberOfLines={2}>
            {statement}
          </Text>
          {others === null ? null : <Text className="text-sm text-foreground-muted">{others}</Text>}
        </View>
        <SymbolView
          name="chevron.right"
          size={13}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </View>
    </RowPressable>
  );
}

export function NukoHomeAsks(props: {
  readonly asks: ReadonlyArray<BotAsk>;
  readonly pane: "screen" | "sidebar";
  readonly onSelect: (bot: Shell) => void;
}) {
  return (
    <View>
      {props.asks.map((ask) => (
        <Animated.View key={ask.key} layout={SETTLE} exiting={LEAVE}>
          <AskRow
            ask={ask}
            gutter={props.pane === "sidebar" ? "px-3" : "px-5"}
            onSelect={props.onSelect}
          />
        </Animated.View>
      ))}
    </View>
  );
}
