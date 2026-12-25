import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
  type NukoBotChatEvent,
  type NukoBotQuestionAnswer,
  type NukoBotQuestionOption,
  nukoQuestionOptions,
} from "@t3tools/contracts/nuko/botChat";
import { nukoOptionLabel } from "@t3tools/client-runtime/nuko/home-brief";
import {
  nukoComposerAnswerState,
  nukoComposerQuestions,
  nukoDraftCanAnswerByText,
  nukoOptionLetter,
  nukoQuestionCardView,
  nukoQuestionTicks,
  nukoTypedAnswer,
} from "@t3tools/shared/nuko/chatCards";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { type ReactNode, useRef, useState, useSyncExternalStore } from "react";
import {
  type LayoutChangeEvent,
  Platform,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, {
  type DerivedValue,
  type SharedValue,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
} from "react-native-reanimated";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../lib/cn";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import {
  clearComposerDraftContent,
  getComposerDraftSnapshot,
  setComposerDraftNukoAnswer,
  useComposerDraftNukoAnswerSummary,
} from "../../../state/use-composer-drafts";
import { useNukoComposerQuoteTarget } from "../chat/nukoComposerQuote";
import { DecisionOption } from "../home/DecisionOption";
import { useNukoLayout } from "../layout/nukoLayout";
import { noteReply, useAnswerGuard } from "../useAnswerGuard";
import { botChatEnvironment } from "./botChatState";
import { NukoDraftCard } from "./NukoDraftCard";
import { persistNukoQuestionTicks } from "./questionTicksFile";
import {
  deriveNukoComposerCardsMaxHeight,
  deriveNukoComposerSlotMaxHeight,
} from "./composerCardsLayout";

import {
  clearNukoAnswerChoice,
  getNukoAnswerChoice,
  setNukoAnswerChoice,
  subscribeNukoAnswerChoice,
} from "@t3tools/client-runtime/nuko/composer-typing";

const CLIENT = Platform.OS === "android" ? "android" : "ios";
const setChoice = setNukoAnswerChoice;

void persistNukoQuestionTicks().catch(() => {});

/**
 * A lettered row: one of the Bot's options, or "Something else". On a multiple-choice card an
 * option is a checkbox, and a ticked one shows a check and a tinted row.
 */
