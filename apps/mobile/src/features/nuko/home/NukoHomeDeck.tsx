import { deskDecisionKey, type DeskItem } from "@t3tools/client-runtime/nuko/desk";
import { homeDecisions } from "@t3tools/client-runtime/nuko/home-brief";
import {
  getHomeFocus,
  openHomeDecision,
  skipHomeDecision,
  subscribeHomeFocus,
} from "@t3tools/client-runtime/nuko/home-focus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Haptics from "expo-haptics";
import { part, plural, useGT } from "gt-react-native";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, View } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { useAppActive } from "../../../lib/appState";
import { cn } from "../../../lib/cn";
import { BotQueue } from "./BotQueue";
import { CountedHeadline } from "./CountedHeadline";
import { DECK_SETTLE, DeckBase, DeckCard, DeckCardHeader } from "./DeckCard";
import { NukoDecisionBody, nukoDecidesInPlace } from "./NukoDecision";
import { TeamAtRest } from "./TeamAtRest";
import { useDecisionStatement } from "./useDecisionStatement";

type Shell = EnvironmentThreadShell;
type Item = DeskItem<Shell>;

const SWAP_IN = FadeIn.duration(200).reduceMotion(ReduceMotion.System);
const SWAP_OUT = FadeOut.duration(140).reduceMotion(ReduceMotion.System);

const threadOf = (item: Item): Shell => item.worker ?? item.bot;

function ElsewhereDecision(props: {
  readonly item: Item;
  readonly onOpen: () => void;
  readonly footer: ReactNode;
}) {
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
      {props.footer}
    </View>
  );
}

function CardContent(props: {
  readonly item: Item;
  readonly canSkip: boolean;
  readonly onSelect: (thread: Shell) => void;
  readonly onSkip?: () => void;
  readonly onDecided?: (outcome: string) => void;
}) {
  const gt = useGT();
  const { item } = props;
  const footer = (writeAnswer: (() => void) | null) => (
    <View className="-mx-2 flex-row flex-wrap items-center justify-between">
      {props.canSkip ? (
        <Button
          tone="text"
          label={gt({
            context: "button: put off a decision and see the next one",
          })`Skip for now`}
          onPress={() => props.onSkip?.()}
        />
      ) : null}
      {writeAnswer !== null ? (
        <Button
          tone="text"
          label={gt({
            context: "button: open the chat to answer a Bot's question in your own words",
          })`Write my own answer`}
          onPress={writeAnswer}
        />
      ) : (
        <Button
          tone="text"
          label={item.worker === null ? gt`Open chat` : gt`Open thread`}
          onPress={() => props.onSelect(threadOf(item))}
        />
      )}
    </View>
  );
  return (
    <>
      <DeckCardHeader item={item} />
      {nukoDecidesInPlace(item) ? (
        <NukoDecisionBody
          item={item}
          bare
          onOpen={() => props.onSelect(item.bot)}
          onDecided={props.onDecided}
          footer={footer}
        />
      ) : (
        <ElsewhereDecision
          item={item}
          onOpen={() => props.onSelect(threadOf(item))}
          footer={
            props.canSkip ? (
              <View className="-mx-2">
                <Button
                  tone="text"
                  label={gt({
                    context: "button: put off a decision and see the next one",
                  })`Skip for now`}
                  onPress={() => props.onSkip?.()}
                />
              </View>
            ) : null
          }
        />
      )}
    </>
  );
}

function HeadlineNote(props: { readonly receipt: string | null; readonly summary: ReactNode }) {
  return (
    <View className="min-h-6 justify-center pt-1">
      <Animated.View
        key={props.receipt ?? "summary"}
        entering={SWAP_IN}
        exiting={SWAP_OUT}
        className="flex-row items-center gap-2"
      >
        {props.receipt === null ? (
          props.summary
        ) : (
          <>
            <SymbolView
              name="checkmark.circle.fill"
              size={18}
              tintColorClassName="accent-adaptive-emerald-700-300"
              type="monochrome"
            />
            <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
              {props.receipt}
            </Text>
          </>
        )}
      </Animated.View>
    </View>
  );
}

