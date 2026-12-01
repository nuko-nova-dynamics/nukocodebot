import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { ThreadListV2SectionDivider } from "../threads/thread-list-v2-items";
import { THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME } from "../threads/thread-list-v2-row-appearance";
import { botRowAppearance } from "./bot-row-appearance";
import type { HomeBotRow } from "./homeBots";
import { useBotMachines } from "./new-bot";
import { NukoNeedsYou } from "../nuko/NukoHomeBots"; // nuko:
import { NukoStandbyOnlyRows } from "../nuko/standby/NukoStandbyChat"; // nuko:
import {
  NukoBotMessageRow,
  NukoPinnedBots,
  NukoRosterSectionHeader,
} from "../nuko/home/NukoBotHome";
import { useNukoBotRoster } from "../nuko/home/useNukoBotRoster";

type Pane = "screen" | "sidebar";

const AVATAR_SIZE = 48;

function NewBotRow(props: { readonly pane: Pane; readonly onPress: () => void }) {
  const gt = useGT();
  const sidebarPane = props.pane === "sidebar";
  const appearance = botRowAppearance(props.pane, false);
  return (
    <RowPressable
      interactionClassName={appearance.interactionClassName}
      className={appearance.className}
      accessibilityRole="button"
      accessibilityLabel={gt("New Bot")}
      onPress={props.onPress}
    >
      <View
        className={cn(
          THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
          "min-h-[44px] flex-row items-center gap-3 py-2",
          sidebarPane && "px-3",
        )}
      >
        <View className="items-center justify-center" style={{ width: AVATAR_SIZE }}>
          <SymbolView
            name="plus"
            size={16}
            tintColorClassName={appearance.mutedIconTintClassName}
            type="monochrome"
          />
        </View>
        <Text className={cn("text-base", appearance.mutedForegroundClassName)} numberOfLines={1}>
          {gt("New Bot")}
        </Text>
      </View>
    </RowPressable>
  );
}

/**
 * Every Bot, as the user arranged them on any of their machines: pinned Bots as tiles, then each
 * of their sections, then the rest in reporting order, and the hidden ones folded at the end.
 */
function NukoBotRoster(props: {
  readonly rows: ReadonlyArray<HomeBotRow>;
  readonly pane: Pane;
  readonly selectedThreadKey: string | null;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const { roster, menu, setCollapsed } = useNukoBotRoster(props.rows);
  const sections = roster.sections.filter((section) => section.entries.length > 0);
  const rest = roster.unassigned;
  // Hidden Bots stay reachable on the phone, folded away as on desktop.
  const [hiddenOpen, setHiddenOpen] = useState(false);
  // A phone that cannot save the layout cannot fold a section, so it shows every one open.
  const folded = (section: { readonly collapsed: boolean }) =>
    setCollapsed !== null && section.collapsed;
  const rowsOf = (entries: ReadonlyArray<{ readonly bot: HomeBotRow }>) =>
    entries.map(({ bot: row }) => (
      <NukoBotMessageRow
        key={row.key}
        row={row}
        pane={props.pane}
        selected={
          props.selectedThreadKey !== null && row.memberKeys.includes(props.selectedThreadKey)
        }
        onSelect={props.onSelect}
        menu={menu}
      />
    ));
  if (roster.pinned.length + sections.length + rest.length + roster.hidden.length === 0) {
    return null;
  }
  return (
    <>
      {roster.pinned.length > 0 || sections.length === 0 ? (
        <ThreadListV2SectionDivider label={gt("Bots")} pane={props.pane} />
      ) : null}
      <NukoPinnedBots
        rows={roster.pinned.map((entry) => entry.bot)}
        pane={props.pane}
        selectedThreadKey={props.selectedThreadKey}
        onSelect={props.onSelect}
        menu={menu}
      />
      {sections.map((section) => (
        <View key={section.id}>
          <NukoRosterSectionHeader
            name={section.name}
            count={section.entries.length}
            collapsed={folded(section)}
            pane={props.pane}
            onToggle={
              setCollapsed === null ? null : () => setCollapsed(section.id, !section.collapsed)
            }
          />
          {folded(section) ? null : rowsOf(section.entries)}
        </View>
      ))}
      {sections.length > 0 && rest.length > 0 ? (
        <ThreadListV2SectionDivider
          label={gt("Unassigned", { $context: "Bots outside any section" })}
          pane={props.pane}
        />
      ) : null}
      {rowsOf(rest)}
      {roster.hidden.length === 0 ? null : (
        <View>
          <NukoRosterSectionHeader
            name={gt("Hidden Bots")}
            count={roster.hidden.length}
            collapsed={!hiddenOpen}
            pane={props.pane}
            onToggle={() => setHiddenOpen(!hiddenOpen)}
          />
          {hiddenOpen ? rowsOf(roster.hidden) : null}
        </View>
      )}
    </>
  );
}

/**
 * Bots above the thread list: what waits on the user, then the Bot roster as the user arranged it,
 * then a row to start one where a machine can host it.
 */
export function HomeBotSection(props: {
  readonly rows: ReadonlyArray<HomeBotRow>;
  readonly pane: Pane;
  readonly selectedThreadKey: string | null;
  /** The list's machine filter; a new Bot starts there when it can. */
  readonly environmentId: EnvironmentId | null;
  /** A search lists Bots among its results instead. */
  readonly hidden: boolean;
  readonly onSelectBot: (bot: EnvironmentThreadShell) => void;
  readonly onNewBot: (environmentId: EnvironmentId) => void;
}) {
  const machines = useBotMachines();
  const newBotEnvironmentId =
    props.environmentId === null
      ? (machines[0]?.environmentId ?? null)
      : machines.some((machine) => machine.environmentId === props.environmentId)
        ? props.environmentId
        : null;
  if (props.hidden || (props.rows.length === 0 && newBotEnvironmentId === null)) return null;
  return (
    <View>
      {
        // nuko:
        <NukoNeedsYou pane={props.pane} onSelect={props.onSelectBot} omitMessages />
      }
      <NukoBotRoster
        rows={props.rows}
        pane={props.pane}
        selectedThreadKey={props.selectedThreadKey}
        onSelect={props.onSelectBot}
      />
      {
        // nuko: copies of bots whose home this client has not seen.
        <NukoStandbyOnlyRows
          bots={props.rows.map((row) => row.bot)}
          pane={props.pane}
          selectedThreadKey={props.selectedThreadKey}
        />
      }
      {newBotEnvironmentId === null ? null : (
        <NewBotRow pane={props.pane} onPress={() => props.onNewBot(newBotEnvironmentId)} />
      )}
    </View>
  );
}
