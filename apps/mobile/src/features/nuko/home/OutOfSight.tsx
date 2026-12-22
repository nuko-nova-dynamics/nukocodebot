import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pressable, useWindowDimensions, View, type ViewInstance } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";

import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { useStableCallback } from "../../../lib/useStableCallback";
import { BotAvatar } from "../../bots/BotAvatar";

type Side = "above" | "below";

interface WaitingRow {
  readonly bot: EnvironmentThreadShell;
  readonly line: string;
  readonly view: RefObject<ViewInstance | null>;
  readonly onOpen: (bot: EnvironmentThreadShell) => void;
  readonly covers: number;
  readonly stopped: boolean;
}

const EDGE = -8;
const COVERS = 40;
const rows = new Map<string, WaitingRow>();
const listeners = new Set<() => void>();

export function nukoListMoved() {
  if (rows.size > 0) for (const listener of listeners) listener();
}

export function useWaitingRow(
  key: string,
  row: Omit<WaitingRow, "view" | "covers" | "stopped"> & {
    readonly covers?: number;
    readonly stopped?: boolean;
  },
) {
  const view = useRef<ViewInstance>(null);
  const { bot, line } = row;
  const covers = row.covers ?? COVERS;
  const stopped = row.stopped === true;
  const onOpen = useStableCallback(row.onOpen);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the edge of the list which rows wait while they are mounted
  useEffect(() => {
    rows.set(key, { bot, line, view, onOpen, covers, stopped });
    for (const listener of listeners) listener();
    return () => {
      rows.delete(key);
      for (const listener of listeners) listener();
    };
  }, [key, bot, line, onOpen, covers, stopped]);
  return view;
}

const FADE_IN = FadeIn.duration(160).reduceMotion(ReduceMotion.System);
const FADE_OUT = FadeOut.duration(120).reduceMotion(ReduceMotion.System);

export function NukoOutOfSight(props: { readonly top: number; readonly bottom: number }) {
  const gt = useGT();
  const { height } = useWindowDimensions();
  const [seen, setSeen] = useState("{}");
  const measure = useStableCallback(() => {
    const sides: Record<string, Side> = {};
    for (const [key, row] of rows)
      row.view.current?.measureInWindow((_x, y, _width, rowHeight) => {
        const middle = y + rowHeight / 2;
        if (rowHeight === 0) return;
        if (middle < props.top + row.covers) sides[key] = "above";
        if (middle > height - props.bottom - row.covers) sides[key] = "below";
      });
    setSeen(JSON.stringify(sides));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the list's scrolling and the rows that wait
  useEffect(() => {
    listeners.add(measure);
    return () => void listeners.delete(measure);
  }, [measure]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- where the rows lie after this render is known only to the screen
  useLayoutEffect(measure);
  const sides = JSON.parse(seen) as Readonly<Record<string, Side>>;
  const edge = (side: Side) => {
    const waiting = [...rows].filter(([key]) => sides[key] === side);
    if (waiting.length === 0) return null;
    return (
      <Animated.View
        entering={FADE_IN}
        exiting={FADE_OUT}
        pointerEvents="box-none"
        className="absolute inset-x-4 items-center"
        style={side === "above" ? { top: props.top } : { bottom: props.bottom + EDGE }}
      >
        <View className="max-w-full flex-row items-center rounded-[22px] border border-border bg-card-alt px-1.5 py-0.5">
          {waiting.map(([key, { bot, line, onOpen, stopped }]) => (
            <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityLabel={
                stopped
                  ? `${bot.title}. ${line}`
                  : gt({
                      context:
                        "button at the edge of the Bot list: a Bot further along that asks something",
                    })`${{ name: bot.title }} asks: ${{ ask: line }}`
              }
              className={cn(
                "min-h-11 min-w-11 flex-row items-center justify-center gap-2 rounded-[20px] active:opacity-60",
                waiting.length === 1 && "shrink pe-3",
              )}
              onPress={() => onOpen(bot)}
            >
              <BotAvatar
                threadId={bot.id}
                choice={bot.botConfig?.avatar}
                state={stopped ? "blocked" : "waiting"}
                size={32}
                live
              />
              {waiting.length === 1 ? (
                <Text className="shrink font-t3-bold text-sm text-foreground" numberOfLines={1}>
                  {line}
                </Text>
              ) : null}
            </Pressable>
          ))}
        </View>
      </Animated.View>
    );
  };
  return (
    <>
      {edge("above")}
      {edge("below")}
    </>
  );
}
