import { StackActions, useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { tapRequest } from "@t3tools/client-runtime/nuko/answer-guard";
import { deskDecisionKey, type DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { HomeFailure } from "@t3tools/client-runtime/nuko/home-brief";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { AccessibilityInfo, Pressable, View } from "react-native";
import Animated, { FadeInDown, FadeOut, ReduceMotion } from "react-native-reanimated";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { usePreparedConnection } from "../../../state/session";
import { BotAvatar } from "../../bots/BotAvatar";
import { useOpenLinkedThreadRead } from "../../threads/useOpenLinkedThread";
import { NukoDecisionBody } from "../home/NukoDecision";
import { heldRequest } from "../home/heldDecision";
import { EASE_OUT, SETTLE } from "../home/settle";
import { useDecisionStatement } from "../home/useDecisionStatement";
import { useTryAgain } from "../home/useTryAgain";
import { useNukoComposerQuoteTarget } from "./nukoComposerQuote";
import { NukoAnswerOnItsWay } from "./NukoAnsweredQuestion";
import { NukoOwnBubble } from "./NukoOwnBubble";
import { NukoSaidLine } from "./NukoSaidLine";
import { RoutineApprovalCard } from "../botChat/NukoBotActionRow";
import { nukoShowRoutine } from "../routines/routineFocus";
import { askLater, askStartingWith, askTurns } from "./askTurns";
import { askRequest, askWay } from "./askWay";
import { heldRoutineAsk, type RoutineAsk, routineAsk } from "./routineAsk";
import { useDeskOnScreen } from "./useAskPlace";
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

const threadOf = (thread: Shell) => scopeThreadRef(thread.environmentId, thread.id);

function noteNext(item: Item) {
  const request = askRequest(item) ?? heldRequest(item)?.requestId;
  if (request !== undefined) tapRequest(request);
}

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

function RoutineAskCard(props: { readonly bot: Shell; readonly now: RoutineAsk }) {
  const gt = useGT();
  const { bot, now } = props;
  const [shown, setShown] = useState(now);
  const { ask, newer } = heldRoutineAsk(shown, now);
  return (
    <BotCard>
      <RoutineApprovalCard
        bare
        environmentId={bot.environmentId}
        botThreadId={bot.id}
        event={ask}
        onOpen={() => nukoShowRoutine(threadOf(bot), ask.routineId)}
      />
      {newer ? (
        <Button
          fullWidth
          tone="secondary"
          label={gt({
            context: "button: another request came in the same row; show it instead of this one",
          })`Show the newer one`}
          onPress={() => setShown(now)}
        />
      ) : null}
    </BotCard>
  );
}

function AskCard(props: {
  readonly item: Item;
  readonly onAnswer: (about: string, answer: string | null) => void;
  readonly onOpen: (thread: ScopedThreadRef) => void;
  readonly onStep: () => void;
}) {
  const gt = useGT();
  const { item } = props;
  const statement = useDecisionStatement(item);
  const composer = useNukoComposerQuoteTarget(scopedThreadKey(item.bot.environmentId, item.bot.id));
  const about = item.worker?.title ?? item.work?.title;
  const place = heldRequest(item)?.thread;
  const asked = askWay(item);
  const away = asked.kind === "thread" ? asked.thread : place;
  const reached = Option.isSome(
    usePreparedConnection(away?.environmentId ?? item.bot.environmentId),
  );
  const readLinked = useOpenLinkedThreadRead();
  const unreached = !reached && away !== undefined && away.environmentId !== item.bot.environmentId;
  const way = unreached ? { kind: "thread" as const, thread: away } : asked;
  if (way.kind !== "answer")
    return (
      <BotCard>
        <Text accessibilityRole="header" className="font-t3-bold text-lg text-foreground">
          {statement}
        </Text>
        <Button
          fullWidth
          tone="primary"
          label={
            way.kind === "thread"
              ? gt`Open thread`
              : way.kind === "page"
                ? gt({
                    context: "button: open the page with a Bot's settings and tools",
                  })`Open settings`
                : gt({
                    context: "button: open the details of a step the user has to do",
                  })`Show the step`
          }
          onPress={() => {
            if (unreached)
              readLinked(
                away,
                {
                  viaEnvironmentId: item.bot.environmentId,
                  label: item.machine ?? item.bot.title,
                },
                about ?? null,
              );
            else if (way.kind === "thread") props.onOpen(way.thread);
            else if (way.kind === "page") nukoShowRoutine(threadOf(item.bot), null);
            else props.onStep();
          }}
        />
      </BotCard>
    );
  const routine = routineAsk(item);
  if (routine !== null) return <RoutineAskCard bot={item.bot} now={routine} />;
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
        onOpen={() =>
          place !== undefined
            ? props.onOpen(place)
            : requestAnimationFrame(() => composer?.editorRef.current?.focus())
        }
        onDecided={(answer) => props.onAnswer(about ?? statement, answer)}
        footer={ownWords}
      />
    </BotCard>
  );
}

function FailureCard(props: {
  readonly row: HomeFailure<Shell>;
  readonly onOpen: (thread: ScopedThreadRef) => void;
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
          onPress={() => props.onOpen(threadOf(worker))}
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
        label={asking ? gt`Trying again` : gt`Try again`}
        loading={asking}
        disabled={!can}
        onPress={() => void tryAgain()}
      />
    </BotCard>
  );
}

function NextBot(props: {
  readonly item: Item;
  readonly skipping: boolean;
  readonly onOpen: (thread: ScopedThreadRef) => void;
  readonly onLater: () => void;
}) {
  const gt = useGT();
  const { bot } = props.item;
  const statement = useDecisionStatement(props.item);
  const leaving = useRef(false);
  useReadyChat(bot);
  const go = () => {
    if (leaving.current) return;
    leaving.current = true;
    void Haptics.selectionAsync();
    noteNext(props.item);
    props.onOpen(threadOf(bot));
  };
  if (props.skipping)
    return (
      <View className="mb-1 items-center">
        <Button
          tone="text"
          fullWidth
          label={gt({
            context: "button: leave this Bot's question for later and open the next Bot that waits",
          })`Later, open ${{ name: bot.title }}`}
          onPress={go}
        />
      </View>
    );
  return (
    <Animated.View layout={SETTLE} entering={FOLLOW} className="mt-3 mb-1 items-center">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt({
          context: "button in a Bot's chat: go to the next Bot that needs the user",
        })`Next: ${{ name: bot.title }}. ${{ ask: statement }}`}
        className="min-h-12 w-72 max-w-full flex-row items-center gap-2.5 rounded-full border border-border bg-card py-1.5 ps-3 pe-4 active:opacity-70"
        onPress={go}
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
      <Button
        tone="text"
        fullWidth
        label={gt({ context: "button: do not go to the next Bot now" })`Later`}
        onPress={props.onLater}
      />
    </Animated.View>
  );
}

