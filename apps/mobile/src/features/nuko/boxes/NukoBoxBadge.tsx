import { useIsFocused } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { NukoBoxSummary } from "@t3tools/contracts/nuko/boxes";
import { nukoBoxMemoryGib, nukoBoxUsd } from "@t3tools/shared/nuko/boxBadge";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Sheet } from "../../../components/ui/Sheet";
import { useThreadBoxSummary } from "../../../state/boxes";
import { nukoBoxBadgeText, nukoBoxStateLabel } from "./boxes";

function DetailRow(props: { readonly label: ReactNode; readonly value: string }) {
  return (
    <View className="flex-row items-baseline justify-between gap-4 border-b border-border py-3">
      <Text className="font-sans text-[15px] text-foreground-muted">{props.label}</Text>
      <Text selectable className="shrink text-right font-t3-bold text-[15px] text-foreground">
        {props.value}
      </Text>
    </View>
  );
}

/**
 * The instabox box a thread runs on, in a sheet: its name, size, memory, state, cost so far and
 * cost an hour, as web's badge tooltip lists them. `box` is the latest reading, so the costs move
 * while the sheet is open.
 */
export function NukoBoxDetailsSheet(props: {
  readonly box: NukoBoxSummary;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const insets = useSafeAreaInsets();
  const { box } = props;
  return (
    <Sheet title={gt`Instabox box`} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 4,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <DetailRow
          label={<T context="instabox box details sheet: the box's name">Box</T>}
          value={box.box}
        />
        <DetailRow
          label={<T context="instabox box details sheet: the box's state">State</T>}
          value={nukoBoxStateLabel(box.state, resolve)}
        />
        <DetailRow
          label={<T context="instabox box details sheet: the box's virtual CPUs">CPU</T>}
          value={gt({ context: "instabox box details sheet: CPU count" })`${{
            vcpus: box.vcpus,
          }} vCPU`}
        />
        <DetailRow
          label={<T context="instabox box details sheet: the box's memory">Memory</T>}
          value={gt({ context: "instabox box details sheet: memory size" })`${{
            memory: nukoBoxMemoryGib(box.memMib),
          }} GiB`}
        />
        <DetailRow
          label={
            <T context="instabox box details sheet: dollars spent on the box so far">Cost so far</T>
          }
          value={nukoBoxUsd(box.costUsd)}
        />
        <DetailRow
          label={
            <T context="instabox box details sheet: dollars an hour the box costs now">
              Cost per hour
            </T>
          }
          value={gt({ context: "instabox box details sheet: dollars an hour" })`${{
            hourly: nukoBoxUsd(box.hourlyUsd),
          }} an hour`}
        />
        <Text className="pt-3 font-sans text-xs text-foreground-muted">
          <T context="instabox box details sheet: what the hourly cost counts">
            While it runs, the hourly cost counts its CPUs, memory and disk; while it sleeps, only
            its disk.
          </T>
        </Text>
      </ScrollView>
    </Sheet>
  );
}

/**
 * The box details sheet behind a header's cube button: `open` shows it, and `sheet` goes in the
 * tree. It shows `box` as it updates, and nothing while there is no box.
 */
export function useNukoBoxDetails(box: NukoBoxSummary | null): {
  readonly open: () => void;
  readonly sheet: ReactNode;
} {
  const [visible, setVisible] = useState(false);
  return {
    open: () => setVisible(true),
    sheet:
      visible && box !== null ? (
        <NukoBoxDetailsSheet box={box} onClose={() => setVisible(false)} />
      ) : null,
  };
}

/**
 * A thread on an instabox box: the box's name, size, state and cost so far in a strip above the
 * message box, opening its details. Not in the bar: on a compact iPhone the bar's buttons leave
 * the title no room, so a subtitle there never shows.
 */
export function NukoThreadBoxStrip(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const resolve = useMessages();
  const box = useThreadBoxSummary(props.environmentId, useIsFocused());
  const details = useNukoBoxDetails(box);
  if (box === null) return null;
  const text = nukoBoxBadgeText(box, resolve);
  return (
    <>
      {details.sheet}
      <View className="flex-row px-4 pb-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={text.details}
          accessibilityHint={gt({
            context: "hint on the strip naming a thread's instabox box",
          })`Opens the box's details`}
          onPress={details.open}
          className="min-h-9 shrink flex-row items-center gap-2 rounded-full border border-border bg-card-alt px-3 active:opacity-70"
        >
          <SymbolView
            name="cube"
            size={13}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
          <Text numberOfLines={1} className="shrink font-sans text-[13px] text-foreground">
            {text.line}
          </Text>
          <SymbolView
            name="chevron.right"
            size={9}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>
      </View>
    </>
  );
}
