import {
  type NukoTeam,
  type NukoTeamEntry,
  nukoTeams,
} from "@t3tools/client-runtime/nuko/bot-teams";
import { homeDecisions } from "@t3tools/client-runtime/nuko/home-brief";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { View } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import { type AppSymbolName, SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { RowPressable } from "../../../components/ui/RowPressable";
import { cn } from "../../../lib/cn";
import { useStableCallback } from "../../../lib/useStableCallback";
import { botRowAppearance } from "../../bots/bot-row-appearance";
import type { HomeBotRow } from "../../bots/homeBots";
import { ThreadListSectionDivider } from "../../threads/thread-list-items";
import { useReadyChat } from "../chat/useReadyChat";
import { type BotAsk, asksByBot } from "./botAsks";
import { nukoBotRowView } from "./botHomeView";
import { nukoTeamLines } from "./botRoster";
import { useLostMachines } from "./lostMachines";
import { type NukoBotSpeech, NukoBotMessageRow, NukoRosterSectionHeader } from "./NukoBotHome";
import { nukoRowInset, NukoTeamFrame } from "./NukoTeamFrame";
import { useWaitingRow } from "./OutOfSight";
import { useAskLine } from "./useAskLine";
import { useFoldedTeams } from "./useFoldedTeams";
import { useNukoBotRoster } from "./useNukoBotRoster";
import { useNukoDecisions } from "./useNukoDecisions";

type Pane = "screen" | "sidebar";
type RowProps = Omit<Parameters<typeof NukoBotMessageRow>[0], "speech">;

const NONE: ReadonlyArray<string> = [];
const EMPTY_LINE = "\u00a0";

export function AskingBotRow(props: RowProps & { readonly ask: BotAsk }) {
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

export function useAskOf(): (row: HomeBotRow) => BotAsk | null {
  const lost = useLostMachines();
  const asks = asksByBot(
    homeDecisions(useNukoDecisions().queue, NONE).filter(({ bot }) => !lost.has(bot.environmentId)),
  );
  return (row) => asks.find((ask) => row.memberKeys.includes(ask.key)) ?? null;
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

function NewButton(props: {
  readonly pane: Pane;
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly onPress: () => void;
}) {
  const appearance = botRowAppearance(props.pane, false);
  return (
    <RowPressable
      interactionClassName={appearance.interactionClassName}
      interactionOpacity={appearance.interactionOpacity}
      className={cn("shrink", appearance.className)}
      accessibilityRole="button"
      onPress={props.onPress}
    >
      <View
        className={cn(
          "min-h-14 flex-row items-center gap-3 py-2",
          props.pane === "sidebar" ? "px-3" : "px-5",
        )}
      >
        <SymbolView
          name={props.icon}
          size={20}
          tintColorClassName={appearance.mutedIconTintClassName}
          type="monochrome"
        />
        <Text
          className={cn("shrink text-base", appearance.mutedForegroundClassName)}
          numberOfLines={1}
        >
          {props.label}
        </Text>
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
  const { teams: roster, lead, menu, setCollapsed, sectionMenu } = useNukoBotRoster(props.rows);
  const { folded: foldedTeams, toggleTeam } = useFoldedTeams();
  const openRowRef = useRef<SwipeableMethods | null>(null);
  const onSwipeOpen = useStableCallback((row: SwipeableMethods) => {
    if (openRowRef.current !== row) openRowRef.current?.close();
    openRowRef.current = row;
  });
  const lost = useLostMachines();
  const askOf = useAskOf();
  const stopped: NukoBotSpeech = {
    text: gt`Stopped. Open its chat to see what failed.`,
    more: 0,
  };
  const isStopped = (row: HomeBotRow) =>
    !lost.has(row.bot.environmentId) && nukoBotRowView(row).mark?.kind === "stopped";
  const speaking = new Set(
    props.rows.filter((row) => askOf(row) !== null || isStopped(row)).map((row) => row.key),
  );
  const [hiddenOpen, setHiddenOpen] = useState(false);
  if (roster === null) return null;
  const { sections } = roster;
  const folded = (section: { readonly collapsed: boolean }) =>
    setCollapsed !== null && section.collapsed;
  const rowOf = (row: HomeBotRow, place: Partial<RowProps> = {}): ReactNode => {
    const shared = {
      row,
      pane: props.pane,
      selected:
        props.selectedThreadKey !== null && row.memberKeys.includes(props.selectedThreadKey),
      onSelect: props.onSelect,
      menu,
      ...place,
    };
    const ask = askOf(row);
    return ask !== null ? (
      <AskingBotRow key={row.key} {...shared} ask={ask} />
    ) : isStopped(row) ? (
      <StoppedBotRow key={row.key} {...shared} speech={stopped} />
    ) : (
      <NukoBotMessageRow key={row.key} {...shared} />
    );
  };
  const linesOf = (teams: ReadonlyArray<NukoTeam<HomeBotRow>>): ReactNode =>
    nukoTeamLines(teams).map((line) => (
      <NukoTeamFrame
        key={line.team.entry.key}
        line={line}
        pane={props.pane}
        menu={menu}
        onSwipeOpen={onSwipeOpen}
        onToggleTeam={toggleTeam}
      >
        {rowOf(line.team.entry.bot, {
          team: line.team,
          nested: line.depth > 0,
          startInset: nukoRowInset(line.depth, props.pane),
        })}
      </NukoTeamFrame>
    ));
  const rowsOf = (entries: ReadonlyArray<NukoTeamEntry<HomeBotRow>>, closed = false) =>
    linesOf(nukoTeams(entries, { folded: foldedTeams, speaking, closed }));
  const newGroup = () =>
    Dialog.prompt({
      title: gt`New group`,
      initialValue: "",
      placeholder: gt`Group name`,
      confirmText: gt({ context: "verb, makes a group of Bots" })`Create`,
      onConfirm: (name) => sectionMenu?.create(name),
    });
  return (
    <View className="pt-1">
      {lead === null ? null : rowOf(lead)}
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
          {section.entries.length === 0 && !folded(section) ? (
            <Text
              className={cn(
                "py-2 text-sm",
                props.pane === "sidebar"
                  ? "px-3 text-drawer-foreground-muted"
                  : "px-5 text-foreground-muted",
              )}
            >
              {gt`Touch and hold a Bot to move it here.`}
            </Text>
          ) : null}
          {rowsOf(section.entries, folded(section))}
        </View>
      ))}
      {sections.length > 0 && roster.unassigned.length > 0 ? (
        <ThreadListSectionDivider
          label={gt({
            context: "heading: the Bots that are in none of the user's groups",
          })`Other Bots`}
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
          {rowsOf(roster.hidden, !hiddenOpen)}
        </View>
      )}
      <View className="flex-row">
        {props.onNewBot === null ? null : (
          <NewButton pane={props.pane} icon="plus" label={gt`New Bot`} onPress={props.onNewBot} />
        )}
        {sectionMenu === null ? null : (
          <NewButton
            pane={props.pane}
            icon="folder.badge.plus"
            label={gt`New group`}
            onPress={newGroup}
          />
        )}
      </View>
    </View>
  );
}