export function NukoChatAsks(props: { readonly botRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigation = useNavigation();
  const desk = useBotDesk(props.botRef);
  const { bot, ready, asks, onRow, ownControls, onTheWay, failures, next } = desk;
  const [start, setStart] = useState<string | null>(null);
  const [said, setSaid] = useState<ReadonlyArray<Said>>([]);
  const [held, setHeld] = useState<Item | null>(null);
  const [asked, setAsked] = useState(false);
  const [later, setLater] = useState(false);
  const [skipped, setSkipped] = useState<ReadonlyArray<string>>([]);
  const settling = useRef<{ key: string; timer: ReturnType<typeof setTimeout> }>(undefined);
  useDeskOnScreen(props.botRef, bot !== null && ready);
  if (bot === null || !ready) return null;
  const answered = new Set(said.map((entry) => entry.key));
  if (start === null && onRow !== null) setStart(onRow);
  const waiting = askStartingWith(asks, start, deskDecisionKey).filter(
    (item) => !answered.has(askKey(item)) || item.card?.delivery === "failed",
  );
  const { fresh, order } = askTurns(waiting, skipped, askKey);
  const open = held ?? order[0];
  const others = (list: ReadonlyArray<Item>) => list.find((item) => item !== open) ?? null;
  const nextHere = others(fresh) ?? (next === null ? others(order) : null);
  const busy = open !== undefined || ownControls;
  const skip = () => {
    if (open === undefined || nextHere === null) return;
    void Haptics.selectionAsync();
    noteNext(nextHere);
    setSkipped(askLater(skipped, askKey(open)));
  };
  if (busy && !asked) setAsked(true);
  if (busy && later) setLater(false);
  const push = (thread: ScopedThreadRef) =>
    navigation.dispatch(StackActions.push("Thread", { ...thread }));
  const replace = (thread: ScopedThreadRef) =>
    navigation.dispatch(StackActions.replace("Thread", { ...thread }));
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
      {onTheWay.map((question) => (
        <NukoAnswerOnItsWay key={question.questionId} bot={identity} question={question} />
      ))}
      {open === undefined ? null : (
        <AskCard
          key={askKey(open)}
          item={open}
          onOpen={push}
          onStep={() => navigation.navigate("ThreadBackgroundWork", { ...props.botRef })}
          onAnswer={(about, answer) => {
            const key = askKey(open);
            if (answer === null) {
              if (settling.current?.key === key) {
                clearTimeout(settling.current.timer);
                setHeld(null);
              }
              setSaid((current) => current.filter((entry) => entry.key !== key));
              return;
            }
            setHeld(open);
            const timer = setTimeout(() => {
              setSaid((current) => [
                ...current,
                { key, about, answer, inChat: open.questionId !== undefined },
              ]);
              setHeld(null);
            }, HOLD_MS);
            settling.current = { key, timer };
            AccessibilityInfo.announceForAccessibility(answer);
          }}
        />
      )}
      {nextHere === null ? null : (
        <View className="mb-1 items-center">
          <Button
            tone="text"
            fullWidth
            label={gt({
              context:
                "button under a Bot's request: leave it for later and show the next thing this Bot needs",
            })`Later, show the next one`}
            onPress={skip}
          />
        </View>
      )}
      {next === null || !asked || later || nextHere !== null ? null : (
        <NextBot
          key={`${busy}:${next.bot.id}`}
          item={next}
          skipping={busy}
          onOpen={replace}
          onLater={() => setLater(true)}
        />
      )}
    </View>
  );
}
