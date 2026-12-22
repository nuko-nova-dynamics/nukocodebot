import { deskDecisionKey, type DeskItem } from "@t3tools/client-runtime/nuko/desk";
import { homeDecisions } from "@t3tools/client-runtime/nuko/home-brief";
import {
  getHomeFocus,
  HOME_TAP_GUARD_MS,
  openHomeDecision,
  skipHomeDecision,
  subscribeHomeFocus,
} from "@t3tools/client-runtime/nuko/home-focus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Haptics from "expo-haptics";
import { part, plural, T, useGT } from "gt-react-native";
import { type ReactNode, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, View } from "react-native";
import Animated, {
  Easing,
  FadeIn,
  FadeInDown,
  FadeOut,
  LinearTransition,
  ReduceMotion,
} from "react-native-reanimated";

import { RelativeTime } from "../../../components/RelativeTime";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { RowPressable } from "../../../components/ui/RowPressable";
import { useAppActive } from "../../../lib/appState";
import { cn } from "../../../lib/cn";
import { BotAvatar } from "../../bots/BotAvatar";
import { NukoDecisionBody, nukoDecidesInPlace } from "./NukoDecision";
import { useDecisionStatement } from "./useDecisionStatement";

type Shell = EnvironmentThreadShell;
type Item = DeskItem<Shell>;

const EASE_OUT = Easing.bezier(0.16, 1, 0.3, 1);
const CARD_IN = FadeInDown.duration(320).easing(EASE_OUT).reduceMotion(ReduceMotion.System);
const RECEIPT_IN = FadeIn.duration(200).reduceMotion(ReduceMotion.System);
const RECEIPT_OUT = FadeOut.duration(180).reduceMotion(ReduceMotion.System);
const SETTLE = LinearTransition.duration(280).easing(EASE_OUT).reduceMotion(ReduceMotion.System);

const CARD_SHADOW = {
  boxShadow: "0 18px 36px -14px rgba(0, 0, 0, 0.32)",
  borderCurve: "continuous",
} as const;

const threadOf = (item: Item): Shell => item.worker ?? item.bot;

function GuardedCard(props: { readonly children: ReactNode }) {
  const [shownAt] = useState(() => Date.now());
  return (
    <Animated.View
      entering={CARD_IN}
      onStartShouldSetResponderCapture={() => Date.now() - shownAt < HOME_TAP_GUARD_MS}
      style={CARD_SHADOW}
      className="gap-3 rounded-[28px] border border-border bg-card px-4 pt-4 pb-2"
    >
      {props.children}
    </Animated.View>
  );
}

function CardHeader(props: { readonly item: Item }) {
  const { item } = props;
  const work = item.worker?.title ?? item.work?.title ?? item.routine?.title;
  return (
    <View className="flex-row items-center gap-3">
      <BotAvatar
        threadId={item.bot.id}
        choice={item.bot.botConfig?.avatar}
        state="waiting"
        size={44}
        live
      />
      <View className="min-w-0 flex-1">
        <Text className="font-t3-bold text-base text-foreground" numberOfLines={2}>
          {item.bot.title}
        </Text>
        {work === undefined ? null : (
          <Text className="text-sm text-foreground-secondary" numberOfLines={2}>
            {work}
          </Text>
        )}
      </View>
      <Text className="shrink-0 self-start pt-0.5 text-sm text-foreground-muted">
        <RelativeTime timestamp={item.since} />
      </Text>
    </View>
  );
}

function ElsewhereDecision(props: { readonly item: Item; readonly onOpen: () => void }) {
  const gt = useGT();
  const statement = useDecisionStatement(props.item);
  return (
    <View className="gap-4">
      <Text accessibilityRole="header" className="px-1 font-t3-bold text-xl text-foreground">
        {statement}
      </Text>
      <Button
        fullWidth
        tone="primary"
        label={props.item.worker === null ? gt`Open chat` : gt`Open thread`}
        onPress={props.onOpen}
      />
    </View>
  );
}

