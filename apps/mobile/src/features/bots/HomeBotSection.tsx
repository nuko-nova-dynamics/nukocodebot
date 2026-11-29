import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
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
import { NukoBotMessageRow, NukoChiefHero } from "../nuko/home/NukoBotHome";
import { nukoSplitChief } from "../nuko/home/botHomeView";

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
 * Bots above the thread list: the chief large at the top, every other Bot as a message row, then a
 * row to start one where a machine can host it.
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
  const gt = useGT();
  const machines = useBotMachines();
  const newBotEnvironmentId =
    props.environmentId === null
      ? (machines[0]?.environmentId ?? null)
      : machines.some((machine) => machine.environmentId === props.environmentId)
        ? props.environmentId
        : null;
  if (props.hidden || (props.rows.length === 0 && newBotEnvironmentId === null)) return null;
  const { chief, others } = nukoSplitChief(props.rows);
  return (
    <View>
      {chief === null ? null : (
        <NukoChiefHero row={chief} pane={props.pane} onSelect={props.onSelectBot} />
      )}
      {
        // nuko:
        <NukoNeedsYou pane={props.pane} onSelect={props.onSelectBot} omitMessages />
      }
      {chief === null || others.length === 0 ? null : (
        <ThreadListV2SectionDivider label={gt("Bots")} pane={props.pane} />
      )}
      {others.map((row) => (
        <NukoBotMessageRow
          key={row.key}
          row={row}
          pane={props.pane}
          selected={
            props.selectedThreadKey !== null && row.memberKeys.includes(props.selectedThreadKey)
          }
          onSelect={props.onSelectBot}
        />
      ))}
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
