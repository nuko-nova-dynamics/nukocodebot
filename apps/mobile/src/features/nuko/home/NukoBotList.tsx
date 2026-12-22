import { homeDecisions } from "@t3tools/client-runtime/nuko/home-brief";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { RowPressable } from "../../../components/ui/RowPressable";
import { cn } from "../../../lib/cn";
import { botRowAppearance } from "../../bots/bot-row-appearance";
import type { HomeBotRow } from "../../bots/homeBots";
import { ThreadListSectionDivider } from "../../threads/thread-list-items";
import { useReadyChat } from "../chat/useReadyChat";
import { type BotAsk, asksByBot } from "./botAsks";
import { nukoBotRowView } from "./botHomeView";
import { nukoChiefFirst } from "./botRoster";
import { useLostMachines } from "./lostMachines";
import { type NukoBotSpeech, NukoBotMessageRow, NukoRosterSectionHeader } from "./NukoBotHome";
import { useWaitingRow } from "./OutOfSight";
import { useAskLine } from "./useAskLine";
import { useNukoBotRoster } from "./useNukoBotRoster";
import { useNukoDecisions } from "./useNukoDecisions";

type Pane = "screen" | "sidebar";
type RowProps = Omit<Parameters<typeof NukoBotMessageRow>[0], "speech">;

const NONE: ReadonlyArray<string> = [];
const EMPTY_LINE = "\u00a0";

function AskingBotRow(props: RowProps & { readonly ask: BotAsk }) {
  const { ask, ...row } = props;
  const statement = useAskLine(ask.first);
  useReadyChat(ask.first.bot);
  const text = statement || EMPTY_LINE;
  const view = useWaitingRow(row.row.key, {
    bot: row.row.bot,
    line: text,
    onOpen: row.onSelect,
  });
  return (
    <View ref={row.pane === "screen" ? view : undefined} collapsable={false}>
      <NukoBotMessageRow {...row} speech={{ text, more: ask.more }} />
    </View>
  );
}

function StoppedBotRow(props: RowProps & { readonly speech: NukoBotSpeech }) {
  const { row, pane, speech, onSelect } = props;
  const edge = { bot: row.bot, line: speech.text, stopped: true, onOpen: onSelect };
  const view = useWaitingRow(row.key, edge);
  return (
    <View ref={pane === "screen" ? view : undefined} collapsable={false}>
      <NukoBotMessageRow {...props} />
    </View>
  );
}

function NewBotRow(props: { readonly pane: Pane; readonly onPress: () => void }) {
  const gt = useGT();
  const appearance = botRowAppearance(props.pane, false);
  return (
    <RowPressable
      interactionClassName={appearance.interactionClassName}
      interactionOpacity={appearance.interactionOpacity}
      className={appearance.className}
      accessibilityRole="button"
      onPress={props.onPress}
    >
      <View
        className={cn(
          "min-h-14 flex-row items-center gap-3 py-2",
          props.pane === "sidebar" ? "px-3" : "px-5",
        )}
      >
        <View className="w-12 items-center">
          <SymbolView
            name="plus"
            size={20}
            tintColorClassName={appearance.mutedIconTintClassName}
            type="monochrome"
          />
        </View>
        <Text className={cn("text-base", appearance.mutedForegroundClassName)}>{gt`New Bot`}</Text>
      </View>
    </RowPressable>
  );
}

export function NukoBotList(props: {
  readonly rows: ReadonlyArray<HomeBotRow>;
  readonly pane: Pane;
  readonly selectedThreadKey: string | null;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
  readonly onNewBot: (() => void) | null;
}) {
  const gt = useGT();
  const { roster: arranged, menu, setCollapsed, sectionMenu } = useNukoBotRoster(props.rows);
  const roster = nukoChiefFirst(arranged, (row) => row.bot.botConfig?.chief === true);
  const lost = useLostMachines();
  const asks = asksByBot(
    homeDecisions(useNukoDecisions().queue, NONE).filter(({ bot }) => !lost.has(bot.environmentId)),
  );
  const askOf = (row: HomeBotRow) => asks.find((ask) => row.memberKeys.includes(ask.key)) ?? null;
  const stopped: NukoBotSpeech = {
    text: gt`Stopped. Open its chat to see what failed.`,
    more: 0,
  };
  const isStopped = (row: HomeBotRow) =>
    !lost.has(row.bot.environmentId) && nukoBotRowView(row).mark?.kind === "stopped";
  const speaking = (entries: ReadonlyArray<{ readonly bot: HomeBotRow }>) =>
    entries.filter(({ bot: row }) => askOf(row) !== null || isStopped(row));
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const sections = roster.sections.filter((section) => section.entries.length > 0);
  const folded = (section: { readonly collapsed: boolean }) =>
    setCollapsed !== null && section.collapsed;
  const rowsOf = (entries: ReadonlyArray<{ readonly bot: HomeBotRow }>): ReactNode =>
    entries.map(({ bot: row }) => {
      const shared = {
        row,
        pane: props.pane,
        selected:
          props.selectedThreadKey !== null && row.memberKeys.includes(props.selectedThreadKey),
        onSelect: props.onSelect,
        menu,
      };
      const ask = askOf(row);
      return ask !== null ? (
        <AskingBotRow key={row.key} {...shared} ask={ask} />
      ) : isStopped(row) ? (
        <StoppedBotRow key={row.key} {...shared} speech={stopped} />
      ) : (
        <NukoBotMessageRow key={row.key} {...shared} />
      );
    });
  return (
    <View className="pt-1">
      {rowsOf(roster.pinned)}
      {sections.map((section, index) => (
        <View key={section.id}>
          <NukoRosterSectionHeader
            name={section.name}
            count={section.entries.length}
            collapsed={folded(section)}
            pane={props.pane}
            onToggle={
              setCollapsed === null ? null : () => setCollapsed(section.id, !section.collapsed)
            }
            edit={
              sectionMenu === null
                ? null
                : {
                    id: section.id,
                    above: sections[index - 1]?.id ?? null,
                    below: sections[index + 1]?.id ?? null,
                    menu: sectionMenu,
                  }
            }
          />
          {rowsOf(folded(section) ? speaking(section.entries) : section.entries)}
        </View>
      ))}
      {sections.length > 0 && roster.unassigned.length > 0 ? (
        <ThreadListSectionDivider
          label={gt({ context: "Bots outside any section" })`Unassigned`}
          pane={props.pane}
        />
      ) : null}
      {rowsOf(roster.unassigned)}
      {roster.hidden.length === 0 ? null : (
        <View>
          <NukoRosterSectionHeader
            name={gt`Hidden Bots`}
            count={roster.hidden.length}
            collapsed={!hiddenOpen}
            pane={props.pane}
            onToggle={() => setHiddenOpen(!hiddenOpen)}
          />
          {rowsOf(hiddenOpen ? roster.hidden : speaking(roster.hidden))}
        </View>
      )}
      {props.onNewBot === null ? null : <NewBotRow pane={props.pane} onPress={props.onNewBot} />}
    </View>
  );
}
