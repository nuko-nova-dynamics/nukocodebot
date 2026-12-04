import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
  type NukoBotChatEvent,
  type NukoBotQuestionOption,
  type ThreadId,
} from "@t3tools/contracts";
import {
  type NukoAnswerChoice,
  nukoAnswerTarget,
  nukoComposerQuestions,
  nukoOpenQuestionIds,
  nukoOptionLetter,
  nukoQuestionCardView,
} from "@t3tools/shared/nuko/chatCards";
import { nukoIsBot } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { MessageCircleQuestionIcon } from "lucide-react";
import { useState, useSyncExternalStore, type ReactNode } from "react";

import { Button } from "~/components/ui/button";

import type { ComposerHandleRef } from "~/composerHandleContext";
import {
  type ComposerThreadTarget,
  composerDraftHasUserContent,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { botChatEnvironment } from "./state";

const CLIENT = isElectron ? "desktop" : "web";

// Per Bot chat: the card Julio picked Something else on, or that he chose to send a message.
const choices = new Map<string, NukoAnswerChoice>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const choiceKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}:${threadId}`;
function setChoice(key: string, choice: NukoAnswerChoice) {
  choices.set(key, choice);
  for (const listener of listeners) listener();
}
// Per Bot chat: the card the Answering bar named when Julio began the draft, or the card whose
// Something else he picked since. Send answers a card only if it is that one, so words typed for
// a card answered elsewhere never answer the next.
const typedFor = new Map<string, string | null>();

/** Whether the words in this Bot's composer were typed for this card. */
export const nukoAnswerTypedFor = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  questionId: string,
) => typedFor.get(choiceKey(environmentId, threadId)) === questionId;

/**
 * After a send: an emptied composer's next draft belongs to the card named when it begins. Words a
 * failed send left in it stay with their card.
 */
export function nukoForgetAnswerDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  draftLeft: string,
) {
  if (draftLeft.trim() === "") typedFor.delete(choiceKey(environmentId, threadId));
}

/** As the draft changes: a new draft belongs to the card the bar names; an empty one to none. */
export function nukoNoteAnswerTyping(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  draftEmpty: boolean,
  questionId: string | null,
) {
  const key = choiceKey(environmentId, threadId);
  if (draftEmpty) typedFor.delete(key);
  else if (!typedFor.has(key)) typedFor.set(key, questionId);
}

/** A lettered row: one of the Bot's options, or "Something else". */
function OptionRow(props: {
  letter: string;
  chosen?: boolean;
  muted?: boolean;
  disabled?: boolean;
  onPick?: () => void;
  children: ReactNode;
}) {
  const body = (
    <>
      <span
        aria-hidden
        className={cn(
          "mt-px grid size-5 shrink-0 place-items-center rounded-md border text-2xs font-medium",
          props.chosen
            ? "border-primary bg-primary text-primary-foreground"
            : "border-border text-muted-foreground",
        )}
      >
        {props.letter}
      </span>
      <span className="min-w-0 flex-1">{props.children}</span>
    </>
  );
  const className = cn(
    "flex w-full min-w-0 items-start gap-3 rounded-lg px-2 py-1.5 text-left text-sm",
    props.muted ? "text-muted-foreground" : "text-foreground",
  );
  if (props.onPick === undefined) {
    return <div className={cn(className, props.chosen ? "" : "opacity-60")}>{body}</div>;
  }
  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onPick}
      className={cn(
        className,
        "outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60",
      )}
    >
      {body}
    </button>
  );
}

/** Puts the caret in this chat's composer, where typed words answer the card Julio picked. */
function focusComposer(from: Element | null) {
  const column = from?.closest("[data-chat-column]");
  const editor = column?.querySelector<HTMLElement>(
    "[data-chat-composer-stack] [contenteditable=true]",
  );
  editor?.focus();
}

/**
 * A Bot's question in its chat: the question, its lettered options, and "Something else", which
 * moves to the composer. Every card stays answerable until Julio answers it; then it shows his
 * choice or his words, and whether the Bot has them yet.
 */
export function NukoQuestionCard(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  event: Extract<NukoBotChatEvent, { kind: "question" }>;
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
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  questionId: string;
  question: string;
  options: ReadonlyArray<NukoBotQuestionOption>;
}) {
  const gt = useGT();
  const m = useMessages();
  const state = useEnvironmentQuery(
    botChatEnvironment.live({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId },
    }),
    m,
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
    m,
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
  return (
    <div
      role="group"
      aria-label={gt`Question: ${{ question: props.question }}`}
      data-nuko-question-card={props.questionId}
      className="flex w-full max-w-xl min-w-0 flex-col gap-1 rounded-2xl border border-border/70 bg-card px-2 pt-3 pb-2 shadow-xs/5"
    >
      <p className="px-2 pb-1 text-sm font-semibold whitespace-pre-line text-foreground">
        {props.question}
      </p>
      {props.options.map((option, index) => (
        <OptionRow
          key={option.label}
          letter={nukoOptionLetter(index)}
          chosen={view.status === "answered" && view.option === index}
          disabled={!canOperate || busy}
          {...(open ? { onPick: () => pick(index) } : {})}
        >
          <span className="block">{option.label}</span>
          {option.detail === undefined ? null : (
            <span className="block text-xs text-muted-foreground">{option.detail}</span>
          )}
        </OptionRow>
      ))}
      {view.status === "answered" && view.text !== null ? (
        <OptionRow letter={otherLetter} chosen>
          <span className="block whitespace-pre-line">{view.text}</span>
        </OptionRow>
      ) : (
        <OptionRow
          letter={otherLetter}
          muted
          disabled={!canOperate}
          {...(open
            ? {
                onPick: () => {
                  const key = choiceKey(props.environmentId, props.botThreadId);
                  setChoice(key, { kind: "card", questionId: props.questionId });
                  // Words already in the composer now answer this card.
                  typedFor.set(key, props.questionId);
                  focusComposer(
                    document.querySelector(
                      `[data-nuko-question-card="${CSS.escape(props.questionId)}"]`,
                    ),
                  );
                },
              }
            : {})}
        >
          <T context="the last choice on a Bot's question card; it moves to the message box">
            Something else
          </T>
        </OptionRow>
      )}
      {view.status === "answered" ? (
        <div className="flex min-h-6 items-center gap-2 px-2 pt-0.5 text-2xs text-muted-foreground">
          {view.delivery === "delivered" ? (
            <T context="a Bot's question card that Julio answered">Answered</T>
          ) : view.delivery === "waiting" ? (
            <T context="a Bot's question card: Julio answered, and his answer waits for the Bot or the Bot is reading it">
              Answered. Waiting for the Bot.
            </T>
          ) : (
            <>
              <span className="text-warning-foreground">
                <T context="a Bot's question card: Julio's answer did not reach the Bot">
                  Your answer did not reach the Bot.
                </T>
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={!canOperate || busy}
                onClick={sendAgain}
              >
                <T context="button on a Bot's question card: send Julio's same answer to the Bot again">
                  Send again
                </T>
              </Button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Cards the chat cannot draw at the Bot's tool result, because the server stopped before saving
 * it: shown above the composer while they wait on Julio or on the Bot.
 */
export function NukoComposerQuestionCards(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
}) {
  const m = useMessages();
  const state = useEnvironmentQuery(
    botChatEnvironment.live({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId },
    }),
    m,
  ).data;
  const cards = nukoComposerQuestions(state?.questions);
  if (cards.length === 0) return null;
  return (
    <div className="flex max-h-[40vh] flex-col gap-2 overflow-y-auto border-t border-border bg-background p-4">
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
    </div>
  );
}

/** The card words typed in this Bot's composer answer, with its question; null for none. */
export function useNukoAnswerTarget(
  environmentId: EnvironmentId | null,
  thread: (Parameters<typeof nukoIsBot>[0] & { readonly id: ThreadId }) | null | undefined,
) {
  const m = useMessages();
  const botId = environmentId !== null && nukoIsBot(thread, true) ? thread.id : null;
  const state = useEnvironmentQuery(
    environmentId !== null && botId !== null
      ? botChatEnvironment.live({ environmentId, input: { threadId: botId } })
      : null,
    m,
  ).data;
  const key = environmentId === null || botId === null ? null : choiceKey(environmentId, botId);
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
          setChoice(key, { kind: "detached", openIds: nukoOpenQuestionIds(state?.questions) }),
      };
}

const NUKO_ANSWER_BANNER_ID = "nuko-question-answer";

/** Above the composer while typed words answer a card: which one, and a way to send a message. */
export function useNukoAnswerBanner(target: ReturnType<typeof useNukoAnswerTarget>) {
  const gt = useGT();
  if (target === null) return [];
  return [
    {
      id: NUKO_ANSWER_BANNER_ID,
      variant: "info" as const,
      icon: <MessageCircleQuestionIcon />,
      title: gt({
        context: "above the message box: typed words answer this question card",
      })`Answering: ${{ question: target.question }}`,
      actions: (
        <Button size="xs" variant="ghost" onClick={target.detach}>
          {gt({
            context: "type an ordinary message instead of answering a question card",
          })`Send a message instead`}
        </Button>
      ),
    },
  ];
}

/** The composer's line while a question card waits, as in Grok Bot's chat. */
export function nukoQuestionPlaceholder(gt: ReturnType<typeof useGT>) {
  return gt({
    context: "composer placeholder while a Bot's question card waits for an answer",
  })`Type your answer, or talk about something else`;
}

/** Sends typed words as the answer to a question card; true once the card holds them. */
export function useNukoAnswerByText(environmentId: EnvironmentId | null, threadId: ThreadId) {
  const answer = useAtomCommand(botChatEnvironment.answerQuestion, { label: "question answer" });
  return async (questionId: string, text: string) => {
    if (environmentId === null) return false;
    const result = await answer({
      environmentId,
      input: { threadId, questionId, answer: { text }, client: CLIENT },
    });
    // Another device's answer won: the words stay in the composer.
    return result._tag === "Success" && result.value.accepted;
  };
}

/**
 * Sends the composer's words as the answer to an open question card instead of a message, the
 * way Grok Bot's composer does ("Type your answer, or talk about something else"): the Bot gets
 * them quoted under the question and tells an answer from a new topic. A draft with attachments,
 * a reply or a slash command goes out as an ordinary message.
 */
export async function nukoSendAsAnswer(input: {
  readonly questionId: string;
  readonly draftTarget: ComposerThreadTarget;
  readonly promptRef: { current: string };
  readonly composerRef: ComposerHandleRef;
  readonly answer: (questionId: string, text: string) => Promise<boolean>;
  /** Whether Julio typed these words while the bar named this card. */
  readonly typedFor: (questionId: string) => boolean;
  readonly send: () => Promise<void> | void;
  readonly event: { preventDefault: () => void } | undefined;
}) {
  const store = useComposerDraftStore.getState();
  const hasContext = () => {
    const draft = store.getComposerDraft(input.draftTarget);
    return composerDraftHasUserContent(draft === null ? null : { ...draft, prompt: "" });
  };
  const prompt = input.promptRef.current;
  const text = prompt.trim();
  if (
    text === "" ||
    text.startsWith("/") ||
    text.length > NUKO_BOT_QUESTION_ANSWER_MAX_CHARS ||
    hasContext()
  ) {
    return input.send();
  }
  // Typed while the bar named another card: the words go out as an ordinary message.
  if (!input.typedFor(input.questionId)) return input.send();
  input.event?.preventDefault();
  if (!(await input.answer(input.questionId, text))) return;
  // Words typed or context added while the answer was on its way stay for the next message.
  if (input.promptRef.current !== prompt || hasContext()) return;
  store.clearComposerContent(input.draftTarget);
  input.promptRef.current = "";
  input.composerRef.current?.resetCursorState();
}
