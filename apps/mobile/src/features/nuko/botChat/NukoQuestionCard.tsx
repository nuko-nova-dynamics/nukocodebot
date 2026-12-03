import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
  nukoIsBot,
  type NukoBotChatEvent,
  type ThreadId,
} from "@t3tools/contracts";
import {
  nukoOpenQuestionId,
  nukoOptionLetter,
  nukoQuestionCardView,
} from "@t3tools/shared/nuko/chatCards";
import { T, useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useNukoComposerQuoteTarget } from "../chat/nukoComposerQuote";
import { botChatEnvironment } from "./botChatState";

const CLIENT = Platform.OS === "android" ? "android" : "ios";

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
            ? { onPick: () => composer.editorRef.current?.focus() }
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

/** The newest open question card of the Bot in this chat, which typed words answer; or null. */
export function useNukoOpenQuestion(
  environmentId: EnvironmentId,
  thread: (Parameters<typeof nukoIsBot>[0] & { readonly id: ThreadId }) | null | undefined,
): string | null {
  const botId = nukoIsBot(thread, true) ? thread.id : null;
  const state = useEnvironmentQuery(
    botId === null ? null : botChatEnvironment.live({ environmentId, input: { threadId: botId } }),
  ).data;
  return botId === null ? null : nukoOpenQuestionId(state?.questions);
}

/**
 * Words typed while a question card waits answer it, as in Grok Bot's chat: "responded" once the
 * Bot has them. A draft with attachments or context, or a slash command, goes out as a message.
 */
export function useNukoAnswerBeforeSend(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  questionId: string | null,
) {
  const answer = useAtomCommand(botChatEnvironment.answerQuestion, { label: "question answer" });
  if (questionId === null) return undefined;
  return async (text: string, hasAttachmentsOrContext: boolean) => {
    const trimmed = text.trim();
    if (
      hasAttachmentsOrContext ||
      trimmed === "" ||
      trimmed.startsWith("/") ||
      trimmed.length > NUKO_BOT_QUESTION_ANSWER_MAX_CHARS
    )
      return true;
    const result = await answer({
      environmentId,
      input: { threadId, questionId, answer: { text: trimmed }, client: CLIENT },
    });
    return result._tag === "Success" ? ("responded" as const) : false;
  };
}
