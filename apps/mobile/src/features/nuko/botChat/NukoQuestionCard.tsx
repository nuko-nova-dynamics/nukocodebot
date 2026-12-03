import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
  nukoIsBot,
  type NukoBotChatEvent,
  type ThreadId,
} from "@t3tools/contracts";
import {
  type NukoAnswerChoice,
  nukoAnswerTarget,
  nukoOptionLetter,
  nukoQuestionCardView,
} from "@t3tools/shared/nuko/chatCards";
import { T, useGT } from "gt-react-native";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import {
  clearComposerDraftContent,
  getComposerDraftSnapshot,
} from "../../../state/use-composer-drafts";
import { useNukoComposerQuoteTarget } from "../chat/nukoComposerQuote";
import { botChatEnvironment } from "./botChatState";

const CLIENT = Platform.OS === "android" ? "android" : "ios";

// Per Bot chat: the card Julio picked Something else on, or that he chose to send a message.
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
 * choice or his words.
 */
export function NukoQuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly event: Extract<NukoBotChatEvent, { kind: "question" }>;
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
  const canOperate = useAtomValue(
    botChatEnvironment.answerQuestion.permissionAtom(props.environmentId),
  );
  const [busy, setBusy] = useState(false);
  const question = state?.questions?.find((q) => q.questionId === props.event.questionId);
  const view = nukoQuestionCardView(question);
  const open = view.status === "open";
  const pick = (option: number) => {
    setBusy(true);
    void answer({
      environmentId: props.environmentId,
      input: {
        threadId: props.botThreadId,
        questionId: props.event.questionId,
        answer: { option },
        client: CLIENT,
      },
    }).finally(() => setBusy(false));
  };
  const otherLetter = nukoOptionLetter(props.event.options.length);
  const somethingElse = gt({
    context: "the last choice on a Bot's question card; it moves to the message box",
  })`Something else`;
  return (
    <View className="mb-3 gap-0.5 rounded-[20px] border border-border bg-card-alt px-3 pt-3.5 pb-2">
      <Text selectable className="px-1 pb-1.5 font-t3-bold text-[15px] text-foreground">
        {props.event.question}
      </Text>
      {props.event.options.map((option, index) => (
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
                  setChoice(scopedThreadKey(props.environmentId, props.botThreadId), {
                    kind: "card",
                    questionId: props.event.questionId,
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
      {view.status === "answered" ? (
        <Text className="px-1 pt-0.5 font-sans text-xs text-foreground-muted">
          <T context="a Bot's question card that Julio answered">Answered</T>
        </Text>
      ) : null}
    </View>
  );
}

/** The card words typed in this Bot's message box answer, with its question; null for none. */
export function useNukoAnswerTarget(
  environmentId: EnvironmentId,
  thread: (Parameters<typeof nukoIsBot>[0] & { readonly id: ThreadId }) | null | undefined,
) {
  const botId = nukoIsBot(thread, true) ? thread.id : null;
  const state = useEnvironmentQuery(
    botId === null ? null : botChatEnvironment.live({ environmentId, input: { threadId: botId } }),
  ).data;
  const key = botId === null ? null : scopedThreadKey(environmentId, botId);
  const choice = useSyncExternalStore(subscribe, () =>
    key === null ? undefined : choices.get(key),
  );
  if (key === null) return null;
  const target = nukoAnswerTarget(state?.questions, choice);
  return target === null
    ? null
    : {
        questionId: target.questionId,
        question: target.question,
        /** Typed words go out as an ordinary message until a card not open now arrives. */
        detach: () =>
          setChoice(key, {
            kind: "detached",
            openIds: (state?.questions ?? []).flatMap((question) =>
              question.status === "open" ? [question.questionId] : [],
            ),
          }),
      };
}

/** Above the message box while typed words answer a card: which one, and a way out. */
export function NukoAnswerLine(props: {
  readonly target: NonNullable<ReturnType<typeof useNukoAnswerTarget>>;
}) {
  const gt = useGT();
  return (
    <View className="flex-row items-center gap-2 bg-screen px-4 py-1.5">
      <Text className="min-w-0 flex-1 font-sans text-xs text-foreground-muted" numberOfLines={1}>
        {gt({
          context: "above the message box: typed words answer this question card",
        })`Answering: ${{ question: props.target.question }}`}
      </Text>
      <Pressable accessibilityRole="button" onPress={props.target.detach} className="py-1">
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
 * Sends the message box's words as the answer to a card, as in Grok Bot's chat; true when they
 * went as the answer. A draft with attachments or context, a slash command or a fresh-session
 * draft goes out as an ordinary message. Another device's answer, or a failure, keeps the words.
 */
export function useNukoAnswerFromComposer(environmentId: EnvironmentId, threadId: ThreadId) {
  const answer = useAtomCommand(botChatEnvironment.answerQuestion, { label: "question answer" });
  return async (questionId: string, draftKey: string) => {
    const draft = getComposerDraftSnapshot(draftKey);
    const text = draft.text.trim();
    if (
      text === "" ||
      text.startsWith("/") ||
      text.length > NUKO_BOT_QUESTION_ANSWER_MAX_CHARS ||
      draft.attachments.length > 0 ||
      draft.context !== undefined ||
      draft.freshContext === true
    )
      return false;
    const result = await answer({
      environmentId,
      input: { threadId, questionId, answer: { text }, client: CLIENT },
    });
    if (result._tag !== "Success" || !result.value.accepted) return true;
    const now = getComposerDraftSnapshot(draftKey);
    if (now.text === draft.text && now.attachments.length === 0 && now.context === undefined)
      clearComposerDraftContent(draftKey);
    return true;
  };
}
