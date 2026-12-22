import { useAtomValue } from "@effect/atom-react";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
  resolvePendingUserInputAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  seedUserInputDraftAnswers,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { nukoOptionLetter } from "@t3tools/shared/nuko/chatCards";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { useComposerDraftStore } from "~/composerDraftStore";
import { questionAttachmentDraftId, useQuestionAttachmentPreparation } from "~/questionAttachments";
import { textDirection } from "~/textDirection";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

import { DecisionOption } from "~/nuko/botUi/DecisionOption";
import { nukoAnswerText } from "~/nuko/layout/botReceipts.logic";

import { deskPendingQuestion, deskQuestionThread } from "@t3tools/client-runtime/nuko/desk";
import { useDeskDecision } from "./deskDecisions";
import {
  ActionRow,
  Clamp,
  DeskButton,
  type DeskCardItem,
  type DeskDetails,
  type DeskOpenThread,
  useDeskDensity,
} from "./deskParts";

const NO_REQUESTS_ATOM = Atom.make(null).pipe(Atom.withLabel("web-desk-no-pending-questions"));

/** The pending questions of several threads, by thread key; one not loaded yet is left out. */
const questionRequestsAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyMap<string, ReadonlyArray<ThreadPendingUserInput>> => {
    const refs = key === "" ? [] : (JSON.parse(key) as Array<ScopedThreadRef>);
    return new Map(
      refs.flatMap((ref) => {
        const requests = get(environmentThreadDetails.pendingRequestsAtom(ref));
        return requests === null ? [] : [[scopedThreadKey(ref), requests.userInputs] as const];
      }),
    );
  }).pipe(Atom.withLabel(`web-desk-question-requests:${key}`)),
);

/** The pending questions of the threads the Desk answers in place, read as each card reads them. */
export function useDeskQuestionRequestsByThread(
  threads: ReadonlyArray<ScopedThreadRef>,
): ReadonlyMap<string, ReadonlyArray<ThreadPendingUserInput>> {
  return useAtomValue(questionRequestsAtom(threads.length === 0 ? "" : JSON.stringify(threads)));
}

/**
 * Whether the user staged or is uploading an attachment for this request in its chat. The Desk
 * cannot send one, so such an answer is given in the chat.
 */
function useStagedQuestionAttachments(
  thread: ScopedThreadRef,
  request: Pick<ThreadPendingUserInput, "requestId" | "questions"> | null,
): boolean {
  const drafts =
    request === null
      ? []
      : request.questions.map((question) =>
          questionAttachmentDraftId(
            thread.environmentId,
            thread.threadId,
            request.requestId,
            question.id,
          ),
        );
  const staged = useComposerDraftStore((store) =>
    drafts.some((draft) => {
      const attachments = store.getComposerDraft(draft);
      return (attachments?.images.length ?? 0) + (attachments?.files.length ?? 0) > 0;
    }),
  );
  const uploading = useQuestionAttachmentPreparation((store) =>
    drafts.some((draft) => (store.counts[draft] ?? 0) > 0),
  );
  return staged || uploading;
}

/**
 * The questions an item's thread waits on, read from its pending requests exactly as the chat's
 * question panel reads them. Null while they have not loaded, and for items that hold no runtime
 * question: the card then opens the chat as before.
 */
export function useDeskQuestionRequests(item: DeskCardItem): {
  readonly thread: ScopedThreadRef;
  readonly inputs: ReadonlyArray<ThreadPendingUserInput>;
  readonly firstRequestId: string;
} | null {
  const thread = deskQuestionThread(item);
  const requests = useAtomValue(
    thread === null ? NO_REQUESTS_ATOM : environmentThreadDetails.pendingRequestsAtom(thread),
  );
  if (thread === null || requests === null) return null;
  const first = deskPendingQuestion(requests.userInputs, 0);
  if (first === null) return null;
  // A card tied to one request shows only that one; once it is answered the next has its own card.
  const named = item.questionRequest?.requestId;
  if (named !== undefined && first.request.requestId !== named) return null;
  return { thread, inputs: requests.userInputs, firstRequestId: first.request.requestId };
}

/**
 * A pending question on the Desk: the question and its options, answered right here through the
 * same call the chat's question panel makes. One option sends at once; several are ticked, then
 * sent. A request with several questions steps through them on the card. A question with no
 * options to pick is answered in its chat.
 */
