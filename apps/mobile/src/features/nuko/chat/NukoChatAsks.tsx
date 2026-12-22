import { StackActions, useNavigation } from "@react-navigation/native";
import { tapRequest } from "@t3tools/client-runtime/nuko/answer-guard";
import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { HomeFailure } from "@t3tools/client-runtime/nuko/home-brief";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { AccessibilityInfo, Pressable, View } from "react-native";
import Animated, { FadeInDown, FadeOut, ReduceMotion } from "react-native-reanimated";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { BotAvatar } from "../../bots/BotAvatar";
import { NukoDecisionBody, nukoDecidesInPlace } from "../home/NukoDecision";
import { heldRequest } from "../home/heldDecision";
import { EASE_OUT, SETTLE } from "../home/settle";
import { useDecisionStatement } from "../home/useDecisionStatement";
import { useTryAgain } from "../home/useTryAgain";
import { useNukoComposerQuoteTarget } from "./nukoComposerQuote";
import { NukoOwnBubble } from "./NukoOwnBubble";
import { NukoSaidLine } from "./NukoSaidLine";
import { askKey, useBotDesk } from "./useBotDesk";
import { useReadyChat } from "./useReadyChat";

type Shell = EnvironmentThreadShell;
type Item = DeskItem<Shell>;

const ARRIVE = FadeInDown.delay(90)
  .duration(300)
  .easing(EASE_OUT)
  .reduceMotion(ReduceMotion.System);
const FOLLOW = FadeInDown.delay(420)
  .duration(320)
  .easing(EASE_OUT)
  .reduceMotion(ReduceMotion.System);
const HOLD_MS = 340;
const LEAVE = FadeOut.duration(80).reduceMotion(ReduceMotion.System);

interface Said {
  readonly key: string;
  readonly about: string;
  readonly answer: string;
  readonly inChat: boolean;
}

function BotCard(props: { readonly children: ReactNode }) {
  return (
    <Animated.View
      layout={SETTLE}
      entering={ARRIVE}
      exiting={LEAVE}
      className="mb-2 gap-3 rounded-[22px] border border-border bg-card p-4"
      style={{ borderCurve: "continuous" }}
    >
      {props.children}
    </Animated.View>
  );
}

function AskCard(props: {
  readonly item: Item;
  readonly onAnswer: (about: string, answer: string | null) => void;
  readonly onOpen: (thread: Shell) => void;
}) {
  const gt = useGT();
  const { item } = props;
  const statement = useDecisionStatement(item);
  const composer = useNukoComposerQuoteTarget(scopedThreadKey(item.bot.environmentId, item.bot.id));
  const about = item.worker?.title ?? item.work?.title;
  if (!nukoDecidesInPlace(item))
    return (
      <BotCard>
        <Text accessibilityRole="header" className="font-t3-bold text-lg text-foreground">
          {statement}
        </Text>
        {item.worker === null ? null : (
          <Button
            fullWidth
            tone="primary"
            label={gt`Open thread`}
            onPress={() => props.onOpen(item.worker!)}
          />
        )}
      </BotCard>
    );
  const ownWords = (writeAnswer: (() => void) | null) =>
    writeAnswer === null ? null : (
      <View className="-mt-1 -mb-2 items-center">
        <Button
          tone="text"
          fullWidth
          label={gt({
            context: "button: open the chat to answer a Bot's question in your own words",
          })`Write my own answer`}
          onPress={writeAnswer}
        />
      </View>
    );
  return (
    <BotCard>
      {about === undefined ? null : (
        <Text className="-mb-2 px-1 text-sm text-foreground-secondary">{about}</Text>
      )}
      <NukoDecisionBody
        item={item}
        bare
        onOpen={() => requestAnimationFrame(() => composer?.editorRef.current?.focus())}
        onDecided={(answer) => props.onAnswer(about ?? statement, answer)}
        footer={ownWords}
      />
    </BotCard>
  );
}

