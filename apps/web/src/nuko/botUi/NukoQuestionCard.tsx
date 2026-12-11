import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AsyncResult } from "effect/reactivity";
import {
  type EnvironmentId,
  NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
  type NukoBotChatEvent,
  type NukoBotQuestionAnswer,
  type NukoBotQuestionOption,
  type ThreadId,
  nukoQuestionOptions,
} from "@t3tools/contracts";
import {
  nukoComposerAnswerState,
  nukoComposerQuestions,
  nukoDraftAnswerMeta,
  nukoDraftCanAnswerByText,
  nukoQuestionCardView,
  nukoQuestionTicks,
  nukoTypedAnswer,
} from "@t3tools/shared/nuko/chatCards";
import { nukoIsBot } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, MessageCircleQuestionIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";

import { Button } from "~/components/ui/button";

import type { ComposerHandleRef } from "~/composerHandleContext";
import {
  type ComposerThreadTarget,
  composerDraftHasUserContent,
  composerTargetKey,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  clearNukoAnswerChoice,
  getNukoAnswerChoice,
  setNukoAnswerChoice,
  subscribeNukoAnswerChoice,
} from "@t3tools/client-runtime/nuko/composer-typing";
import { NukoDecisionCard, NukoDecisionResolved } from "./NukoDecisionCard";
import { NukoDraftCard } from "./NukoDraftCard";
import { botChatEnvironment } from "./state";

const CLIENT = isElectron ? "desktop" : "web";
const setChoice = setNukoAnswerChoice;

// One key per card, and each tab writes only the cards it changed, so two tabs never overwrite
// each other's ticks.
const TICKS_KEY_PREFIX = "nuko:question-ticks:";
try {
  const saved: Record<string, unknown> = {};
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key?.startsWith(TICKS_KEY_PREFIX)) {
      saved[key.slice(TICKS_KEY_PREFIX.length)] = JSON.parse(localStorage.getItem(key) ?? "null");
    }
  }
  nukoQuestionTicks.hydrate(saved);
} catch {}
let savedTicks = nukoQuestionTicks.snapshot();
nukoQuestionTicks.subscribe(() => {
  const now = nukoQuestionTicks.snapshot();
  try {
    for (const questionId of Object.keys(savedTicks)) {
      if (!(questionId in now)) localStorage.removeItem(TICKS_KEY_PREFIX + questionId);
    }
    for (const [questionId, ticks] of Object.entries(now)) {
      if (savedTicks[questionId] !== ticks) {
        localStorage.setItem(TICKS_KEY_PREFIX + questionId, JSON.stringify(ticks));
      }
    }
  } catch {}
  savedTicks = now;
});

/**
 * One option of an open multiple-choice card: a checkbox row, with a check and a tint once ticked.
 */
function TickRow(props: {
  ticked: boolean;
  disabled: boolean;
  onPick: () => void;
  label: string;
  detail?: string | undefined;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={props.ticked}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={props.onPick}
      className={cn(
        "flex w-full min-w-0 items-start gap-3 rounded-xs px-2.5 py-2 text-left text-sm text-(--nk-ink) outline-none hover:bg-(--nk-hover) focus-visible:ring-2 focus-visible:ring-(--nk-accent) focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-60",
        props.ticked && "bg-(--nk-accent-soft)",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "mt-px grid size-4.5 shrink-0 place-items-center rounded-xs border",
          props.ticked
            ? "border-(--nk-accent) bg-(--nk-accent) text-(--nk-accent-ink)"
            : "border-(--nk-ink-3)",
        )}
      >
        {props.ticked ? <CheckIcon className="size-3.5" strokeWidth={3} /> : null}
      </span>
      <OptionText label={props.label} detail={props.detail} />
    </button>
  );
}