function OptionRow(props: {
  readonly letter: string;
  readonly label: string;
  readonly chosen?: boolean;
  /** A checkbox on a multiple-choice card. */
  readonly ticked?: boolean;
  readonly muted?: boolean;
  readonly disabled?: boolean;
  readonly hint?: string | undefined;
  readonly onPick?: () => void;
  readonly children: ReactNode;
}) {
  const checkbox = props.ticked !== undefined;
  const filled = props.chosen === true || props.ticked === true;
  const body = (
    <>
      <View
        className={cn(
          "mt-px min-h-6 min-w-6 items-center justify-center rounded-md border px-1",
          filled ? "border-primary bg-primary" : "border-border",
        )}
      >
        <Text
          className={cn(
            "font-sans text-xs",
            checkbox && filled
              ? "text-transparent"
              : filled
                ? "text-primary-foreground"
                : "text-foreground-muted",
          )}
        >
          {props.letter}
        </Text>
        {checkbox && filled ? (
          <View className="absolute inset-0 items-center justify-center">
            <SymbolView
              name="checkmark"
              size={Platform.OS === "android" ? 16 : 12}
              tintColorClassName="accent-primary-foreground"
              type="monochrome"
            />
          </View>
        ) : null}
      </View>
      <View className="min-w-0 flex-1">{props.children}</View>
    </>
  );
  const tint = props.ticked === true && "bg-primary/10";
  if (props.onPick === undefined) {
    return (
      <View
        accessibilityLabel={props.label}
        className={cn(
          "min-h-11 flex-row items-start gap-3 rounded-xl px-1 py-2",
          !filled && "opacity-60",
          tint,
        )}
      >
        {body}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole={checkbox ? "checkbox" : "button"}
      accessibilityLabel={props.label}
      accessibilityHint={props.hint}
      accessibilityState={{
        disabled: props.disabled === true,
        ...(checkbox ? { checked: props.ticked === true } : {}),
      }}
      disabled={props.disabled}
      onPress={props.onPick}
      className={cn(
        "min-h-11 flex-row items-start gap-3 rounded-xl px-1 py-2 active:bg-subtle",
        tint,
      )}
    >
      {body}
    </Pressable>
  );
}

/**
 * A Bot's question in its chat: the question, its lettered options, and "Something else", which
 * moves to the message box. Every card stays answerable until the owner answers it; then it shows his
 * choice or his words, and whether the Bot has them yet.
 */
export function NukoQuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly event: Extract<NukoBotChatEvent, { kind: "question" }>;
  readonly wholeDraft?: boolean;
  readonly bare?: boolean;
  readonly onAnswered?: ((label: string) => void) | undefined;
  readonly onSomethingElse?: () => void;
}) {
  if (props.event.draft !== undefined) {
    return (
      <NukoDraftCard
        environmentId={props.environmentId}
        botThreadId={props.botThreadId}
        questionId={props.event.questionId}
        question={props.event.question}
        draft={props.event.draft}
        wholeBody={props.wholeDraft === true}
        bare={props.bare === true}
        onAnswered={props.onAnswered}
      />
    );
  }
  return (
    <QuestionCard
      environmentId={props.environmentId}
      botThreadId={props.botThreadId}
      questionId={props.event.questionId}
      question={props.event.question}
      options={props.event.options}
      multiSelect={props.event.multiSelect === true}
      bare={props.bare === true}
      onAnswered={props.onAnswered}
      {...(props.onSomethingElse === undefined ? {} : { onSomethingElse: props.onSomethingElse })}
    />
  );
}

function QuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly questionId: string;
  readonly question: string;
  readonly options: ReadonlyArray<NukoBotQuestionOption>;
  readonly multiSelect: boolean;
  readonly bare?: boolean;
  readonly onAnswered?: ((label: string) => void) | undefined;
  readonly onSomethingElse?: () => void;
}) {
  const gt = useGT();
  const botsFirst = useNukoLayout().layout === "conversations";
  const [sent, setSent] = useState<ReadonlyArray<number>>([]);
  // "Something else" puts the caret in the message box so typed words answer this card.
  const composer = useNukoComposerQuoteTarget(
    scopedThreadKey(props.environmentId, props.botThreadId),
  );
  const state = useEnvironmentQuery(
    botChatEnvironment.live({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId },
    }),
  ).data;
  const answer = useAtomCommand(botChatEnvironment.answerQuestion, { label: "question answer" });
  const retry = useAtomCommand(botChatEnvironment.retryAnswer, { label: "question answer retry" });
  const dismiss = useAtomCommand(botChatEnvironment.dismissQuestion, {
    label: "question dismiss",
  });
  const canOperate = useAtomValue(
    botChatEnvironment.answerQuestion.permissionAtom(props.environmentId),
  );
  const canDismissOperate = useAtomValue(
    botChatEnvironment.dismissQuestion.permissionAtom(props.environmentId),
  );
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const listed = state?.questions?.find((q) => q.questionId === props.questionId);
  // The live state lists the newest answered cards only; an older one reads its own.
  const older = useEnvironmentQuery(
    state?.questions !== undefined && listed === undefined
      ? botChatEnvironment.questionState({
          environmentId: props.environmentId,
          input: { threadId: props.botThreadId, questionId: props.questionId },
        })
      : null,
  ).data;
  const question = listed ?? older ?? undefined;
  const view = nukoQuestionCardView(question);
  const open = view.status === "open";
  const canDismiss = open || (view.status === "answered" && view.delivery === "failed");
  const guard = useAnswerGuard(props.questionId, canDismiss);
  const ticks = useSyncExternalStore(nukoQuestionTicks.subscribe, () =>
    nukoQuestionTicks.get(props.questionId),
  );
  const send = (picked: NukoBotQuestionAnswer) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setSent("options" in picked ? picked.options : "option" in picked ? [picked.option] : []);
    return answer({
      environmentId: props.environmentId,
      input: {
        threadId: props.botThreadId,
        questionId: props.questionId,
        answer: picked,
        client: CLIENT,
      },
    })
      .then((result) => {
        const accepted = result._tag === "Success" && result.value.accepted;
        if (!accepted) setSent([]);
        else if ("option" in picked || "options" in picked)
          props.onAnswered?.(
            ("options" in picked ? picked.options : [picked.option])
              .map((index) => nukoOptionLabel(props.options[index]?.label ?? "").text)
              .join(", "),
          );
        if (accepted) {
          nukoQuestionTicks.clear(props.questionId);
          clearNukoAnswerChoice(
            scopedThreadKey(props.environmentId, props.botThreadId),
            props.questionId,
          );
        }
        void Haptics.notificationAsync(
          accepted
            ? Haptics.NotificationFeedbackType.Success
            : Haptics.NotificationFeedbackType.Error,
        );
        return accepted;
      })
      .finally(() => {
        sending.current = false;
        setBusy(false);
      });
  };
  const pick = (option: number) => {
    void Haptics.selectionAsync();
    if (!props.multiSelect) return send({ option });
    nukoQuestionTicks.toggle(props.questionId, option);
  };
  const sendAgain = () => {
    setBusy(true);
    return retry({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId, questionId: props.questionId },
    }).finally(() => setBusy(false));
  };
  const dismissCard = () => {
    setBusy(true);
    return dismiss({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId, questionId: props.questionId },
    })
      .then((result) => {
        const ok = result._tag === "Success";
        if (ok) {
          nukoQuestionTicks.clear(props.questionId);
        }
        void Haptics.notificationAsync(
          ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
        );
        return ok;
      })
      .finally(() => setBusy(false));
  };
  const otherLetter = nukoOptionLetter(props.options.length);
  const somethingElse = gt({
    context: "the last choice on a Bot's question card; it moves to the message box",
  })`Something else`;
  const pickOther = !open
    ? undefined
    : (props.onSomethingElse ??
      (composer === null
        ? undefined
        : () => {
            const key = scopedThreadKey(props.environmentId, props.botThreadId);
            setChoice(key, { kind: "card", questionId: props.questionId });
            // Words already in the message box now answer this card.
            setComposerDraftNukoAnswer(key, {
              kind: "question",
              questionId: props.questionId,
              question: props.question,
              explicit: true,
            });
            // The tap's own end can take focus back; focus on the next frame, after it.
            requestAnimationFrame(() => composer.editorRef.current?.focus());
          }));
  const settled = sent.length > 0 || !open;
  const isChosen = (index: number) =>
    view.status === "answered" ? view.picked.includes(index) : sent.includes(index);
  return (
    <View
      className={cn(
        props.bare
          ? "gap-2"
          : botsFirst
            ? "mb-3 gap-2 rounded-[26px] border border-border bg-card p-3.5"
            : "mb-3 gap-0.5 rounded-[20px] border border-border bg-card-alt px-3 pt-3.5 pb-2",
      )}
    >
      <View className="flex-row items-start gap-2 px-1 pb-1.5">
        <Text
          selectable
          accessibilityRole={botsFirst ? "header" : undefined}
          className={cn(
            "min-w-0 flex-1 font-t3-bold text-foreground",
            props.bare ? "text-xl" : botsFirst ? "text-lg" : "text-[15px]",
          )}
        >
          {props.question}
        </Text>
        {canDismiss ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt({
              context: "button: dismiss an open question card",
            })`Dismiss question`}
            accessibilityState={{ disabled: !canDismissOperate || busy }}
            disabled={!canDismissOperate || busy}
            hitSlop={8}
            accessibilityHint={guard.hint}
            onPress={() => guard.press(dismissCard)}
            className={cn(
              "-me-1 -mt-1 size-8 items-center justify-center rounded-lg active:bg-subtle",
              guard.dimmed,
              (!canDismissOperate || busy) && "opacity-40",
            )}
          >
            <SymbolView
              name="xmark"
              size={13}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
        ) : null}
      </View>
      <View className={cn(botsFirst || props.bare ? "gap-2" : "gap-0.5", guard.dimmed)}>
        {botsFirst ? (
          <>
            {props.multiSelect ? (
              <Text className="-mt-2 px-1 text-sm text-foreground-secondary">
                <T context="a Bot's multiple-choice question card: the owner may tick several options">
                  Pick any that apply
                </T>
              </Text>
            ) : null}
            {props.options.map((option, index) => (
              <DecisionOption
                key={option.label}
                label={option.label}
                detail={option.detail}
                chosen={isChosen(index)}
                ticked={
                  props.multiSelect && view.status !== "unknown"
                    ? isChosen(index) || (open && ticks.includes(index))
                    : undefined
                }
                faded={settled && !isChosen(index)}
                disabled={!canOperate || busy}
                hint={guard.hint}
                onPick={open ? () => guard.press(() => pick(index)) : undefined}
              />
            ))}
            {view.status === "answered" && view.text !== null ? (
              <DecisionOption label={view.text} chosen />
            ) : props.bare ? null : (
              <DecisionOption
                label={somethingElse}
                muted
                faded={settled}
                disabled={!canOperate || busy}
                onPick={pickOther}
              />
            )}
          </>
        ) : (
          <>
            {props.options.map((option, index) => (
              <OptionRow
                key={option.label}
                letter={nukoOptionLetter(index)}
                label={option.label}
                chosen={view.status === "answered" && view.picked.includes(index)}
                {...(props.multiSelect && view.status !== "unknown"
                  ? {
                      ticked:
                        view.status === "answered"
                          ? view.picked.includes(index)
                          : ticks.includes(index),
                    }
                  : {})}
                disabled={!canOperate || busy}
                hint={guard.hint}
                {...(open ? { onPick: () => guard.press(() => pick(index)) } : {})}
              >
                <Text className="font-sans text-[15px] text-foreground">{option.label}</Text>
                {option.detail === undefined ? null : (
                  <Text className="font-sans text-xs text-foreground-muted">{option.detail}</Text>
                )}
              </OptionRow>
            ))}
            {view.status === "answered" && view.text !== null ? (
              <OptionRow letter={otherLetter} label={view.text} chosen>
                <Text selectable className="font-sans text-[15px] text-foreground">
                  {view.text}
                </Text>
              </OptionRow>
            ) : (
              <OptionRow
                letter={otherLetter}
                label={somethingElse}
                muted
                disabled={!canOperate}
                {...(pickOther === undefined ? {} : { onPick: pickOther })}
              >
                <Text className="font-sans text-[15px] text-foreground-muted">{somethingElse}</Text>
              </OptionRow>
            )}
          </>
        )}
        {open && props.multiSelect && botsFirst ? (
          <View className="gap-2 pt-1">
            <Button
              fullWidth
              tone="primary"
              label={gt({
                context: "button on a Bot's multiple-choice question card: send the ticked options",
              })`Send`}
              loading={busy}
              disabled={!canOperate || ticks.length === 0}
              accessibilityHint={guard.hint}
              onPress={() => guard.press(() => send({ options: [...ticks] }))}
            />
          </View>
        ) : open && props.multiSelect ? (
          <View className="flex-row items-center justify-end gap-3 px-1 pt-1">
            <Text className="min-w-0 flex-1 font-sans text-xs text-foreground-muted">
              <T context="a Bot's multiple-choice question card: the owner may tick several options">
                Pick any that apply
              </T>
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: !canOperate || busy || ticks.length === 0 }}
              disabled={!canOperate || busy || ticks.length === 0}
              accessibilityHint={guard.hint}
              onPress={() => guard.press(() => send({ options: [...ticks] }))}
              className={cn(
                "min-h-11 justify-center rounded-xl bg-primary px-4 active:opacity-70",
                (!canOperate || busy || ticks.length === 0) && "opacity-40",
              )}
            >
              <Text className="font-t3-bold text-[14px] text-primary-foreground">
                <T context="button on a Bot's multiple-choice question card: send the ticked options">
                  Send
                </T>
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
      {view.status === "answered" && view.delivery === "delivered" && !props.bare ? (
        <Text className="px-1 pt-0.5 font-sans text-xs text-foreground-muted">
          {view.answeredBy !== null ? (
            gt({
              context: "a Bot's question card that the chief-of-staff Bot answered",
            })`Answered by ${{ name: view.answeredBy.name }}`
          ) : (
            <T context="a Bot's question card that the owner answered">Answered</T>
          )}
        </Text>
      ) : null}
      {view.status === "answered" && view.delivery === "waiting" && !props.bare ? (
        <Text className="px-1 pt-0.5 font-sans text-xs text-foreground-muted">
          {view.answeredBy !== null ? (
            gt({
              context:
                "a Bot's question card: the chief-of-staff Bot answered, and the answer waits for the asking Bot",
            })`Answered by ${{ name: view.answeredBy.name }}. Waiting for the Bot.`
          ) : (
            <T context="a Bot's question card: the owner answered, and their answer waits for the Bot or the Bot is reading it">
              Answered. Waiting for the Bot.
            </T>
          )}
        </Text>
      ) : null}
      {view.status === "answered" && view.delivery === "failed" ? (
        <View className="flex-row items-center gap-3 px-1 pt-0.5">
          <Text className="min-w-0 flex-1 font-sans text-xs text-warning-foreground">
            {view.answeredBy !== null ? (
              gt({
                context:
                  "a Bot's question card: the chief-of-staff Bot's answer did not reach the asking Bot",
              })`${{ name: view.answeredBy.name }}'s answer did not reach the Bot.`
            ) : (
              <T context="a Bot's question card: the owner's answer did not reach the Bot">
                Your answer did not reach the Bot.
              </T>
            )}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: !canOperate || busy }}
            disabled={!canOperate || busy}
            accessibilityHint={guard.hint}
            onPress={() => guard.press(sendAgain)}
            className={cn("min-h-11 justify-center rounded-xl px-3 active:bg-subtle", guard.dimmed)}
          >
            <Text className="font-t3-bold text-[13px] text-foreground">
              <T context="button on a Bot's question card: send the owner's same answer to the Bot again">
                Send again
              </T>
            </Text>
          </Pressable>
        </View>
      ) : null}
      {view.status === "closed" ? (
        <Text className="px-1 pt-0.5 font-sans text-xs text-foreground-muted">
          {view.by === "bot" ? (
            view.reason !== null ? (
              gt({
                context: "a Bot's question card that the Bot closed with a reason",
              })`Resolved: ${{ reason: view.reason }}`
            ) : (
              <T context="a Bot's question card that the Bot closed">Resolved</T>
            )
          ) : (
            <T context="a Bot's question card that the owner dismissed">Dismissed</T>
          )}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * The stranded cards' height, derived on the UI thread from the panels above and the stack below
 * them, never from the cards' own height. `slotStyle` bounds the cards and the stack below
 * together, so layout shrinks the cards in the frame the stack grows, before it is measured.
 */
export function useNukoComposerCardsMaxHeight(input: {
  /** Off for a thread that is not a Bot: nothing is measured or derived. */
  readonly enabled: boolean;
  readonly screenAreaHeight: number;
  readonly navigationHeaderHeight: number;
  readonly bottomInset: number;
  /** `useReanimatedKeyboardAnimation().height`: negative while the keyboard is up. */
  readonly keyboardTranslation: SharedValue<number>;
  readonly keyboardProgress: SharedValue<number>;
  readonly keyboardOffset: number;
  readonly keyboardStickyEnabled: boolean;
  /** The screen's estimate of the composer's height, until the first measurement. */
  readonly initialBelowHeight: number;
  readonly composerSlotHidden: boolean;
}) {
  const aboveHeight = useSharedValue(0);
  const belowHeight = useSharedValue(input.initialBelowHeight);
  const {
    enabled,
    screenAreaHeight,
    navigationHeaderHeight,
    bottomInset,
    keyboardTranslation,
    keyboardProgress,
    keyboardOffset,
    keyboardStickyEnabled,
    composerSlotHidden,
  } = input;
  // Reanimated re-runs a worklet only for shared values in its own closure: read each one here,
  // never behind a helper function, or the keyboard and the measurements stop updating the room.
  const room = useDerivedValue(() => {
    const geometry = {
      screenAreaHeight,
      navigationHeaderHeight,
      bottomInset,
      keyboardHeight: keyboardStickyEnabled ? -keyboardTranslation.value : 0,
      keyboardOffset,
      keyboardProgress: keyboardStickyEnabled ? keyboardProgress.value : 0,
      aboveHeight: aboveHeight.value,
      belowHeight: belowHeight.value,
    };
    return {
      cards: enabled ? deriveNukoComposerCardsMaxHeight(geometry) : 0,
      slot: deriveNukoComposerSlotMaxHeight(geometry),
    };
  });
  const maxHeight = useDerivedValue(() => room.value.cards);
  const slotStyle = useAnimatedStyle(() => ({
    maxHeight: room.value.slot,
    justifyContent: "flex-end" as const,
  }));
  return {
    maxHeight,
    slotStyle,
    onAboveLayout: (event: LayoutChangeEvent) => {
      // No panel open is a real zero.
      aboveHeight.set(Math.max(0, event.nativeEvent.layout.height));
    },
    onBelowLayout: (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      // A hidden composer slot lays out at zero; a message box on screen is never zero tall.
      if (composerSlotHidden || height <= 0) return;
      belowHeight.set(height);
    },
  };
}

/**
 * Cards the chat cannot draw at the Bot's tool result (a rewind past their asking turn, or a
 * result never saved): shown above the message box while they wait on the owner or on the Bot. Several
 * scroll within `maxHeight` instead of pushing the older ones off the screen.
 */
export function NukoComposerQuestionCards(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly maxHeight: DerivedValue<number>;
}) {
  const state = useEnvironmentQuery(
    botChatEnvironment.live({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId },
    }),
  ).data;
  const cards = nukoComposerQuestions(state?.questions);
  const maxHeight = props.maxHeight;
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: maxHeight.value }));
  if (cards.length === 0) return null;
  return (
    <Animated.View style={heightStyle} className="shrink overflow-hidden bg-screen">
      <ScrollView
        style={{ flexShrink: 1 }}
        contentContainerClassName="px-4 pt-2"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
      >
        {cards.map((card) =>
          card.draft !== undefined ? (
            <NukoDraftCard
              key={card.questionId}
              environmentId={props.environmentId}
              botThreadId={props.botThreadId}
              questionId={card.questionId}
              question={card.question}
              draft={card.draft}
              composerMaxHeight={maxHeight}
            />
          ) : (
            <QuestionCard
              key={card.questionId}
              environmentId={props.environmentId}
              botThreadId={props.botThreadId}
              questionId={card.questionId}
              question={card.question}
              options={nukoQuestionOptions(card)}
              multiSelect={card.multiSelect === true}
            />
          ),
        )}
      </ScrollView>
    </Animated.View>
  );
}