export function DeskPendingQuestion(props: {
  item: DeskCardItem;
  thread: ScopedThreadRef;
  inputs: ReadonlyArray<ThreadPendingUserInput>;
  details: DeskDetails;
  onResolved: (label: string) => void;
  onOpen: DeskOpenThread;
}) {
  const gt = useGT();
  const { thread, details } = props;
  const [index, setIndex] = useState(0);
  const focus = useDeskDensity() === "focus";
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const { busy, run } = useDeskDecision();
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    label: "desk question answer",
  });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, {
    label: "desk question dismiss",
  });
  const connected = Option.isSome(usePreparedConnection(thread.environmentId));
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const shown = deskPendingQuestion(props.inputs, index);
  const attached = useStagedQuestionAttachments(thread, shown?.request ?? null);
  if (shown === null) return null;
  const { request, more } = shown;
  const question = request.questions[shown.index]!;
  const last = shown.index === request.questions.length - 1;
  const live = request.responseCapability !== "not_resumable";
  const canAnswer = live && connected && canOperate && !busy;
  // Every question must have options to pick, or the answer is typed in the chat. An attachment
  // the user added in the chat goes with the answer, so that answer is sent from the chat too.
  const answersHere = !attached && request.questions.every((entry) => entry.options.length > 0);
  // Suggested answers count until the user changes them, as in the chat.
  const seeded = seedUserInputDraftAnswers(request.questions, drafts);

  const send = (answers: NonNullable<ReturnType<typeof buildPendingUserInputAnswers>>) => {
    void run(() =>
      respond({
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId, requestId: request.requestId, answers },
      }),
    )?.then((result) => {
      if (result._tag !== "Success") return;
      const text = nukoAnswerText(request.questions, answers);
      props.onResolved(
        text === ""
          ? gt({ context: "a Bot's question was answered from the Desk" })`Answered`
          : gt({
              context: "a Bot's question was answered from the Desk, then the answer",
            })`Answered: ${{ answer: text }}`,
      );
    });
  };
  // The last question sends the whole request; an earlier one moves on to the next.
  const advance = (next: Record<string, PendingUserInputDraftAnswer>) => {
    if (!last) {
      setIndex(shown.index + 1);
      return;
    }
    const answers = buildPendingUserInputAnswers(
      request.questions,
      seedUserInputDraftAnswers(request.questions, next),
    );
    if (answers !== null) send(answers);
  };
  const pick = (optionValue: string) => {
    const next = {
      ...drafts,
      [question.id]: togglePendingUserInputOptionSelection(
        question,
        seeded[question.id],
        optionValue,
      ),
    };
    setDrafts(next);
    if (!question.multiSelect) advance(next);
  };
  const ready = resolvePendingUserInputAnswer(question, seeded[question.id]) !== null;

  const options = focus ? (
    <div data-nuko-options="">
      {question.options.map((option, place) => {
        const value = option.value ?? option.label;
        const selected = isPendingUserInputOptionSelected(question, seeded[question.id], value);
        return (
          <DecisionOption
            key={value}
            letter={nukoOptionLetter(place)}
            label={option.label}
            detail={option.description === option.label ? undefined : option.description}
            {...(question.multiSelect ? { ticked: selected } : { chosen: busy && selected })}
            disabled={!canAnswer || !answersHere}
            onPick={() => pick(value)}
          />
        );
      })}
    </div>
  ) : (
    <ul aria-label={gt`Options`} className="m-0 flex list-none flex-col gap-1.5 p-0">
      {question.options.map((option) => {
        const value = option.value ?? option.label;
        const selected = isPendingUserInputOptionSelected(question, seeded[question.id], value);
        return (
          <li key={value}>
            <Button
              size="multiline"
              variant="outline"
              className="h-auto w-full justify-start text-start"
              aria-pressed={question.multiSelect ? selected : undefined}
              // The outline variant draws its pressed look for a ticked option.
              data-pressed={question.multiSelect && selected ? "" : undefined}
              disabled={!canAnswer || !answersHere}
              onClick={() => pick(value)}
            >
              {question.multiSelect ? (
                <CheckIcon
                  aria-hidden
                  strokeWidth={1.75}
                  className={selected ? "shrink-0" : "invisible shrink-0"}
                />
              ) : null}
              <span className="flex min-w-0 flex-col items-start gap-0.5 py-0.5">
                <span className="font-medium wrap-anywhere" dir={textDirection(option.label)}>
                  {option.label}
                </span>
                {option.description && option.description !== option.label ? (
                  <span
                    className="text-xs font-normal text-muted-foreground wrap-anywhere"
                    dir={textDirection(option.description)}
                  >
                    {option.description}
                  </span>
                ) : null}
              </span>
            </Button>
          </li>
        );
      })}
    </ul>
  );

  const primary = !answersHere ? (
    <DeskButton onClick={() => props.onOpen(thread, props.item.bot)}>
      <T>Answer in chat</T>
    </DeskButton>
  ) : question.multiSelect ? (
    <DeskButton disabled={!canAnswer || !ready} onClick={() => advance(drafts)}>
      {last ? <T>Send</T> : <T context="button: go to the next question">Next</T>}
    </DeskButton>
  ) : null;
  const back =
    shown.index > 0 ? (
      <DeskButton variant="ghost-muted" disabled={busy} onClick={() => setIndex(shown.index - 1)}>
        <T context="button: go back to the previous question">Back</T>
      </DeskButton>
    ) : null;
  const dismissButton =
    back === null && request.dismissible ? (
      <DeskButton
        variant="ghost-muted"
        disabled={!canAnswer}
        onClick={() => {
          void run(() =>
            dismiss({
              environmentId: thread.environmentId,
              input: { threadId: thread.threadId, requestId: request.requestId },
            }),
          )?.then((result) => {
            if (result._tag === "Success")
              props.onResolved(gt({ context: "a card was removed from the Desk" })`Dismissed`);
          });
        }}
      >
        {gt({ context: "button: remove an item from the Desk" })`Dismiss`}
      </DeskButton>
    ) : null;

  return (
    <>
      <div className="flex flex-col gap-3" data-nuko-desk-question={request.requestId}>
        <Clamp ask open={details.open} lines={3} className="text-sm font-semibold text-foreground">
          <span dir={textDirection(question.question)}>{question.question}</span>
          {more > 0 ? (
            <span className="ms-1.5 font-normal text-muted-foreground tabular-nums">
              {gt({ context: "more questions wait after the one shown on a Desk card" })`and ${{
                count: more,
              }} more`}
            </span>
          ) : null}
        </Clamp>
        {question.options.length > 0 ? options : null}
        {attached ? (
          <p className="text-sm text-muted-foreground">
            <T>This answer has an attachment in its chat. Send it from there.</T>
          </p>
        ) : null}
        {live ? null : (
          <p className="text-sm text-muted-foreground">
            <T>It can no longer take an answer. Open its chat to see why.</T>
          </p>
        )}
      </div>
      <ActionRow
        details={details}
        primary={primary}
        {...(back === null ? {} : { secondary: back })}
        dismiss={dismissButton}
      />
    </>
  );
}