function OptionText(props: { label: string; detail?: string | undefined }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col items-start text-left">
      <span>{props.label}</span>
      {props.detail === undefined ? null : (
        <span className="text-xs font-normal opacity-80">{props.detail}</span>
      )}
    </span>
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
  if (props.event.draft !== undefined) {
    return (
      <NukoDraftCard
        environmentId={props.environmentId}
        botThreadId={props.botThreadId}
        questionId={props.event.questionId}
        question={props.event.question}
        draft={props.event.draft}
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
    />
  );
}

function QuestionCard(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  questionId: string;
  question: string;
  options: ReadonlyArray<NukoBotQuestionOption>;
  multiSelect: boolean;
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
  const canDismiss = open || (view.status === "answered" && view.delivery === "failed");
  const ticks = useSyncExternalStore(nukoQuestionTicks.subscribe, () =>
    nukoQuestionTicks.get(props.questionId),
  );
  const send = (picked: NukoBotQuestionAnswer) => {
    setBusy(true);
    void answer({
      environmentId: props.environmentId,
      input: {
        threadId: props.botThreadId,
        questionId: props.questionId,
        answer: picked,
        client: CLIENT,
      },
    })
      .then((result) => {
        if (result._tag === "Success" && result.value.accepted) {
          nukoQuestionTicks.clear(props.questionId);
          clearNukoAnswerChoice(
            scopedThreadKey(scopeThreadRef(props.environmentId, props.botThreadId)),
            props.questionId,
          );
        }
      })
      .finally(() => setBusy(false));
  };
  const pick = (option: number) =>
    props.multiSelect ? nukoQuestionTicks.toggle(props.questionId, option) : send({ option });
  const sendAgain = () => {
    setBusy(true);
    void retry({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId, questionId: props.questionId },
    }).finally(() => setBusy(false));
  };
  const dismissCard = () => {
    setBusy(true);
    void dismiss({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId, questionId: props.questionId },
    })
      .then((result) => {
        if (result._tag === "Success") {
          nukoQuestionTicks.clear(props.questionId);
        }
      })
      .finally(() => setBusy(false));
  };
  const label = gt`Question: ${{ question: props.question }}`;
  const answerInComposer = () => {
    const threadRef = scopeThreadRef(props.environmentId, props.botThreadId);
    setChoice(scopedThreadKey(threadRef), { kind: "card", questionId: props.questionId });
    // Words already in the composer now answer this card.
    useComposerDraftStore.getState().setNukoAnswer(threadRef, {
      kind: "question",
      questionId: props.questionId,
      question: props.question,
      explicit: true,
    });
    focusComposer(
      document.querySelector(`[data-nuko-question-card="${CSS.escape(props.questionId)}"]`),
    );
  };

  if (view.status === "answered") {
    const answer = [
      ...view.picked.flatMap((index) => {
        const option = props.options[index];
        return option === undefined ? [] : [option.label];
      }),
      ...(view.text === null ? [] : [view.text]),
    ].join(", ");
    return (
      <NukoDecisionResolved
        aria-label={label}
        data-nuko-question-card={props.questionId}
        text={
          view.delivery === "waiting"
            ? gt({
                context:
                  "a Bot's answered question card: what Julio answered; the Bot has not read it yet",
              })`You answered: ${{ answer }}. Waiting for the Bot.`
            : gt({
                context: "a Bot's answered question card: what Julio answered",
              })`You answered: ${{ answer }}`
        }
      >
        {view.delivery === "failed" ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-warning-foreground">
              <T context="a Bot's question card: Julio's answer did not reach the Bot">
                Your answer did not reach the Bot.
              </T>
            </span>
            <Button size="xs" variant="outline" disabled={!canOperate || busy} onClick={sendAgain}>
              <T context="button on a Bot's question card: send Julio's same answer to the Bot again">
                Send again
              </T>
            </Button>
            {canDismiss ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt({
                  context: "button: dismiss an open question card",
                })`Dismiss question`}
                disabled={!canDismissOperate || busy}
                onClick={dismissCard}
              >
                <T context="button: dismiss an open question card">Dismiss</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </NukoDecisionResolved>
    );
  }

  if (view.status === "closed") {
    return (
      <NukoDecisionResolved
        closed
        aria-label={label}
        data-nuko-question-card={props.questionId}
        text={
          view.by === "bot" ? (
            view.reason !== null ? (
              gt({
                context: "a Bot's question card that the Bot closed with a reason",
              })`Resolved: ${{ reason: view.reason }}`
            ) : (
              <T context="a Bot's question card that the Bot closed">Resolved</T>
            )
          ) : (
            <T context="a Bot's question card that Julio dismissed">Dismissed</T>
          )
        }
      />
    );
  }

  const disabled = !canOperate || busy;
  const dismissButton = canDismiss ? (
    <Button
      size="sm"
      variant="ghost"
      aria-label={gt({ context: "button: dismiss an open question card" })`Dismiss question`}
      disabled={!canDismissOperate || busy}
      onClick={dismissCard}
    >
      <T context="button: dismiss an open question card">Dismiss</T>
    </Button>
  ) : null;
  return (
    <NukoDecisionCard
      aria-label={label}
      data-nuko-question-card={props.questionId}
      icon={MessageCircleQuestionIcon}
      kind={<T context="label on a Bot's card that asks the user a question">Question</T>}
      ask={props.question}
      context={
        props.multiSelect ? (
          <T context="a Bot's multiple-choice question card: Julio may tick several options">
            Pick any that apply
          </T>
        ) : undefined
      }
      actions={
        props.multiSelect ? (
          <>
            <Button
              size="sm"
              disabled={disabled || !open || ticks.length === 0}
              onClick={() => send({ options: [...ticks] })}
            >
              <T context="button on a Bot's multiple-choice question card: send the ticked options">
                Send
              </T>
            </Button>
            {dismissButton}
          </>
        ) : (
          dismissButton
        )
      }
    >
      <div className="flex flex-col gap-1.5">
        {props.options.map((option, index) =>
          props.multiSelect ? (
            <TickRow
              key={option.label}
              ticked={ticks.includes(index)}
              disabled={disabled || !open}
              onPick={() => pick(index)}
              label={option.label}
              detail={option.detail}
            />
          ) : (
            <Button
              key={option.label}
              size="sm-multiline"
              // The Bot lists the option it recommends first, so that one is the primary action.
              variant={index === 0 ? "default" : "outline"}
              disabled={disabled || !open}
              onClick={() => pick(index)}
              className="w-full justify-start"
            >
              <OptionText label={option.label} detail={option.detail} />
            </Button>
          ),
        )}
        <Button
          size="sm-multiline"
          variant="ghost"
          disabled={!canOperate || !open}
          onClick={answerInComposer}
          className="w-full justify-start"
        >
          <span className="flex-1 text-left">
            <T context="the last choice on a Bot's question card; it moves to the message box">
              Something else
            </T>
          </span>
        </Button>
      </div>
    </NukoDecisionCard>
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
    // No surface of its own: each card is the only surface, as wide as the composer below it.
    <div className="flex max-h-[40vh] flex-col gap-2 overflow-y-auto pb-2 *:max-w-none">
      {cards.map((card) =>
        card.draft !== undefined ? (
          <NukoDraftCard
            key={card.questionId}
            environmentId={props.environmentId}
            botThreadId={props.botThreadId}
            questionId={card.questionId}
            question={card.question}
            draft={card.draft}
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
    </div>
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
 * Single source of truth for both the composer's answer bar and Send: answering an open card,
 * holding a draft whose card was answered elsewhere, or null for an ordinary message.
 */
export function useNukoAnswerTarget(
  environmentId: EnvironmentId | null,
  thread: (Parameters<typeof nukoIsBot>[0] & { readonly id: ThreadId }) | null | undefined,
  freshSessionPending = false,
): NukoAnswerTarget | null {
  const m = useMessages();
  const threadRef =
    environmentId !== null && nukoIsBot(thread, true)
      ? scopeThreadRef(environmentId, thread.id)
      : null;
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  const query = useEnvironmentQuery(
    threadRef === null
      ? null
      : botChatEnvironment.live({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        }),
    m,
  );
  const state = query.data;
  const choice = useSyncExternalStore(subscribeNukoAnswerChoice, () => getNukoAnswerChoice(key));
  const draftSummary = useComposerDraftStore(
    useShallow((store) => {
      const draft = key === null ? undefined : store.draftsByThreadKey[key];
      const meta = nukoDraftAnswerMeta({
        text: draft?.prompt ?? "",
        hasAttachmentsOrContext: composerDraftHasUserContent(
          draft === undefined ? null : { ...draft, prompt: "" },
        ),
        freshContext: freshSessionPending,
        maxChars: NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
      });
      return {
        ...meta,
        binding: draft?.nukoAnswer ?? null,
      };
    }),
  );
  if (threadRef === null || key === null) return null;
  const resolved = nukoComposerAnswerState({
    questions: state == null ? undefined : (state.questions ?? null),
    choice,
    meta: draftSummary,
    binding: draftSummary.binding,
  });
  if (resolved.kind === "none") return null;
  const sendAsMessage = () => {
    clearNukoAnswerChoice(key);
    useComposerDraftStore.getState().setNukoAnswer(threadRef, { kind: "message" });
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
            useComposerDraftStore.getState().setNukoAnswer(threadRef, {
              kind: "question",
              questionId: next.questionId,
              question: next.question,
              explicit: true,
            });
          },
  };
}

const NUKO_ANSWER_BANNER_ID = "nuko-question-answer";

/** Above the composer while typed words target a card or wait for a choice after it closed. */
export function useNukoAnswerBanner(target: NukoAnswerTarget | null) {
  const gt = useGT();
  if (target === null) return [];
  if (target.kind === "loading") {
    if (target.error === null) return [];
    return [
      {
        id: NUKO_ANSWER_BANNER_ID,
        variant: "warning" as const,
        icon: <MessageCircleQuestionIcon />,
        title: target.error,
        actions: (
          <>
            <Button size="xs" variant="ghost" onClick={target.retry}>
              {gt`Try again`}
            </Button>
            <Button size="xs" variant="ghost" onClick={target.sendAsMessage}>
              {gt({
                context: "type an ordinary message instead of answering a question card",
              })`Send a message instead`}
            </Button>
          </>
        ),
      },
    ];
  }
  if (target.kind === "answered") {
    return [
      {
        id: NUKO_ANSWER_BANNER_ID,
        variant: "warning" as const,
        icon: <MessageCircleQuestionIcon />,
        title: target.closed
          ? gt({
              context:
                "above the message box: the question card this draft was typed for was dismissed or closed",
            })`No longer open: ${{ question: target.question }}`
          : gt({
              context:
                "above the message box: the question card this draft was typed for is no longer open",
            })`Already answered: ${{ question: target.question }}`,
        actions: (
          <>
            {target.answerNext === null ? null : (
              <Button size="xs" variant="ghost" onClick={target.answerNext}>
                {gt({
                  context: "switch the message box's draft to answer the next open question card",
                })`Answer next`}
              </Button>
            )}
            <Button size="xs" variant="ghost" onClick={target.sendAsMessage}>
              {gt({
                context: "type an ordinary message instead of answering a question card",
              })`Send a message instead`}
            </Button>
          </>
        ),
      },
    ];
  }
  return [
    {
      id: NUKO_ANSWER_BANNER_ID,
      variant: "info" as const,
      icon: <MessageCircleQuestionIcon />,
      title: gt({
        context: "above the message box: typed words answer this question card",
      })`Answering: ${{ question: target.question }}`,
      actions: (
        <Button size="xs" variant="ghost" onClick={target.sendAsMessage}>
          {gt({
            context: "type an ordinary message instead of answering a question card",
          })`Send a message instead`}
        </Button>
      ),
    },
  ];
}

/** The composer's placeholder while answering a question card chosen via Something else. */
export function nukoQuestionPlaceholder(gt: ReturnType<typeof useGT>) {
  return gt`Type your answer`;
}

/** Sends typed words as the answer to a question card; true once the card holds them. */
export function useNukoAnswerByText(environmentId: EnvironmentId | null, threadId: ThreadId) {
  const answer = useAtomCommand(botChatEnvironment.answerQuestion, { label: "question answer" });
  return async (questionId: string, text: string) => {
    if (environmentId === null) return false;
    const result = await answer({
      environmentId,
      input: {
        threadId,
        questionId,
        answer: nukoTypedAnswer(nukoQuestionTicks.get(questionId), text),
        client: CLIENT,
      },
    });
    // Another device's answer won: the words stay in the composer.
    const accepted = result._tag === "Success" && result.value.accepted;
    if (accepted) nukoQuestionTicks.clear(questionId);
    return accepted;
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
  readonly freshContext?: boolean;
  readonly answer: (questionId: string, text: string) => Promise<boolean>;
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
    !nukoDraftCanAnswerByText({
      text: prompt,
      hasAttachmentsOrContext: hasContext(),
      freshContext: input.freshContext === true,
      maxChars: NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
    })
  ) {
    return input.send();
  }
  const binding = store.getComposerDraft(input.draftTarget)?.nukoAnswer ?? null;
  if (binding?.kind !== "question" || binding.explicit !== true) return input.send();
  // Stale closure guard: never answer a different card or silently send an ordinary message.
  if (binding.questionId !== input.questionId) {
    input.event?.preventDefault();
    return;
  }
  input.event?.preventDefault();
  if (!(await input.answer(input.questionId, text))) return;
  clearNukoAnswerChoice(composerTargetKey(input.draftTarget), input.questionId);
  // Keep the composer intact if the user edited, added context, or reassigned the draft while in flight.
  const now = store.getComposerDraft(input.draftTarget);
  if (
    input.promptRef.current !== prompt ||
    now?.prompt !== prompt ||
    hasContext() ||
    now.nukoAnswer?.kind !== "question" ||
    now.nukoAnswer.questionId !== input.questionId
  ) {
    return;
  }
  store.clearComposerContent(input.draftTarget);
  input.promptRef.current = "";
  input.composerRef.current?.resetCursorState();
}

/**
 * Handles a detached dictation-completed send for a Bot thread after navigation: answers the bound
 * card if open, holds the draft if that card already closed, and sends a message only when unbound.
 */
export async function nukoDetachedSendAsAnswer(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftTarget: ComposerThreadTarget;
  readonly prompt: string;
  readonly promptRef?: { current: string };
  readonly composerRef?: ComposerHandleRef;
  readonly freshContext: boolean;
  readonly explicitDispatch?: boolean;
  readonly answer: (questionId: string, text: string) => Promise<boolean>;
  readonly send: () => Promise<void> | void;
  readonly event: { preventDefault: () => void } | undefined;
}) {
  if (input.prompt.trim() === "") return input.send();
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(input.draftTarget);
  const liveResult = appAtomRegistry.get(
    botChatEnvironment.live({
      environmentId: input.environmentId,
      input: { threadId: input.threadId },
    }),
  );
  const liveState = AsyncResult.getOrElse(liveResult, () => null);
  const resolved = nukoComposerAnswerState({
    questions: liveState === null ? undefined : (liveState.questions ?? null),
    choice: undefined,
    meta: nukoDraftAnswerMeta({
      text: input.prompt,
      hasAttachmentsOrContext: composerDraftHasUserContent(
        draft === null ? null : { ...draft, prompt: "" },
      ),
      freshContext: input.freshContext,
      maxChars: NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
    }),
    binding: draft?.nukoAnswer ?? null,
  });
  if (resolved.kind === "answered" || resolved.kind === "loading") {
    input.event?.preventDefault();
    return;
  }
  if (input.explicitDispatch || resolved.kind !== "answering") return input.send();
  return nukoSendAsAnswer({
    questionId: resolved.questionId,
    draftTarget: input.draftTarget,
    promptRef: input.promptRef ?? { current: input.prompt },
    composerRef: input.composerRef ?? { current: null },
    freshContext: input.freshContext,
    answer: input.answer,
    send: input.send,
    event: input.event,
  });
}
