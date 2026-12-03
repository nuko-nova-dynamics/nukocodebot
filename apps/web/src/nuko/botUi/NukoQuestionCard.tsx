import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
  type NukoBotChatEvent,
  type ThreadId,
} from "@t3tools/contracts";
import {
  nukoOpenQuestionId,
  nukoOptionLetter,
  nukoQuestionCardView,
} from "@t3tools/shared/nuko/chatCards";
import { nukoIsBot } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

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

/** Puts the caret in this chat's composer, where typed words answer the newest open card. */
function focusComposer(from: HTMLElement) {
  const column = from.closest("[data-chat-column]");
  const editor = column?.querySelector<HTMLElement>(
    "[data-chat-composer-stack] [contenteditable=true]",
  );
  editor?.focus();
}

/**
 * A Bot's question in its chat: the question, its lettered options, and "Something else", which
 * moves to the composer. Every card stays answerable until Julio answers it; then it shows his
 * choice or his words.
 */
export function NukoQuestionCard(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  event: Extract<NukoBotChatEvent, { kind: "question" }>;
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
  return (
    <div
      role="group"
      aria-label={gt`Question: ${{ question: props.event.question }}`}
      data-nuko-question-card={props.event.questionId}
      className="flex w-full max-w-xl min-w-0 flex-col gap-1 rounded-2xl border border-border/70 bg-card px-2 pt-3 pb-2 shadow-xs/5"
    >
      <p className="px-2 pb-1 text-sm font-semibold whitespace-pre-line text-foreground">
        {props.event.question}
      </p>
      {props.event.options.map((option, index) => (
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
          {...(open ? { onPick: () => focusComposer(document.activeElement as HTMLElement) } : {})}
        >
          <T context="the last choice on a Bot's question card; it moves to the message box">
            Something else
          </T>
        </OptionRow>
      )}
      {view.status === "answered" ? (
        <p className="px-2 pt-0.5 text-2xs text-muted-foreground">
          <T context="a Bot's question card that Julio answered">Answered</T>
        </p>
      ) : null}
    </div>
  );
}

/** The newest open question card of the Bot in this chat, which typed words answer; or null. */
export function useNukoOpenQuestion(
  environmentId: EnvironmentId | null,
  thread: (Parameters<typeof nukoIsBot>[0] & { readonly id: ThreadId }) | null | undefined,
): string | null {
  const m = useMessages();
  const botId = environmentId !== null && nukoIsBot(thread, true) ? thread.id : null;
  const state = useEnvironmentQuery(
    environmentId !== null && botId !== null
      ? botChatEnvironment.live({ environmentId, input: { threadId: botId } })
      : null,
    m,
  ).data;
  return botId === null ? null : nukoOpenQuestionId(state?.questions);
}

/** The composer's line while a question card waits, as in Grok Bot's chat. */
export function nukoQuestionPlaceholder(gt: ReturnType<typeof useGT>) {
  return gt({
    context: "composer placeholder while a Bot's question card waits for an answer",
  })`Type your answer, or talk about something else`;
}

/** Sends typed words as the answer to a question card; true once the Bot has them. */
export function useNukoAnswerByText(environmentId: EnvironmentId | null, threadId: ThreadId) {
  const answer = useAtomCommand(botChatEnvironment.answerQuestion, { label: "question answer" });
  return async (questionId: string, text: string) => {
    if (environmentId === null) return false;
    const result = await answer({
      environmentId,
      input: { threadId, questionId, answer: { text }, client: CLIENT },
    });
    return result._tag === "Success";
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
  readonly send: () => Promise<void> | void;
  readonly event: { preventDefault: () => void } | undefined;
}) {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(input.draftTarget);
  const prompt = input.promptRef.current;
  const text = prompt.trim();
  if (
    text === "" ||
    text.startsWith("/") ||
    text.length > NUKO_BOT_QUESTION_ANSWER_MAX_CHARS ||
    composerDraftHasUserContent(draft === null ? null : { ...draft, prompt: "" })
  ) {
    return input.send();
  }
  input.event?.preventDefault();
  if (!(await input.answer(input.questionId, text))) return;
  // Words typed while the answer was on its way stay for the next message.
  if (input.promptRef.current !== prompt) return;
  store.clearComposerContent(input.draftTarget);
  input.promptRef.current = "";
  input.composerRef.current?.resetCursorState();
}
