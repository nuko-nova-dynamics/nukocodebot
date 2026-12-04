import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
  nukoIsBot,
  type NukoBotChatEvent,
  type NukoBotQuestionOption,
  type ThreadId,
} from "@t3tools/contracts";
import {
  type NukoAnswerChoice,
  nukoComposerAnswerState,
  nukoComposerQuestions,
  nukoDraftCanAnswerByText,
  nukoOpenQuestionIds,
  nukoOptionLetter,
  nukoQuestionCardView,
} from "@t3tools/shared/nuko/chatCards";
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
import { useKeyboardState } from "react-native-keyboard-controller";

import { AppText as Text } from "../../../components/ui/AppText";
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
import { botChatEnvironment } from "./botChatState";

const CLIENT = Platform.OS === "android" ? "android" : "ios";

// Per Bot chat: pre-typing choice for an empty message box (picked Something else, or detached).
// Non-empty drafts store their persisted binding on the draft itself in `use-composer-drafts`.
const choices = new Map<string, NukoAnswerChoice>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
function setChoice(key: string, choice: NukoAnswerChoice) {
  choices.set(key, choice);
  for (const listener of listeners) listener();
}

function OptionRow(props: {
  readonly letter: string;
  readonly label: string;
  readonly chosen?: boolean;
  readonly muted?: boolean;
  readonly disabled?: boolean;
  readonly onPick?: () => void;
  readonly children: ReactNode;
}) {
  const body = (
    <>
      <View
        className={cn(
          "mt-px size-6 items-center justify-center rounded-md border",
          props.chosen ? "border-primary bg-primary" : "border-border",
        )}
      >
        <Text
          className={cn(
            "font-sans text-xs",
            props.chosen ? "text-primary-foreground" : "text-foreground-muted",
          )}
        >
          {props.letter}
        </Text>
      </View>
      <View className="min-w-0 flex-1">{props.children}</View>
    </>
  );
  if (props.onPick === undefined) {
    return (
      <View
        accessibilityLabel={props.label}
        className={cn(
          "min-h-11 flex-row items-start gap-3 px-1 py-2",
          !props.chosen && "opacity-60",
        )}
      >
        {body}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPick}
      className="min-h-11 flex-row items-start gap-3 rounded-xl px-1 py-2 active:bg-subtle"
    >
      {body}
    </Pressable>
  );
}

/**
 * A Bot's question in its chat: the question, its lettered options, and "Something else", which
 * moves to the message box. Every card stays answerable until Julio answers it; then it shows his
 * choice or his words, and whether the Bot has them yet.
 */
export function NukoQuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly event: Extract<NukoBotChatEvent, { kind: "question" }>;
}) {
  return (
    <QuestionCard
      environmentId={props.environmentId}
      botThreadId={props.botThreadId}
      questionId={props.event.questionId}
      question={props.event.question}
      options={props.event.options}
    />
  );
}

function QuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly questionId: string;
  readonly question: string;
  readonly options: ReadonlyArray<NukoBotQuestionOption>;
}) {
  const gt = useGT();
  // "Something else" puts the caret in the message box, where typed words answer the newest card.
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
  const canOperate = useAtomValue(
    botChatEnvironment.answerQuestion.permissionAtom(props.environmentId),
  );
  const [busy, setBusy] = useState(false);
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
  const pick = (option: number) => {
    setBusy(true);
    void answer({
      environmentId: props.environmentId,
      input: {
        threadId: props.botThreadId,
        questionId: props.questionId,
        answer: { option },
        client: CLIENT,
      },
    }).finally(() => setBusy(false));
  };
  const sendAgain = () => {
    setBusy(true);
    void retry({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId, questionId: props.questionId },
    }).finally(() => setBusy(false));
  };
  const otherLetter = nukoOptionLetter(props.options.length);
  const somethingElse = gt({
    context: "the last choice on a Bot's question card; it moves to the message box",
  })`Something else`;
  return (
    <View className="mb-3 gap-0.5 rounded-[20px] border border-border bg-card-alt px-3 pt-3.5 pb-2">
      <Text selectable className="px-1 pb-1.5 font-t3-bold text-[15px] text-foreground">
        {props.question}
      </Text>
      {props.options.map((option, index) => (
        <OptionRow
          key={option.label}
          letter={nukoOptionLetter(index)}
          label={option.label}
          chosen={view.status === "answered" && view.option === index}
          disabled={!canOperate || busy}
          {...(open ? { onPick: () => pick(index) } : {})}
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
          {...(open && composer !== null
            ? {
                onPick: () => {
                  const key = scopedThreadKey(props.environmentId, props.botThreadId);
                  setChoice(key, { kind: "card", questionId: props.questionId });
                  // Words already in the message box now answer this card.
                  setComposerDraftNukoAnswer(key, {
                    kind: "question",
                    questionId: props.questionId,
                    question: props.question,
                  });
                  // The tap's own end can take focus back; focus on the next frame, after it.
                  requestAnimationFrame(() => composer.editorRef.current?.focus());
                },
              }
            : {})}
        >
          <Text className="font-sans text-[15px] text-foreground-muted">{somethingElse}</Text>
        </OptionRow>
      )}
      {view.status === "answered" && view.delivery === "delivered" ? (
        <Text className="px-1 pt-0.5 font-sans text-xs text-foreground-muted">
          <T context="a Bot's question card that Julio answered">Answered</T>
        </Text>
      ) : null}
      {view.status === "answered" && view.delivery === "waiting" ? (
        <Text className="px-1 pt-0.5 font-sans text-xs text-foreground-muted">
          <T context="a Bot's question card: Julio answered, and his answer waits for the Bot or the Bot is reading it">
            Answered. Waiting for the Bot.
          </T>
        </Text>
      ) : null}
      {view.status === "answered" && view.delivery === "failed" ? (
        <View className="flex-row items-center gap-3 px-1 pt-0.5">
          <Text className="min-w-0 flex-1 font-sans text-xs text-warning-foreground">
            <T context="a Bot's question card: Julio's answer did not reach the Bot">
              Your answer did not reach the Bot.
            </T>
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: !canOperate || busy }}
            disabled={!canOperate || busy}
            onPress={sendAgain}
            className="min-h-11 justify-center rounded-xl px-3 active:bg-subtle"
          >
            <Text className="font-t3-bold text-[13px] text-foreground">
              <T context="button on a Bot's question card: send Julio's same answer to the Bot again">
                Send again
              </T>
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

/**
 * Cards the chat cannot draw at the Bot's tool result, because the server stopped before saving
 * it: shown above the message box while they wait on Julio or on the Bot.
 */
const CARDS_GAP = 12;

/**
 * The room stranded cards get: what the screen's composer overlay leaves below the header, without
 * the cards themselves. The two layouts arrive in either order, so both go through a ref. The
 * overlay is measured while cards exist, not while they have height: a cap of zero must still hear
 * the message box shrink.
 */
export function useNukoComposerCardsRoom(input: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId | null;
  /** Height between the header and the keyboard. */
  readonly viewportHeight: number;
}) {
  const state = useEnvironmentQuery(
    input.botThreadId === null
      ? null
      : botChatEnvironment.live({
          environmentId: input.environmentId,
          input: { threadId: input.botThreadId },
        }),
  ).data;
  const shown = nukoComposerQuestions(state?.questions).length > 0;
  const [layout, setLayout] = useState({ overlay: 0, cards: 0 });
  const latest = useRef({ overlay: 0, cards: 0 });
  const commit = () => {
    const next = latest.current;
    setLayout((current) =>
      current.overlay === next.overlay && current.cards === next.cards ? current : { ...next },
    );
  };
  return {
    room: input.viewportHeight - (layout.overlay - layout.cards) - CARDS_GAP,
    onCardsLayout: (event: LayoutChangeEvent) => {
      latest.current = { ...latest.current, cards: event.nativeEvent.layout.height };
      commit();
    },
    onOverlayLayout: (event: LayoutChangeEvent) => {
      latest.current = { ...latest.current, overlay: event.nativeEvent.layout.height };
      // Only while cards exist, so typing does not re-render the screen.
      if (shown) commit();
    },
  };
}

export function NukoComposerQuestionCards(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  /** Height between the header and what sits below the cards (the message box, the keyboard). */
  readonly room: number;
  readonly onLayout: (event: LayoutChangeEvent) => void;
}) {
  const state = useEnvironmentQuery(
    botChatEnvironment.live({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId },
    }),
  ).data;
  const cards = nukoComposerQuestions(state?.questions);
  const { height } = useWindowDimensions();
  const keyboard = useKeyboardState((keyboardState) =>
    keyboardState.isVisible ? keyboardState.height : 0,
  );
  // As on web (40vh), and never past the room the message box leaves: several cards scroll
  // instead of pushing the older ones off the screen. With no cards the screen hears a zero height.
  const maxHeight = Math.max(0, Math.min(props.room, (height - keyboard) * 0.4));
  return (
    <View onLayout={props.onLayout}>
      {cards.length === 0 ? null : (
        <ScrollView
          className="bg-screen"
          style={{ maxHeight }}
          contentContainerClassName="px-4 pt-2"
          keyboardShouldPersistTaps="handled"
        >
          {cards.map((card) => (
            <QuestionCard
              key={card.questionId}
              environmentId={props.environmentId}
              botThreadId={props.botThreadId}
              questionId={card.questionId}
              question={card.question}
              options={card.options}
            />
          ))}
        </ScrollView>
      )}
    </View>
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
      /** Typed words go out as an ordinary message until a card not open now arrives. */
      readonly sendAsMessage: () => void;
    }
  | {
      readonly kind: "answered";
      readonly questionId: string;
      readonly question: string;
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
  const choice = useSyncExternalStore(subscribe, () =>
    key === null ? undefined : choices.get(key),
  );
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
    setChoice(key, { kind: "detached", openIds: nukoOpenQuestionIds(state?.questions) });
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
            });
          },
  };
}

/** Above the message box while typed words target a card or wait for a choice after it closed. */
export function NukoAnswerLine(props: { readonly target: NukoAnswerTarget }) {
  const gt = useGT();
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
          {gt({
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
  return (
    <View className="flex-row items-center gap-2 bg-screen px-4 py-1.5">
      <Text className="min-w-0 flex-1 font-sans text-xs text-foreground-muted" numberOfLines={1}>
        {gt({
          context: "above the message box: typed words answer this question card",
        })`Answering: ${{ question: props.target.question }}`}
      </Text>
      <Pressable accessibilityRole="button" onPress={props.target.sendAsMessage} className="py-1">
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
    if (draft.nukoAnswer?.kind !== "question") return false;
    // Stale closure guard: never answer a different card or silently fall through to a message.
    if (draft.nukoAnswer.questionId !== questionId) return true;
    const result = await answer({
      environmentId,
      input: { threadId, questionId, answer: { text }, client: CLIENT },
    });
    if (result._tag !== "Success" || !result.value.accepted) return true;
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
