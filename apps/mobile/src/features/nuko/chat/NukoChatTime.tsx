import { nukoChatDayKey } from "@t3tools/client-runtime/nuko/bot-chat-times";
import { useGT, useLocale } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { AppState, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { nukoLocalDay, nukoMsUntilNextDay } from "./chatDay";

// One local date for every separator: it moves at midnight and when the app comes back to the
// foreground, so a chat left open overnight does not keep calling yesterday "Today".
let today = nukoLocalDay(Date.now());
const listeners = new Set<() => void>();
let stop: (() => void) | null = null;

function refresh() {
  const next = nukoLocalDay(Date.now());
  if (next === today) return;
  today = next;
  for (const listener of listeners) listener();
}

function start() {
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    timer = setTimeout(
      () => {
        refresh();
        schedule();
      },
      nukoMsUntilNextDay(Date.now()) + 1_000,
    );
  };
  schedule();
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") refresh();
  });
  return () => {
    clearTimeout(timer);
    appState.remove();
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (stop === null) {
    refresh();
    stop = start();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stop?.();
      stop = null;
    }
  };
}

const getToday = () => today;

/** Today's local date (`YYYY-MM-DD`), which moves at midnight and when the app comes back. */
function useNukoToday(): Date {
  const day = useSyncExternalStore(subscribe, getToday, getToday);
  return new Date(`${day}T12:00:00`);
}

/**
 * When a Bot last wrote, as a chat list says it: a time today, "Yesterday", a weekday within the
 * week, then a date.
 */
export function NukoBotRowTime(props: { readonly at: string; readonly className: string }) {
  const gt = useGT();
  const locale = useLocale();
  const today = useNukoToday();
  const at = new Date(props.at);
  if (Number.isNaN(at.getTime())) return null;
  const dayKey = nukoChatDayKey(at, today);
  const label =
    dayKey === "today"
      ? at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })
      : dayKey === "yesterday"
        ? gt("Yesterday", { $context: "when a Bot last sent a message" })
        : at.toLocaleDateString(
            locale,
            dayKey === "week" ? { weekday: "short" } : { month: "short", day: "numeric" },
          );
  return (
    <Text className={props.className} numberOfLines={1}>
      {label}
    </Text>
  );
}

/** The time above a message that opens a group in a Bot's chat: Today, Yesterday, a weekday or a date. */
export function NukoChatTime(props: { readonly createdAt: string }) {
  const gt = useGT();
  const locale = useLocale();
  const today = useNukoToday();
  const at = new Date(props.createdAt);
  const time = at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  const dayKey = nukoChatDayKey(at, today);
  const label =
    dayKey === "today"
      ? gt("Today {time}", { time })
      : dayKey === "yesterday"
        ? gt("Yesterday {time}", { time })
        : `${at.toLocaleDateString(
            locale,
            dayKey === "week" ? { weekday: "long" } : { month: "short", day: "numeric" },
          )} ${time}`;
  return (
    <View className="items-center pt-3 pb-2">
      <Text className="text-xs font-t3-medium text-foreground-muted">{label}</Text>
    </View>
  );
}