export type NukoAnswerTarget =
  | {
      readonly kind: "loading";
      readonly questionId: string;
      readonly question: string;
      readonly error: string | null;
      readonly retry: () => void;
      readonly sendAsMessage: () => void;
    }
  | {
      readonly kind: "answering";
      readonly questionId: string;
      readonly question: string;
      /** Typed words go out as an ordinary message instead of answering this card. */
      readonly sendAsMessage: () => void;
    }
  | {
      readonly kind: "answered";
      readonly questionId: string;
      readonly question: string;
      readonly closed?: true;
      readonly next: { readonly questionId: string; readonly question: string } | null;
      readonly sendAsMessage: () => void;
      readonly answerNext: (() => void) | null;
    };

/**
 * Single source of truth for both the message box's answer line and Send: answering an open card,
 * holding a draft whose card was answered elsewhere, or null for an ordinary message.
 */
export function useNukoAnswerTarget(
  environmentId: EnvironmentId,
  thread: (Parameters<typeof nukoIsBot>[0] & { readonly id: ThreadId }) | null | undefined,
): NukoAnswerTarget | null {
  const botId = nukoIsBot(thread, true) ? thread.id : null;
  const key = botId === null ? null : scopedThreadKey(environmentId, botId);
  const query = useEnvironmentQuery(
    botId === null ? null : botChatEnvironment.live({ environmentId, input: { threadId: botId } }),
  );
  const state = query.data;
  const choice = useSyncExternalStore(subscribeNukoAnswerChoice, () => getNukoAnswerChoice(key));
  const draftSummary = useComposerDraftNukoAnswerSummary(key);
  if (key === null) return null;
  const resolved = nukoComposerAnswerState({
    questions: state == null ? undefined : (state.questions ?? null),
    choice,
    meta: draftSummary,
    binding: draftSummary.binding,
  });
  if (resolved.kind === "none") return null;
  const sendAsMessage = () => {
    clearNukoAnswerChoice(key);
    setComposerDraftNukoAnswer(key, { kind: "message" });
  };
  if (resolved.kind === "loading") {
    return {
      kind: "loading",
      questionId: resolved.questionId,
      question: resolved.question,
      error: query.error,
      retry: query.refresh,
      sendAsMessage,
    };
  }
  if (resolved.kind === "answering") {
    return {
      kind: "answering",
      questionId: resolved.questionId,
      question: resolved.question,
      sendAsMessage,
    };
  }
  const next = resolved.next;
  return {
    kind: "answered",
    questionId: resolved.questionId,
    question: resolved.question,
    ...(resolved.closed ? { closed: true as const } : {}),
    next,
    sendAsMessage,
    answerNext:
      next === null
        ? null
        : () => {
            setChoice(key, { kind: "card", questionId: next.questionId });
            setComposerDraftNukoAnswer(key, {
              kind: "question",
              questionId: next.questionId,
              question: next.question,
              explicit: true,
            });
          },
  };
}

