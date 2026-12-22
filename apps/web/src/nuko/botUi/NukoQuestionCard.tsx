import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AsyncResult } from "effect/reactivity";
import {
  type EnvironmentId,
  NUKO_BOT_QUESTION_ANSWER_MAX_CHARS,
  type NukoBotChatEvent,
  type NukoBotDraft,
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
  nukoOptionLetter,
  nukoQuestionCardView,
  nukoQuestionTicks,
  nukoTypedAnswer,
} from "@t3tools/shared/nuko/chatCards";
import { nukoIsBot } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, MessageCircleQuestionIcon, XIcon } from "lucide-react";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";

import { Button } from "~/components/ui/button";

import type { ComposerHandleRef } from "~/composerHandleContext";
import {
  type ComposerThreadTarget,
  composerDraftHasUserContent,
  composerTargetKey,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { toastManager } from "~/components/ui/toast";
import { isElectron } from "~/env";
import { useOwnerWindow } from "~/lib/ownerWindow";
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
import { nukoChatTellsAnswer } from "@t3tools/client-runtime/nuko/answer-reading";
import { useNukoConversations } from "~/nuko/layout/nukoLayout";
import { DecisionOption } from "./DecisionOption";
import {
  nukoDraftEditOnScreen,
  nukoDraftSendBlock,
  type NukoDraftSendBlock,
  nukoDraftWithEdit,
} from "@t3tools/shared/nuko/draftCard";
import { answerInComposer } from "./answerInComposer";
import { type DraftWork, keptDraftWork } from "./draftWork";
import { NukoDraftCard } from "./NukoDraftCard";
import { botChatEnvironment } from "./state";
import { useAnswersInChat } from "./useAnswersInChat";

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
 * A lettered row: one of the Bot's options, or "Something else". On a multiple-choice card an
 * option is a checkbox, and a ticked one shows a check and a tinted row.
 */
function OptionRow(props: {
  letter: string;
  chosen?: boolean;
  /** A checkbox on an open multiple-choice card. */
  ticked?: boolean;
  muted?: boolean;
  disabled?: boolean;
  onPick?: () => void;
  children: ReactNode;
}) {
  const checkbox = props.ticked !== undefined;
  const filled = props.chosen === true || props.ticked === true;
  const body = (
    <>
      <span
        aria-hidden
        className={cn(
          "mt-px grid size-5 shrink-0 place-items-center rounded-md border text-2xs font-medium",
          filled
            ? "border-primary bg-primary text-primary-foreground"
            : "border-border text-muted-foreground",
        )}
      >
        {checkbox && filled ? <CheckIcon className="size-3.5" strokeWidth={3} /> : props.letter}
      </span>
      <span className="min-w-0 flex-1">{props.children}</span>
    </>
  );
  const className = cn(
    "flex w-full min-w-0 items-start gap-3 rounded-lg px-2 py-1.5 text-left text-sm",
    props.muted ? "text-muted-foreground" : "text-foreground",
    props.ticked === true && "bg-primary/8",
  );
  if (props.onPick === undefined) {
    return <div className={cn(className, props.chosen ? "" : "opacity-60")}>{body}</div>;
  }
  return (
    <button
      type="button"
      {...(checkbox ? { role: "checkbox", "aria-checked": props.ticked } : {})}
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

/**
 * A Bot's question in its chat: the question, its lettered options, and "Something else", which
 * moves to the composer. Every card stays answerable until the owner answers it; then it shows his
 * choice or his words, and whether the Bot has them yet.
 */
export function NukoQuestionCard(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  event: Extract<NukoBotChatEvent, { kind: "question" }>;
}) {
  if (props.event.draft !== undefined) {
    return (
      <UntilTold {...props} questionId={props.event.questionId}>
        <NukoDraftCard
          environmentId={props.environmentId}
          botThreadId={props.botThreadId}
          questionId={props.event.questionId}
          question={props.event.question}
          draft={props.event.draft}
        />
      </UntilTold>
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

function UntilTold(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  questionId: string;
  children: ReactNode;
}) {
  const { environmentId, botThreadId } = props;
  const conversations = useNukoConversations();
  const answersInChat = useAnswersInChat(scopeThreadRef(environmentId, botThreadId));
  const listed = useEnvironmentQuery(
    botChatEnvironment.live({ environmentId, input: { threadId: botThreadId } }),
  ).data?.questions;
  const question = listed?.find((card) => card.questionId === props.questionId);
  const told =
    question === undefined
      ? listed !== undefined && answersInChat.includes(props.questionId)
      : question.closed === undefined
        ? question.status === "answered" && nukoChatTellsAnswer(question, answersInChat)
        : question.closed.replaced === true;
  return conversations && told ? null : props.children;
}

function QuestionCard(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  questionId: string;
  question: string;
  options: ReadonlyArray<NukoBotQuestionOption>;
  multiSelect: boolean;
}) {
  const ownerWindow = useOwnerWindow();
  const gt = useGT();
  const m = useMessages();
  const conversations = useNukoConversations();
  const answersInChat = useAnswersInChat(scopeThreadRef(props.environmentId, props.botThreadId));
  const [sent, setSent] = useState<number | null>(null);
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
  const pick = (option: number) => {
    if (props.multiSelect) return nukoQuestionTicks.toggle(props.questionId, option);
    setSent(option);
    send({ option });
  };
  const tickedAt = (index: number) =>
    props.multiSelect && view.status !== "unknown"
      ? { ticked: view.status === "answered" ? view.picked.includes(index) : ticks.includes(index) }
      : {};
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
  const otherLetter = nukoOptionLetter(props.options.length);
  const typeAnswer = () =>
    answerInComposer(
      ownerWindow.document,
      scopeThreadRef(props.environmentId, props.botThreadId),
      props,
    );
  const toldInChat =
    conversations &&
    view.status === "answered" &&
    view.answeredBy === null &&
    nukoChatTellsAnswer(question, answersInChat);
  if (toldInChat) return null;
  return (
    <div
      role="group"
      aria-label={gt`Question: ${{ question: props.question }}`}
      data-nuko-question-card={props.questionId}
      data-nuko-request={props.questionId}
      className="flex w-full max-w-xl min-w-0 flex-col gap-1 rounded-2xl border border-border/70 bg-card px-2 pt-3 pb-2 shadow-xs/5"
    >
      <div className="flex items-start gap-2 px-2 pb-1">
        <p className="min-w-0 flex-1 text-sm font-semibold whitespace-pre-line text-foreground">
          {props.question}
        </p>
        {canDismiss ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt({ context: "button: dismiss an open question card" })`Dismiss question`}
            title={gt({ context: "button: dismiss an open question card" })`Dismiss`}
            disabled={!canDismissOperate || busy}
            onClick={dismissCard}
            className="-mt-0.5 -me-1 shrink-0"
          >
            <XIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>
      {conversations ? (
        <div data-nuko-options="" data-sent={busy && sent !== null ? "" : undefined}>
          {props.options.map((option, index) => (
            <DecisionOption
              key={option.label}
              letter={nukoOptionLetter(index)}
              label={option.label}
              detail={option.detail}
              chosen={
                (view.status === "answered" && view.picked.includes(index)) ||
                (busy && sent === index)
              }
              {...tickedAt(index)}
              disabled={!canOperate || busy}
              {...(open ? { onPick: () => pick(index) } : {})}
            />
          ))}
        </div>
      ) : (
        props.options.map((option, index) => (
          <OptionRow
            key={option.label}
            letter={nukoOptionLetter(index)}
            chosen={view.status === "answered" && view.picked.includes(index)}
            {...tickedAt(index)}
            disabled={!canOperate || busy}
            {...(open ? { onPick: () => pick(index) } : {})}
          >
            <span className="block">{option.label}</span>
            {option.detail === undefined ? null : (
              <span className="block text-xs text-muted-foreground">{option.detail}</span>
            )}
          </OptionRow>
        ))
      )}
      {view.status === "answered" && view.text !== null ? (
        <OptionRow letter={otherLetter} chosen>
          <span className="block whitespace-pre-line">{view.text}</span>
        </OptionRow>
      ) : conversations ? (
        <DecisionOption
          letter={otherLetter}
          label={gt({
            context: "the last choice on a Bot's question card; it moves to the message box",
          })`Something else`}
          muted
          disabled={!canOperate}
          {...(open ? { onPick: typeAnswer } : {})}
        />
      ) : (
        <OptionRow
          letter={otherLetter}
          muted
          disabled={!canOperate}
          {...(open ? { onPick: typeAnswer } : {})}
        >
          <T context="the last choice on a Bot's question card; it moves to the message box">
            Something else
          </T>
        </OptionRow>
      )}
      {open && props.multiSelect ? (
        <div className="flex items-center justify-end gap-2 px-2 pt-1">
          <span className="text-2xs text-muted-foreground">
            <T context="a Bot's multiple-choice question card: the owner may tick several options">
              Pick any that apply
            </T>
          </span>
          <Button
            size="xs"
            disabled={!canOperate || busy || ticks.length === 0}
            onClick={() => send({ options: [...ticks] })}
          >
            <T context="button on a Bot's multiple-choice question card: send the ticked options">
              Send
            </T>
          </Button>
        </div>
      ) : null}
      {view.status === "answered" ? (
        <div className="flex min-h-6 items-center gap-2 px-2 pt-0.5 text-2xs text-muted-foreground">
          {view.delivery === "delivered" ? (
            view.answeredBy !== null ? (
              gt({
                context: "a Bot's question card that the chief-of-staff Bot answered",
              })`Answered by ${{ name: view.answeredBy.name }}`
            ) : (
              <T context="a Bot's question card that the owner answered">Answered</T>
            )
          ) : view.delivery === "waiting" ? (
            view.answeredBy !== null ? (
              gt({
                context:
                  "a Bot's question card: the chief-of-staff Bot answered, and the answer waits for the asking Bot",
              })`Answered by ${{ name: view.answeredBy.name }}. Waiting for the Bot.`
            ) : (
              <T context="a Bot's question card: the owner answered, and their answer waits for the Bot or the Bot is reading it">
                Answered. Waiting for the Bot.
              </T>
            )
          ) : (
            <>
              <span className="text-warning-foreground">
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
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={!canOperate || busy}
                onClick={sendAgain}
              >
                <T context="button on a Bot's question card: send the owner's same answer to the Bot again">
                  Send again
                </T>
              </Button>
            </>
          )}
        </div>
      ) : null}
      {view.status === "closed" ? (
        <div className="flex min-h-6 items-center gap-2 px-2 pt-0.5 text-2xs text-muted-foreground">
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
        </div>
      ) : null}
    </div>
  );
}

/**
 * Cards the chat cannot draw at the Bot's tool result, because the server stopped before saving
 * it: shown above the composer while they wait on the owner or on the Bot.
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
  const conversations = useNukoConversations();
  const answersInChat = useAnswersInChat(scopeThreadRef(props.environmentId, props.botThreadId));
  const cards = nukoComposerQuestions(state?.questions).filter(
    (card) => !conversations || card.status === "open" || !nukoChatTellsAnswer(card, answersInChat),
  );
  if (cards.length === 0) return null;
  return (
    <div
      data-nuko-composer-cards=""
      className="flex max-h-[40vh] flex-col gap-2 overflow-y-auto border-t border-border bg-background p-4"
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
      readonly changesDraft: boolean;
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
      changesDraft:
        state?.questions?.find((card) => card.questionId === resolved.questionId)?.draft !==
        undefined,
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
      title: target.changesDraft
        ? gt({
            context: "above the message box: typed words tell the Bot what to change in this draft",
          })`Changing: ${{ question: target.question }}`
        : gt({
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
export function nukoQuestionPlaceholder(gt: ReturnType<typeof useGT>, changesDraft: boolean) {
  if (changesDraft)
    return gt({
      context: "the message field while typed words change a Bot's email or message draft",
    })`Say what to change`;
  return gt`Type your answer`;
}

type DraftProblem = NukoDraftSendBlock | "uploading" | "failed-file";

function draftToChange(
  draft: NukoBotDraft,
  work: DraftWork | undefined,
): NukoBotDraft | DraftProblem {
  if (work === undefined) return draft;
  if (work.files.some((file) => file.status === "failed")) return "failed-file";
  if (work.files.some((file) => file.status === "uploading")) return "uploading";
  const files = work.files.flatMap((file) => (file.status === "ready" ? [file.attachment] : []));
  const edit = nukoDraftEditOnScreen(work.edit, work.typed, files);
  const block = nukoDraftSendBlock(draft, edit);
  return block === null || block === "no-recipient" ? nukoDraftWithEdit(draft, edit) : block;
}

function draftProblemText(gt: ReturnType<typeof useGT>, problem: DraftProblem): string {
  switch (problem) {
    case "uploading":
      return gt`A file is still uploading. Send your words again when it is done.`;
    case "failed-file":
      return gt`A file did not upload. Remove it from the draft, then send your words again.`;
    case "bad-address":
      return gt`One recipient is not an email address. Correct it, then send your words again.`;
    case "empty":
      return gt`The draft has no text. Write some, then send your words again.`;
    default:
      return gt`The draft is over a limit. Shorten its text, subject, recipients or files, then send your words again.`;
  }
}

/** Sends typed words as the answer to a question card; true once the card holds them. */
export function useNukoAnswerByText(environmentId: EnvironmentId | null, threadId: ThreadId) {
  const answer = useAtomCommand(botChatEnvironment.answerQuestion, { label: "question answer" });
  const reply = useAtomCommand(botChatEnvironment.replyToQuestion, { label: "draft change" });
  const gt = useGT();
  return async (questionId: string, text: string) => {
    if (environmentId === null) return false;
    const live = AsyncResult.getOrElse(
      appAtomRegistry.get(botChatEnvironment.live({ environmentId, input: { threadId } })),
      () => null,
    );
    const draft = live?.questions?.find((card) => card.questionId === questionId)?.draft;
    if (draft !== undefined) {
      const key = `${scopedThreadKey(scopeThreadRef(environmentId, threadId))}:${questionId}`;
      const shown = draftToChange(draft, keptDraftWork(key));
      if (typeof shown === "string") {
        toastManager.add({
          type: "error",
          title: gt`The Bot can't change this draft yet`,
          description: draftProblemText(gt, shown),
        });
        return false;
      }
      const result = await reply({
        environmentId,
        input: { threadId, questionId, text, draft: shown, client: CLIENT },
      });
      return result._tag === "Success";
    }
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