export function NukoHomeDeck(props: {
  readonly queue: ReadonlyArray<Item>;
  readonly chief: Shell | null;
  readonly bots: ReadonlyArray<Shell>;
  readonly busy: ReadonlySet<string>;
  readonly summary: ReactNode;
  readonly pane: "screen" | "sidebar";
  readonly onSelect: (thread: Shell) => void;
  readonly onShowTop: () => void;
}) {
  const gt = useGT();
  const { chosen, skipped } = useSyncExternalStore(subscribeHomeFocus, getHomeFocus);
  const [front, setFront] = useState<Item | null>(null);
  const [aside, setAside] = useState<{ readonly target: string | null } | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const active = useAppActive();
  if (!active && receipt !== null) setReceipt(null);

  const waiting = homeDecisions(props.queue, skipped);
  const find = (key: string | null) => waiting.find((item) => deskDecisionKey(item) === key);
  const frontKey = front === null ? null : deskDecisionKey(front);
  const listed = find(frontKey);
  const behind =
    find(aside?.target ?? null) ??
    waiting.find((item) => deskDecisionKey(item) !== frontKey) ??
    null;
  const leaving =
    front === null ? null : listed === undefined ? "answered" : aside === null ? null : "aside";
  if (front === null) {
    if (gone !== null) setGone(null);
    if (waiting.length > 0) {
      setFront(find(chosen) ?? waiting[0]!);
      if (receipt !== null) setReceipt(null);
    }
  } else if (gone === frontKey) {
    setGone(null);
    setAside(null);
    setFront(behind);
  }

  const item = listed ?? front;
  const decided = (outcome: string) => {
    if (item === null) return;
    const about =
      item.kind === "approval"
        ? threadOf(item).title
        : item.kind === "proposal"
          ? item.bot.title
          : undefined;
    const label = about === undefined ? outcome : `${outcome}: ${about}`;
    setReceipt(label);
    props.onShowTop();
    AccessibilityInfo.announceForAccessibility(label);
  };
  const moveOn = (target: string | null) => {
    if (frontKey === null || leaving !== null || target === frontKey) return;
    void Haptics.selectionAsync();
    setReceipt(null);
    setAside({ target });
    if (target === null) skipHomeDecision(frontKey);
    else openHomeDecision(target);
    props.onShowTop();
  };
  const leader = leaving === "aside" ? behind : item;
  const line =
    leader === null
      ? []
      : [leader, ...waiting.filter((entry) => deskDecisionKey(entry) !== deskDecisionKey(leader))];
  const sidebar = props.pane === "sidebar";
  const calm = waiting.length === 0 && item === null;
  return (
    <View className="pb-3">
      <View className={cn("pt-2 pb-2", sidebar ? "px-3" : "px-5")}>
        {calm && props.chief !== null ? (
          <View className="pt-1 pb-3">
            <TeamAtRest chief={props.chief} bots={props.bots} busy={props.busy} />
          </View>
        ) : null}
        <CountedHeadline
          count={waiting.length}
          text={
            waiting.length === 0
              ? gt`Nothing needs you right now.`
              : gt`${plural({ count: waiting.length }, { one: part`One thing needs you.`, other: part`${{ count: waiting.length }} things need you.` })}`
          }
        />
        <HeadlineNote receipt={receipt} summary={props.summary} />
      </View>
      {line.length === 0 ? null : (
        <BotQueue
          items={line}
          answered={leaving === "answered"}
          skipped={skipped}
          gutter={sidebar ? 12 : 20}
          onPick={(key) => moveOn(key)}
        />
      )}
      {item === null || frontKey === null ? null : (
        <Animated.View
          layout={DECK_SETTLE}
          className={sidebar ? "mx-1.5" : "mx-3"}
          accessibilityActions={
            behind === null
              ? []
              : [
                  {
                    name: "skip",
                    label: gt({
                      context: "button: put off a decision and see the next one",
                    })`Skip for now`,
                  },
                ]
          }
          onAccessibilityAction={() => moveOn(null)}
        >
          <DeckBase behind={leaving === null ? waiting.length - 1 : waiting.length - 2} />
          <DeckCard
            key={frontKey}
            decision={frontKey}
            behind={
              behind === null ? null : (
                <CardContent
                  key={deskDecisionKey(behind)}
                  item={behind}
                  canSkip
                  onSelect={props.onSelect}
                />
              )
            }
            leaving={leaving}
            onSwiped={() => moveOn(null)}
            onGone={setGone}
          >
            <CardContent
              item={item}
              canSkip={behind !== null}
              onSelect={props.onSelect}
              onSkip={() => moveOn(null)}
              onDecided={decided}
            />
          </DeckCard>
        </Animated.View>
      )}
    </View>
  );
}