/** Above the message box while typed words target a card or wait for a choice after it closed. */
export function NukoAnswerLine(props: { readonly target: NukoAnswerTarget }) {
  const gt = useGT();
  const largeText = useWindowDimensions().fontScale >= 1.5;
  if (props.target.kind === "loading") {
    if (props.target.error === null) return null;
    const { retry, sendAsMessage } = props.target;
    return (
      <View className="gap-1 bg-screen px-4 py-1.5">
        <Text className="font-sans text-xs text-warning-foreground" numberOfLines={2}>
          {props.target.error}
        </Text>
        <View className="flex-row flex-wrap items-center gap-4">
          <Pressable accessibilityRole="button" onPress={retry} className="py-1">
            <Text className="font-t3-bold text-xs text-foreground">{gt`Try again`}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={sendAsMessage} className="py-1">
            <Text className="font-sans text-xs text-foreground">
              {gt({
                context: "type an ordinary message instead of answering a question card",
              })`Send a message instead`}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }
  if (props.target.kind === "answered") {
    const { answerNext, sendAsMessage } = props.target;
    return (
      <View className="gap-1 bg-screen px-4 py-1.5">
        <Text className="font-sans text-xs text-warning-foreground" numberOfLines={2}>
          {props.target.closed
            ? gt({
                context:
                  "above the message box: the question card this draft was typed for was dismissed or closed",
              })`No longer open: ${{ question: props.target.question }}`
            : gt({
                context:
                  "above the message box: the question card this draft was typed for is no longer open",
              })`Already answered: ${{ question: props.target.question }}`}
        </Text>
        <View className="flex-row flex-wrap items-center gap-4">
          {answerNext === null ? null : (
            <Pressable accessibilityRole="button" onPress={answerNext} className="py-1">
              <Text className="font-t3-bold text-xs text-foreground">
                {gt({
                  context: "switch the message box's draft to answer the next open question card",
                })`Answer next`}
              </Text>
            </Pressable>
          )}
          <Pressable accessibilityRole="button" onPress={sendAsMessage} className="py-1">
            <Text className="font-sans text-xs text-foreground">
              {gt({
                context: "type an ordinary message instead of answering a question card",
              })`Send a message instead`}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }
  const answeringLabel = gt({
    context: "above the message box: typed words answer this question card",
  })`Answering: ${{ question: props.target.question }}`;
  return (
    <View
      className={cn(
        "gap-2 bg-screen px-4 py-1.5",
        largeText ? "flex-col items-start" : "flex-row items-center",
      )}
    >
      <Text
        accessible
        accessibilityLabel={answeringLabel}
        className={cn(
          "font-sans text-xs text-foreground-muted",
          largeText ? "w-full" : "min-w-0 flex-1",
        )}
        numberOfLines={largeText ? 2 : 1}
      >
        {answeringLabel}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={props.target.sendAsMessage}
        className={cn("py-1", !largeText && "max-w-[45%]")}
      >
        <Text className="font-sans text-xs text-foreground">
          {gt({
            context: "type an ordinary message instead of answering a question card",
          })`Send a message instead`}
        </Text>
      </Pressable>
    </View>
  );
}

/**
 * Sends the message box's words as the answer to a card, as in Grok Bot's chat; true when the send
 * was handled (answered, or held because the card changed / failed). A draft with attachments or
 * context, a slash command, a fresh-session draft or a message-bound draft goes out as a message.
 */
export function useNukoAnswerFromComposer(environmentId: EnvironmentId, threadId: ThreadId) {
  const answer = useAtomCommand(botChatEnvironment.answerQuestion, { label: "question answer" });
  return async (questionId: string, draftKey: string) => {
    const draft = getComposerDraftSnapshot(draftKey);
    const text = draft.text.trim();
    if (
      text === "" ||
      !nukoDraftCanAnswerByText({
        text: draft.text,
        hasAttachmentsOrContext: draft.attachments.length > 0 || draft.context !== undefined,
        freshContext: draft.freshContext === true,
        maxChars: NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
      })
    )
      return false;
    if (draft.nukoAnswer?.kind !== "question" || draft.nukoAnswer.explicit !== true) return false;
    // Stale closure guard: never answer a different card or silently fall through to a message.
    if (draft.nukoAnswer.questionId !== questionId) return true;
    const result = await noteReply(
      questionId,
      answer({
        environmentId,
        input: {
          threadId,
          questionId,
          answer: nukoTypedAnswer(nukoQuestionTicks.get(questionId), text),
          client: CLIENT,
        },
      }),
    );
    if (result._tag !== "Success" || !result.value.accepted) return true;
    nukoQuestionTicks.clear(questionId);
    clearNukoAnswerChoice(draftKey, questionId);
    const now = getComposerDraftSnapshot(draftKey);
    if (
      now.text === draft.text &&
      now.attachments.length === 0 &&
      now.context === undefined &&
      now.nukoAnswer?.kind === "question" &&
      now.nukoAnswer.questionId === questionId
    )
      clearComposerDraftContent(draftKey);
    return true;
  };
}