function WaitingRow(props: {
  readonly item: Item;
  readonly skipped: boolean;
  readonly gutter: string;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { item } = props;
  const statement = useDecisionStatement(item);
  return (
    <RowPressable
      interactionClassName="bg-row-hover"
      accessibilityRole="button"
      accessibilityLabel={`${item.bot.title}, ${statement}`}
      accessibilityHint={gt`Opens this decision here.`}
      onPress={props.onPress}
    >
      <View className={cn("min-h-[60px] flex-row items-center gap-3.5 py-2.5", props.gutter)}>
        <BotAvatar
          threadId={item.bot.id}
          choice={item.bot.botConfig?.avatar}
          state="waiting"
          size={30}
        />
        <View className="min-w-0 flex-1">
          <Text className="text-base text-foreground" numberOfLines={2}>
            {statement}
          </Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={2}>
            {item.bot.title}
          </Text>
        </View>
        <Text className="shrink-0 text-sm text-foreground-muted">
          {props.skipped ? (
            <T context="a decision the user put off for now">Skipped</T>
          ) : (
            <RelativeTime timestamp={item.since} />
          )}
        </Text>
      </View>
    </RowPressable>
  );
}

export function NukoHomeDeck(props: {
  readonly queue: ReadonlyArray<Item>;
  readonly chief: Shell | null;
  readonly pane: "screen" | "sidebar";
  readonly onSelect: (thread: Shell) => void;
  readonly onShowTop: () => void;
}) {
  const gt = useGT();
  const { chosen, skipped } = useSyncExternalStore(subscribeHomeFocus, getHomeFocus);
  const [shown, setShown] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{
    readonly label: string;
    readonly id: number;
    readonly decision: string | null;
  } | null>(null);
  const active = useAppActive();
  if (!active && receipt !== null) setReceipt(null);
  const receipts = useRef(0);
  const waiting = homeDecisions(props.queue, skipped);
  const find = (key: string | null) => waiting.find((item) => deskDecisionKey(item) === key);
  const open = find(chosen) ?? find(shown) ?? waiting[0];
  const decision = open === undefined ? null : deskDecisionKey(open);
  if (decision !== shown) {
    setShown(decision);
    if (receipt !== null && receipt.decision !== shown) setReceipt(null);
  }
  const rest = waiting.filter((item) => item !== open);
  const decided = (outcome: string) => {
    const about =
      open?.kind === "approval"
        ? (open.worker ?? open.bot).title
        : open?.kind === "proposal"
          ? open.bot.title
          : undefined;
    const label = about === undefined ? outcome : `${about}: ${outcome}`;
    receipts.current += 1;
    const id = receipts.current;
    setReceipt({ label, id, decision });
    props.onShowTop();
    AccessibilityInfo.announceForAccessibility(label);
  };
  const gutter = props.pane === "sidebar" ? "px-3" : "px-5";
  return (
    <View className="pb-2">
      <View className={cn("min-h-12 justify-center pt-2 pb-3.5", gutter)}>
        {open === undefined && props.chief !== null ? (
          <View className="pt-2 pb-3">
            <BotAvatar
              threadId={props.chief.id}
              choice={props.chief.botConfig?.avatar}
              state="idle"
              size={72}
              live
            />
          </View>
        ) : null}
        <Text accessibilityRole="header" className="font-t3-bold text-3xl text-foreground">
          {waiting.length === 0
            ? gt`Nothing needs you right now.`
            : gt`${plural({ count: waiting.length }, { one: part`One thing needs you.`, other: part`${{ count: waiting.length }} things need you.` })}`}
        </Text>
        {receipt === null ? null : (
          <Animated.View
            key={receipt.id}
            entering={RECEIPT_IN}
            exiting={RECEIPT_OUT}
            className="flex-row items-center gap-2 pt-1.5"
          >
            <SymbolView
              name="checkmark.circle.fill"
              size={18}
              tintColorClassName="accent-adaptive-emerald-700-300"
              type="monochrome"
            />
            <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={2}>
              {receipt.label}
            </Text>
          </Animated.View>
        )}
      </View>
      {open === undefined || decision === null ? null : (
        <View className={props.pane === "sidebar" ? "px-1.5" : "px-3"}>
          <GuardedCard key={decision}>
            <CardHeader item={open} />
            {nukoDecidesInPlace(open) ? (
              <NukoDecisionBody
                item={open}
                bare
                onOpen={() => props.onSelect(open.bot)}
                onDecided={decided}
              />
            ) : (
              <ElsewhereDecision item={open} onOpen={() => props.onSelect(threadOf(open))} />
            )}
            <View className="-mx-2 flex-row flex-wrap items-center justify-between">
              {rest.length === 0 ? (
                <View />
              ) : (
                <Button
                  tone="text"
                  label={gt({
                    context: "button: put off a decision and see the next one",
                  })`Skip for now`}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    setShown(null);
                    setReceipt(null);
                    skipHomeDecision(decision);
                    props.onShowTop();
                  }}
                />
              )}
              {nukoDecidesInPlace(open) ? (
                <Button
                  tone="text"
                  label={open.worker === null ? gt`Open chat` : gt`Open thread`}
                  onPress={() => props.onSelect(threadOf(open))}
                />
              ) : null}
            </View>
          </GuardedCard>
        </View>
      )}
      {rest.length === 0 ? null : (
        <Animated.View layout={SETTLE} className="pt-2">
          {rest.map((item) => {
            const key = deskDecisionKey(item);
            return (
              <WaitingRow
                key={key}
                item={item}
                gutter={gutter}
                skipped={skipped.includes(key)}
                onPress={() => {
                  void Haptics.selectionAsync();
                  setReceipt(null);
                  openHomeDecision(key);
                  props.onShowTop();
                }}
              />
            );
          })}
        </Animated.View>
      )}
    </View>
  );
}
