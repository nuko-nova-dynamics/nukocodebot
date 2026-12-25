import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ThreadListSectionDivider } from "../threads/thread-list-items";
import type { HomeBotRow } from "./homeBots";
import { useBotMachines } from "./new-bot";
import { NukoStandbyOnlyRows } from "../nuko/standby/NukoStandbyChat"; // nuko:
import {
  NukoBotMessageRow,
  NukoPinnedBots,
  NukoRosterSectionHeader,
} from "../nuko/home/NukoBotHome";
import { AskingBotRow, NukoBotList, useAskOf } from "../nuko/home/NukoBotList";
import { useNukoBotRoster } from "../nuko/home/useNukoBotRoster";
import { useNukoLayout } from "../nuko/layout/nukoLayout";

type Pane = "screen" | "sidebar";

/**
 * Every Bot, as the user arranged them on any of their machines: pinned Bots as a centered row of
 * tiles ending in New Bot, then the Bots that wait on the user, newest first, then each of their
 * sections, then the rest in reporting order, and the hidden ones folded at the end.
 */
function NukoBotRoster(props: {
  readonly rows: ReadonlyArray<HomeBotRow>;
  readonly pane: Pane;
  readonly selectedThreadKey: string | null;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
  readonly onNewBot: (() => void) | null;
}) {
  const gt = useGT();
  const askOf = useAskOf();
  const waiting = props.rows
    .flatMap((row) => {
      const ask = askOf(row);
      return ask === null ? [] : [{ row, ask }];
    })
    .sort((left, right) => right.ask.first.since.localeCompare(left.ask.first.since));
  const { roster, menu, setCollapsed, sectionMenu } = useNukoBotRoster(
    props.rows,
    new Set(waiting.map(({ row }) => row.key)),
  );
  const sections = roster.sections.filter((section) => section.entries.length > 0);
  const rest = roster.unassigned;
  // Hidden Bots stay reachable on the phone, folded away as on desktop.
  const [hiddenOpen, setHiddenOpen] = useState(false);
  // A phone that cannot save the layout cannot fold a section, so it shows every one open.
  const folded = (section: { readonly collapsed: boolean }) =>
    setCollapsed !== null && section.collapsed;
  const rowProps = (row: HomeBotRow) => ({
    row,
    pane: props.pane,
    selected: props.selectedThreadKey !== null && row.memberKeys.includes(props.selectedThreadKey),
    onSelect: props.onSelect,
    menu,
  });
  const rowsOf = (entries: ReadonlyArray<{ readonly bot: HomeBotRow }>) =>
    entries.map(({ bot: row }) => <NukoBotMessageRow key={row.key} {...rowProps(row)} />);
  return (
    <>
      <NukoPinnedBots
        rows={roster.pinned.map((entry) => entry.bot)}
        pane={props.pane}
        selectedThreadKey={props.selectedThreadKey}
        onSelect={props.onSelect}
        menu={menu}
        onNewBot={props.onNewBot}
      />
      {waiting.map(({ row, ask }) => (
        <AskingBotRow key={row.key} {...rowProps(row)} ask={ask} />
      ))}
      {sections.length === 0 && rest.length > 0 ? (
        <ThreadListSectionDivider label={gt`Bots`} pane={props.pane} />
      ) : null}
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
          {folded(section) ? null : rowsOf(section.entries)}
        </View>
      ))}
      {sections.length > 0 && rest.length > 0 ? (
        <ThreadListSectionDivider
          label={gt({ context: "Bots outside any section" })`Unassigned`}
          pane={props.pane}
        />
      ) : null}
      {rowsOf(rest)}
      {roster.hidden.length === 0 ? null : (
        <View>
          <NukoRosterSectionHeader
            name={gt`Hidden Bots`}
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
 * Bots above the thread list: the pinned Bots with a tile to start one where a machine can host
 * it, the Bots that wait on the user, then the rest of the roster as the user arranged it.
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
  const botsFirst = useNukoLayout().layout === "conversations";
  const newBotEnvironmentId =
    props.environmentId === null
      ? (machines[0]?.environmentId ?? null)
      : machines.some((machine) => machine.environmentId === props.environmentId)
        ? props.environmentId
        : null;
  const onNewBot = newBotEnvironmentId === null ? null : () => props.onNewBot(newBotEnvironmentId);
  if (props.hidden || (props.rows.length === 0 && newBotEnvironmentId === null)) return null;
  return (
    <View>
      {
        // nuko: Bots-first is one list, where a Bot that needs the user speaks.
        botsFirst ? (
          <NukoBotList
            rows={props.rows}
            pane={props.pane}
            selectedThreadKey={props.selectedThreadKey}
            onSelect={props.onSelectBot}
            onNewBot={onNewBot}
          />
        ) : (
          <NukoBotRoster
            rows={props.rows}
            pane={props.pane}
            selectedThreadKey={props.selectedThreadKey}
            onSelect={props.onSelectBot}
            onNewBot={onNewBot}
          />
        )
      }
      {
        <NukoStandbyOnlyRows
          bots={props.rows.map((row) => row.bot)}
          pane={props.pane}
          selectedThreadKey={props.selectedThreadKey}
        />
      }
    </View>
  );
}