function FailureCard(props: {
  readonly row: HomeFailure<Shell>;
  readonly onOpen: (thread: Shell) => void;
}) {
  const gt = useGT();
  const { worker, reason, at } = props.row;
  const { can, asking, tryAgain, clear } = useTryAgain(worker, at);
  return (
    <BotCard>
      <View className="flex-row items-start gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityHint={gt`Opens the thread.`}
          className="min-w-0 flex-1 gap-1 active:opacity-60"
          onPress={() => props.onOpen(worker)}
        >
          <Text className="font-t3-bold text-base text-foreground">
            {gt({
              context: "a worker thread stopped with an error, then its name",
            })`${{ title: worker.title }} went wrong`}
          </Text>
          <Text className="text-base text-danger-foreground">
            {reason ?? <T>It stopped without saying why.</T>}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Clear ${{ title: worker.title }}`}
          hitSlop={6}
          className="-me-2 -mt-2 size-11 items-center justify-center rounded-full active:bg-subtle"
          onPress={clear}
        >
          <SymbolView
            name="xmark"
            size={14}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>
      </View>
      <Button
        size="compact"
        label={asking ? gt`Trying again` : gt`Try again`}
        loading={asking}
        disabled={!can}
        onPress={() => void tryAgain()}
      />
    </BotCard>
  );
}

function NextBot(props: { readonly item: Item; readonly onOpen: (thread: Shell) => void }) {
  const gt = useGT();
  const { bot } = props.item;
  const statement = useDecisionStatement(props.item);
  const leaving = useRef(false);
  useReadyChat(bot);
  return (
    <Animated.View layout={SETTLE} entering={FOLLOW} className="mt-3 mb-1 items-center">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt({
          context: "button in a Bot's chat: go to the next Bot that needs the user",
        })`Next: ${{ name: bot.title }}. ${{ ask: statement }}`}
        className="min-h-12 w-72 max-w-full flex-row items-center gap-2.5 rounded-full border border-border bg-card py-1.5 ps-3 pe-4 active:opacity-70"
        onPress={() => {
          if (leaving.current) return;
          leaving.current = true;
          void Haptics.selectionAsync();
          const { questionId, proposalId } = props.item;
          const request = questionId ?? proposalId ?? heldRequest(props.item)?.requestId;
          if (request !== undefined) tapRequest(request);
          props.onOpen(bot);
        }}
      >
        <BotAvatar
          threadId={bot.id}
          choice={bot.botConfig?.avatar}
          state="waiting"
          size={30}
          live
        />
        <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
          {gt({
            context: "button in a Bot's chat: the next Bot that needs the user",
          })`Next: ${{ name: bot.title }}`}
        </Text>
        <SymbolView
          name="chevron.right"
          size={12}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </Pressable>
    </Animated.View>
  );
}

export function NukoChatAsks(props: { readonly botRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigation = useNavigation();
  const { bot, ready, asks, failures, next } = useBotDesk(props.botRef);
  const [said, setSaid] = useState<ReadonlyArray<Said>>([]);
  const [held, setHeld] = useState<Item | null>(null);
  if (bot === null || !ready) return null;
  const answered = new Set(said.map((entry) => entry.key));
  const waiting = asks.filter((item) => !answered.has(askKey(item)));
  const open = held ?? waiting[0];
  const push = (thread: Shell) =>
    navigation.dispatch(
      StackActions.push("Thread", { environmentId: thread.environmentId, threadId: thread.id }),
    );
  const replace = (thread: Shell) =>
    navigation.dispatch(
      StackActions.replace("Thread", { environmentId: thread.environmentId, threadId: thread.id }),
    );
  const identity = { threadId: bot.id, avatar: bot.botConfig?.avatar ?? null };
  return (
    <View className={open === undefined && failures.length === 0 ? "pt-1" : "-mt-3"}>
      {failures.map((row) => (
        <FailureCard key={row.key} row={row} onOpen={push} />
      ))}
      {said
        .filter((entry) => !entry.inChat)
        .map((entry) => (
          <View key={entry.key}>
            <NukoSaidLine>{entry.about}</NukoSaidLine>
            <NukoOwnBubble bot={identity} text={entry.answer} />
          </View>
        ))}
      {open === undefined ? null : (
        <AskCard
          key={askKey(open)}
          item={open}
          onOpen={push}
          onAnswer={(about, answer) => {
            if (answer === null) {
              setSaid((current) => current.filter((entry) => entry.key !== askKey(open)));
              return;
            }
            setHeld(open);
            setTimeout(() => {
              setSaid((current) => [
                ...current,
                { key: askKey(open), about, answer, inChat: open.questionId !== undefined },
              ]);
              setHeld(null);
            }, HOLD_MS);
            AccessibilityInfo.announceForAccessibility(answer);
          }}
        />
      )}
      {waiting.length < 2 ? null : (
        <Text className="mb-2 text-center text-sm text-foreground-muted">
          {gt({
            context: "under a Bot's request: how many more it has after this one",
          })`${{ count: waiting.length - 1 }} more after this`}
        </Text>
      )}
      {open === undefined && next !== null ? <NextBot item={next} onOpen={replace} /> : null}
    </View>
  );
}
