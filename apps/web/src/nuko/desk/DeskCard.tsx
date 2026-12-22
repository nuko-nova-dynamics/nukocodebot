import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { nukoDismissMessageVisit } from "@t3tools/client-runtime/nuko/bot-chain";
import {
  clearNukoAnswerChoice,
  setNukoAnswerChoice,
} from "@t3tools/client-runtime/nuko/composer-typing";
import { nukoOptionLabel } from "@t3tools/client-runtime/nuko/home-brief";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type NukoBotQuestionAnswer,
  type ProviderApprovalDecision,
  type ScopedThreadRef,
  nukoApprovalOffers,
  nukoQuestionOptions,
} from "@t3tools/contracts";
import { nukoOptionLetter, nukoQuestionTicks } from "@t3tools/shared/nuko/chatCards";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { part, plural, T, useGT, Var } from "gt-react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { type ReactNode, use, useId, useState } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { ApprovalText } from "~/components/chat/ApprovalText";
import { RelativeTime } from "~/components/RelativeTime";
import { Button, InlineButton } from "~/components/ui/button";
import { useComposerDraftStore } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import {
  NukoAlwaysAllowButton,
  useNukoWorkerBot,
} from "~/nuko/approvalRules/NukoApprovalRuleActions";
import { DecisionOption } from "~/nuko/botUi/DecisionOption";
import { NukoDraftCard } from "~/nuko/botUi/NukoDraftCard";
import { botChatEnvironment } from "~/nuko/botUi/state";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { environmentThreadDetails, threadEnvironment, useEnvironmentThread } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { NUKO_DECISION_CARD_SURFACE } from "~/nuko/layout/decisionCard";
import { NukoApprovalDetails, useNukoApprovalAsk } from "~/nuko/layout/NukoApprovalDetails";

import { deskPendingApproval, deskPreviewMessage } from "@t3tools/client-runtime/nuko/desk";
import {
  ActionRow,
  Clamp,
  DeskAnswerButton,
  DeskDensityContext,
  DeskFooterContext,
  type DeskCardItem as Item,
  DeskButton,
  DeskControls,
  type DeskDetails,
  type DeskOpenThread,
  useDeskDensity,
} from "./deskParts";
import { DeskDecisionContext, useDeskDecision } from "./deskDecisions";
import { DeskPendingQuestion, useDeskQuestionRequests } from "./DeskQuestion";

export type { DeskOpenThread } from "./deskParts";

const CLIENT = isElectron ? "desktop" : "web";

const botRefOf = (item: Item) => scopeThreadRef(item.bot.environmentId, item.bot.id);

/** The exact thread the item is about, for the link under Details. */
function exactThread(item: Item): ScopedThreadRef {
  return (
    item.approval?.thread ??
    item.work?.thread ??
    (item.worker === null
      ? botRefOf(item)
      : scopeThreadRef(item.worker.environmentId, item.worker.id))
  );
}

const NO_REQUESTS_ATOM = Atom.make(null).pipe(Atom.withLabel("web-desk-no-pending-requests"));

/**
 * An approval item with the request it stands for, read from the thread's pending requests as its
 * chat reads them, so the card shows what the chat shows and answers it. `pending` is null, and
 * the item unchanged, while the request has not loaded or when the item is not an approval.
 */
function useApprovalRequest(item: Item): {
  readonly item: Item;
  readonly pending: ThreadPendingApproval | null;
} {
  const thread =
    item.kind !== "approval"
      ? null
      : (item.approval?.thread ??
        (item.worker === null
          ? botRefOf(item)
          : scopeThreadRef(item.worker.environmentId, item.worker.id)));
  const requests = useAtomValue(
    thread === null ? NO_REQUESTS_ATOM : environmentThreadDetails.pendingRequestsAtom(thread),
  );
  // Only the exact request the item names: a thread may hold several.
  const pending =
    thread === null || requests === null ? null : deskPendingApproval(item, requests.approvals);
  if (thread === null || pending === null) return { item, pending: null };
  return {
    item: {
      ...item,
      approval: {
        thread,
        requestId: pending.requestId,
        live: pending.responseCapability === "live",
        yes: nukoApprovalOffers(pending.options, "accept"),
        no: nukoApprovalOffers(pending.options, "decline"),
        requestKind: pending.requestKind,
        ...(pending.detail === undefined ? {} : { detail: pending.detail }),
      },
    },
    pending,
  };
}

/** An approval's question, as its chat's card asks it. */
function DeskApprovalAsk(props: { approval: ThreadPendingApproval }) {
  return <>{useNukoApprovalAsk(props.approval)}</>;
}

/** A message: news, which gets no accent. */
const isInformational = (item: Item) => item.kind === "message";

/** The headline for items whose content is a short statement rather than text from the Bot. */
export function useStatement(item: Item): string {
  const gt = useGT();
  const { worker } = item;
  if (item.answerFailed === true) {
    return item.question === undefined
      ? gt`Your answer did not reach it`
      : gt`Answer did not reach it: ${{ question: item.question }}`;
  }
  if (item.question !== undefined) return item.question;
  switch (item.kind) {
    case "routine":
      return gt`Routine "${{ title: item.routine?.title ?? "" }}" waits for your OK`;
    case "tools":
      return gt`${plural({ count: item.toolsCount ?? 1 }, { one: part`A skill or tool needs you`, other: part`${{ count: item.toolsCount ?? 1 }} skills or tools need you` })}`;
    case "work":
      return gt`${{ title: item.work?.title ?? "" }} waits for your input`;
    case "action":
      if (item.waitingOn === undefined)
        return worker === null
          ? gt`Waiting on you to finish a step`
          : gt`${{ title: worker.title }} waits on you to finish a step`;
      return worker === null
        ? gt`Waiting on you: ${{ task: item.waitingOn }}`
        : gt`${{ title: worker.title }} waits on you: ${{ task: item.waitingOn }}`;
    case "message":
      return gt`Sent you a message`;
    // Until the Bot's chat loads the card itself.
    case "proposal":
      return gt`Proposes a change to its instructions`;
    case "approval":
      switch (item.approval?.requestKind) {
        case "command":
          return gt`Run this command?`;
        case "file-change":
          return gt`Change this file?`;
        case "file-read":
          return gt`Read this file?`;
        case "permission":
          return gt`Grant this permission?`;
        case "mcp-elicitation":
          return gt`Give this app access?`;
        default:
          return worker === null
            ? gt`Needs an approval`
            : gt`${{ title: worker.title }} needs an approval`;
      }
    case "guest":
      return worker === null
        ? gt`Has a guest message`
        : gt`${{ title: worker.title }} has a guest message`;
    default:
      return worker === null
        ? gt`Asks you something`
        : gt`${{ title: worker.title }} asks you something`;
  }
}

/**
 * The message the card's preview was cut from, in full, from the thread its chat renders; read
 * only while Details is open. Null until it loads or when that exact message cannot be found:
 * the card then keeps the preview, and "Open chat" shows the rest.
 */
function useLatestBotMessage(item: Item, wanted: boolean): string | null {
  const thread = useEnvironmentThread(
    wanted ? item.bot.environmentId : null,
    wanted ? item.bot.id : null,
  );
  if (!wanted) return null;
  const projection = Option.getOrNull(thread.data);
  return projection === null
    ? null
    : deskPreviewMessage(projection.turnItems, item.bot.botConfig?.messagePreview);
}

/** What the card shows: the Bot's own words, its draft, the change it proposes, the request. */
function DeskContent(props: { item: Item; open: boolean; approval: ThreadPendingApproval | null }) {
  const { item, open, approval } = props;
  const statement = useStatement(item);
  const fullMessage = useLatestBotMessage(item, open && item.kind === "message");
  const draft = item.card?.draft;
  if (item.proposal !== undefined) {
    const { proposal } = item;
    return (
      <div className="flex flex-col gap-2">
        <Clamp ask open={open} lines={3} className="text-sm font-semibold text-foreground">
          {proposal.reason}
        </Clamp>
        {proposal.added.length === 0 ? null : (
          <Clamp open={open} lines={3} className="text-sm leading-6 text-muted-foreground">
            {proposal.added.join("\n")}
          </Clamp>
        )}
        {/* What Update reaches, next to the decision, as the chat card says it. */}
        {proposal.target === "voice" ? (
          <p className="text-sm leading-6 font-medium">
            <T>A change to your voice profile, which every Bot follows when it writes for you.</T>
          </p>
        ) : null}
        {proposal.forAllBots === true ? (
          <p className="text-sm leading-6 font-medium">
            <T>A rule for every Bot: Update also saves it to shared memory.</T>
          </p>
        ) : null}
        {proposal.removes === undefined ? null : (
          <p className="text-sm leading-6 font-medium">
            <T>
              Removes <Var>{proposal.removes.lines}</Var> of <Var>{proposal.removes.of}</Var> lines
              of its instructions.
            </T>
          </p>
        )}
      </div>
    );
  }
  if (draft !== undefined) {
    return (
      <div className="flex flex-col gap-2">
        <Clamp ask open={open} lines={2} className="text-sm font-semibold text-foreground">
          {statement}
        </Clamp>
        <div className="flex flex-col gap-1 border-s border-border ps-3">
          {draft.from === undefined ? null : (
            <p className="text-xs text-muted-foreground tabular-nums truncate">
              <T>
                From <Var>{draft.from}</Var>
              </T>
            </p>
          )}
          <p className="text-xs text-muted-foreground tabular-nums truncate">
            <T>
              To <Var>{draft.to}</Var>
            </T>
          </p>
          {draft.subject === undefined ? null : (
            <p className="text-sm leading-6 font-medium">{draft.subject}</p>
          )}
          <Clamp open={open} lines={3} className="text-sm leading-6 text-muted-foreground">
            {draft.body}
          </Clamp>
        </div>
      </div>
    );
  }
  if (item.kind === "message") {
    const preview = item.bot.botConfig?.messagePreview;
    return (
      <Clamp open={open} lines={3} className="text-sm leading-6">
        {open ? (fullMessage ?? preview ?? statement) : (preview ?? statement)}
      </Clamp>
    );
  }
  if (approval !== null) {
    // The request as its chat shows it: what it runs, the provider's reason, why it asks.
    return (
      <div className="flex flex-col gap-2">
        <Clamp ask open={open} lines={3} className="text-sm font-semibold text-foreground">
          {item.question === undefined ? <DeskApprovalAsk approval={approval} /> : statement}
        </Clamp>
        <NukoApprovalDetails approval={approval} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <Clamp ask open={open} lines={3} className="text-sm font-semibold text-foreground">
        {statement}
      </Clamp>
      {item.approval?.detail === undefined ? null : (
        <div className="rounded-sm bg-muted px-3 py-2">
          <ApprovalText text={item.approval.detail} className="text-sm text-foreground" />
        </div>
      )}
    </div>
  );
}

interface ActionsProps {
  item: Item;
  onResolved: (label: string) => void;
  onOpen: DeskOpenThread;
  details: DeskDetails;
}

/**
 * Approve or decline the one request the Bot asked about, on the worker's own thread. Decline is
 * the primary action when the request offers no one-time accept. The answers wait until the
 * request itself has loaded, so the card shows what the chat shows before either is pressed.
 */
function ApprovalActions(props: ActionsProps & { loaded: boolean }) {
  const gt = useGT();
  const approval = props.item.approval!;
  const { thread, requestId } = approval;
  const connected = Option.isSome(usePreparedConnection(thread.environmentId));
  const canRespond =
    useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) &&
    connected &&
    approval.live &&
    props.loaded;
  const respond = useAtomCommand(threadEnvironment.respondToApproval);
  const { busy, run } = useDeskDecision();
  const focus = useDeskDensity() === "focus";
  const answer = async (decision: ProviderApprovalDecision) => {
    if (!canRespond) return;
    const sent = run(() =>
      respond({
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId, requestId, decision },
      }),
    );
    if (sent === null) return;
    const result = await sent;
    if (result._tag === "Success")
      props.onResolved(
        decision === "accept"
          ? gt({ context: "an approval request was answered" })`Approved`
          : gt({ context: "an approval request was answered" })`Declined`,
      );
  };
  return (
    <ActionRow
      details={props.details}
      primary={
        approval.yes ? (
          <DeskAnswerButton disabled={!canRespond || busy} onClick={() => void answer("accept")}>
            <T>Approve</T>
          </DeskAnswerButton>
        ) : (
          <DeskAnswerButton disabled={!canRespond || busy} onClick={() => void answer("decline")}>
            <T>Decline</T>
          </DeskAnswerButton>
        )
      }
      secondary={
        approval.yes && approval.no ? (
          <DeskAnswerButton
            variant={focus ? "outline" : "ghost-muted"}
            disabled={!canRespond || busy}
            onClick={() => void answer("decline")}
          >
            <T>Decline</T>
          </DeskAnswerButton>
        ) : null
      }
    />
  );
}

function useDismissQuestion(item: Item, onResolved: (label: string) => void) {
  const gt = useGT();
  const dismiss = useAtomCommand(botChatEnvironment.dismissQuestion, {
    label: "dismiss question",
  });
  const canDismiss = useAtomValue(
    botChatEnvironment.dismissQuestion.permissionAtom(item.bot.environmentId),
  );
  const { busy, run } = useDeskDecision();
  const questionId = item.questionId;
  if (questionId === undefined) return null;
  return (
    <DeskButton
      variant="ghost-muted"
      disabled={!canDismiss || busy}
      onClick={() => {
        void run(() =>
          dismiss({
            environmentId: item.bot.environmentId,
            input: { threadId: item.bot.id, questionId },
          }),
        )?.then((result) => {
          if (result._tag === "Success") {
            nukoQuestionTicks.clear(questionId);
            onResolved(gt({ context: "a card was removed from the Desk" })`Dismissed`);
          }
        });
      }}
    >
      {gt({ context: "button: remove an item from the Desk" })`Dismiss`}
    </DeskButton>
  );
}

/**
 * A Bot's question card: its options pressed right here (ticked, then Send, when several may be
 * picked). A draft, or a card whose options have not loaded, opens in the chat.
 */
function QuestionActions(props: ActionsProps) {
  const gt = useGT();
  const { bot, card } = props.item;
  const questionId = props.item.questionId!;
  const answer = useAtomCommand(botChatEnvironment.answerQuestion, { label: "question answer" });
  const canAnswer = useAtomValue(
    botChatEnvironment.answerQuestion.permissionAtom(bot.environmentId),
  );
  const { busy, run } = useDeskDecision();
  const focus = useDeskDensity() === "focus";
  const [ticked, setTicked] = useState<ReadonlyArray<number>>([]);
  const [sent, setSent] = useState<number | null>(null);
  const dismissButton = useDismissQuestion(props.item, props.onResolved);
  const botRef = botRefOf(props.item);
  const options = card === undefined ? [] : nukoQuestionOptions(card);
  const send = (picked: NukoBotQuestionAnswer) => {
    void run(() =>
      answer({
        environmentId: bot.environmentId,
        input: { threadId: bot.id, questionId, answer: picked, client: CLIENT },
      }),
    )?.then((result) => {
      if (result._tag === "Success" && result.value.accepted) {
        nukoQuestionTicks.clear(questionId);
        clearNukoAnswerChoice(scopedThreadKey(botRef), questionId);
        props.onResolved(
          "option" in picked && card !== undefined
            ? gt({
                context: "a Bot's question was answered, then the answer",
              })`${{ name: bot.title }}: ${{ answer: nukoOptionLabel(options[picked.option]?.label ?? "").text }}`
            : gt({ context: "a Bot's question was answered" })`Answered ${{ name: bot.title }}`,
        );
      }
    });
  };
  const optionDetails = options.some((option) => option.detail !== undefined) ? (
    <ul className="flex flex-col gap-1">
      {options.map((option) => (
        <li key={option.label}>
          <span className="text-foreground">{option.label}</span>
          {option.detail === undefined ? null : <span>: {option.detail}</span>}
        </li>
      ))}
    </ul>
  ) : null;
  if (card === undefined || card.draft !== undefined || options.length === 0) {
    return (
      <ActionRow
        details={props.details}
        primary={
          <DeskButton onClick={() => props.onOpen(botRef, bot)}>
            {card?.draft === undefined ? <T>Answer</T> : <T>Review draft</T>}
          </DeskButton>
        }
        dismiss={dismissButton}
      />
    );
  }
  const toggle = (index: number) =>
    setTicked(
      ticked.includes(index)
        ? ticked.filter((picked) => picked !== index)
        : [...ticked, index].toSorted((left, right) => left - right),
    );
  if (focus) {
    const several = card.multiSelect === true;
    return (
      <ActionRow
        details={props.details}
        dismiss={dismissButton}
        primary={
          <div className="flex w-full min-w-0 flex-col items-start gap-3">
            <div data-nuko-options="" data-sent={busy && sent !== null ? "" : undefined}>
              {options.map((option, index) => (
                <DecisionOption
                  // oxlint-disable-next-line react/no-array-index-key -- an option is its place on the card
                  key={index}
                  letter={nukoOptionLetter(index)}
                  label={option.label}
                  detail={option.detail}
                  chosen={busy && sent === index}
                  {...(several ? { ticked: ticked.includes(index) } : {})}
                  disabled={!canAnswer || busy}
                  onPick={() => {
                    if (several) return toggle(index);
                    setSent(index);
                    send({ option: index });
                  }}
                />
              ))}
              <DecisionOption
                letter={nukoOptionLetter(options.length)}
                label={gt({
                  context: "the last choice on a Bot's question card; it moves to the message box",
                })`Something else`}
                muted
                disabled={busy}
                onPick={() => {
                  setNukoAnswerChoice(scopedThreadKey(botRef), { kind: "card", questionId });
                  useComposerDraftStore.getState().setNukoAnswer(botRef, {
                    kind: "question",
                    questionId,
                    question: card.question,
                    explicit: true,
                  });
                  props.onOpen(botRef, bot);
                }}
              />
            </div>
            {several ? (
              <DeskAnswerButton
                disabled={!canAnswer || busy || ticked.length === 0}
                onClick={() => send({ options: ticked })}
              >
                <T>Send</T>
              </DeskAnswerButton>
            ) : null}
          </div>
        }
      />
    );
  }
  if (card.multiSelect === true) {
    return (
      <ActionRow
        details={props.details}
        extra={optionDetails}
        primary={
          // A long answer wraps inside its button, and the buttons wrap onto new lines.
          <div className="flex min-w-0 flex-wrap gap-2">
            {options.map((option, index) => (
              <Button
                // oxlint-disable-next-line react/no-array-index-key -- an option is its place on the card
                key={index}
                size="multiline"
                variant="outline"
                className="max-w-full text-start wrap-anywhere"
                aria-pressed={ticked.includes(index)}
                disabled={!canAnswer || busy}
                onClick={() => toggle(index)}
              >
                {ticked.includes(index) ? <CheckIcon aria-hidden strokeWidth={1.75} /> : null}
                {option.label}
              </Button>
            ))}
            <DeskButton
              disabled={!canAnswer || busy || ticked.length === 0}
              onClick={() => send({ options: ticked })}
            >
              <T>Send</T>
            </DeskButton>
          </div>
        }
        dismiss={dismissButton}
      />
    );
  }
  return (
    <ActionRow
      details={props.details}
      extra={optionDetails}
      primary={
        // A long answer wraps inside its button, and the buttons wrap onto new lines.
        <div className="flex min-w-0 flex-wrap gap-2">
          {options.map((option, index) => (
            <Button
              // oxlint-disable-next-line react/no-array-index-key -- an option is its place on the card
              key={index}
              size="multiline"
              variant="outline"
              className="max-w-full text-start wrap-anywhere"
              disabled={!canAnswer || busy}
              onClick={() => send({ option: index })}
            >
              {option.label}
            </Button>
          ))}
        </div>
      }
      dismiss={dismissButton}
    />
  );
}

/** An answer that did not reach the Bot: send it again, or drop the card. */
function FailedAnswerActions(props: ActionsProps) {
  const gt = useGT();
  const { bot } = props.item;
  const retry = useAtomCommand(botChatEnvironment.retryAnswer, { label: "question answer retry" });
  const canAnswer = useAtomValue(
    botChatEnvironment.answerQuestion.permissionAtom(bot.environmentId),
  );
  const { busy, run } = useDeskDecision();
  const dismissButton = useDismissQuestion(props.item, props.onResolved);
  const questionId = props.item.questionId!;
  return (
    <ActionRow
      details={props.details}
      primary={
        <DeskButton
          disabled={!canAnswer || busy}
          onClick={() => {
            void run(() =>
              retry({
                environmentId: bot.environmentId,
                input: { threadId: bot.id, questionId },
              }),
            )?.then((result) => {
              // The call can succeed while the answer still fails to arrive: keep the card then.
              if (
                result._tag === "Success" &&
                result.value.delivery !== null &&
                result.value.delivery !== "failed"
              )
                props.onResolved(gt({ context: "an answer was sent to a Bot again" })`Sent again`);
            });
          }}
        >
          <T>Send again</T>
        </DeskButton>
      }
      dismiss={dismissButton}
    />
  );
}

/** A change the Bot proposes to its own instructions: Update or Not now, as its chat offers. */
function ProposalActions(props: ActionsProps) {
  const gt = useGT();
  const { bot } = props.item;
  const proposal = props.item.proposal!;
  const decide = useAtomCommand(botChatEnvironment.decideProposal, { label: "proposal decide" });
  const canDecide = useAtomValue(
    botChatEnvironment.decideProposal.permissionAtom(bot.environmentId),
  );
  const { busy, run } = useDeskDecision();
  const answer = (decision: "update" | "dismiss") => {
    void run(() =>
      decide({
        environmentId: bot.environmentId,
        input: {
          threadId: bot.id,
          proposalId: proposal.proposalId,
          decision,
          // The card says that Update also saves the rule to shared memory.
          ...(proposal.forAllBots === true ? { sharedMemory: true } : {}),
        },
      }),
    )?.then((result) => {
      if (result._tag !== "Success") return;
      // The server says what happened: an Update can find the instructions already changed.
      const status = result.value.status;
      props.onResolved(
        status === "outdated"
          ? gt`Out of date: the instructions changed`
          : status === "applied"
            ? gt({ context: "a Bot's instructions were changed" })`Updated`
            : gt({ context: "a suggested change was put off" })`Not now`,
      );
    });
  };
  const diff = (
    <div className="flex w-full flex-col gap-2">
      {proposal.removed.length === 0 ? null : (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground tabular-nums">
            <T>Removes</T>
          </p>
          <p className="whitespace-pre-line line-through">{proposal.removed.join("\n")}</p>
        </div>
      )}
    </div>
  );
  return (
    <ActionRow
      details={props.details}
      extra={diff}
      primary={
        <DeskAnswerButton disabled={!canDecide || busy} onClick={() => answer("update")}>
          <T>Update</T>
        </DeskAnswerButton>
      }
      secondary={
        <DeskAnswerButton
          variant="ghost-muted"
          disabled={!canDecide || busy}
          onClick={() => answer("dismiss")}
        >
          <T>Not now</T>
        </DeskAnswerButton>
      }
    />
  );
}

function MessageActions(props: ActionsProps) {
  const gt = useGT();
  const { bot } = props.item;
  const visit = useAtomCommand(threadEnvironment.visit, { label: "dismiss message" });
  const { busy, run } = useDeskDecision();
  const dismissal = nukoDismissMessageVisit(props.item)!;
  return (
    <ActionRow
      details={props.details}
      primary={
        <DeskButton variant="ghost" onClick={() => props.onOpen(botRefOf(props.item), bot)}>
          <T>Open chat</T>
        </DeskButton>
      }
      secondary={
        <DeskButton
          variant="ghost-muted"
          disabled={busy}
          onClick={() => {
            void run(() => visit(dismissal))?.then((result) => {
              if (result._tag === "Success")
                props.onResolved(gt({ context: "a card was removed from the Desk" })`Dismissed`);
            });
          }}
        >
          {gt({ context: "button: remove an item from the Desk" })`Dismiss`}
        </DeskButton>
      }
    />
  );
}

function openChatTarget(item: Item): ScopedThreadRef {
  return (
    item.work?.thread ??
    item.approval?.thread ??
    (item.worker !== null &&
    (item.kind === "approval" || item.kind === "question" || item.kind === "action")
      ? scopeThreadRef(item.worker.environmentId, item.worker.id)
      : botRefOf(item))
  );
}

/** Everything answered in its chat: the card opens it, quietly when it is only news. */
function OpenChatActions(props: ActionsProps) {
  const { item } = props;
  const isQuestion = item.kind === "question";
  return (
    <ActionRow
      details={props.details}
      primary={
        <DeskButton
          // An approval whose request has not loaded is answered in its chat: no accent for that.
          variant={isInformational(item) || item.kind === "approval" ? "ghost" : "default"}
          onClick={() => props.onOpen(openChatTarget(item), item.bot)}
        >
          {isQuestion ? <T>Answer</T> : <T>Open chat</T>}
        </DeskButton>
      }
    />
  );
}

/** "Details": opens the card's text in full and the evidence under it, in place. */
function useDetails(
  item: Item,
  onOpen: DeskOpenThread,
  approvalPending: boolean,
  rowOpen: ScopedThreadRef | null,
): DeskDetails {
  const gt = useGT();
  const focus = useDeskDensity() === "focus";
  const [opened, setOpen] = useState(false);
  const open = focus || opened;
  const panelId = useId();
  const exact = exactThread(item);
  const botRef = useNukoWorkerBot(item.approval?.thread ?? exact);
  const connected = Option.isSome(
    usePreparedConnection(item.approval?.thread.environmentId ?? item.bot.environmentId),
  );
  const opensBot = scopedThreadKey(exact) === scopedThreadKey(botRefOf(item));
  const title = item.worker?.title ?? item.work?.title ?? item.routine?.title ?? null;
  const toggle = (
    <DeskButton
      variant="ghost-muted"
      aria-expanded={open}
      aria-controls={panelId}
      onClick={() => setOpen(!open)}
    >
      <T>Details</T>
      <ChevronDownIcon
        aria-hidden
        strokeWidth={1.75}
        className={cn(
          "transition-transform duration-200 ease-out motion-reduce:transition-none",
          open && "rotate-180",
        )}
      />
    </DeskButton>
  );
  const alwaysAllow =
    item.approval?.yes === true ? (
      <DeskControls className="w-full">
        {/* Disabled while Approve or Decline is on its way, so it cannot answer twice. */}
        <fieldset disabled={approvalPending} className="m-0 min-w-0 border-0 p-0">
          <NukoAlwaysAllowButton
            botRef={botRef}
            worker={item.approval.thread}
            approval={{
              requestId: item.approval.requestId,
              requestKind: item.approval.requestKind,
              detail: item.approval.detail,
              live: item.approval.live && connected,
            }}
            className="flex w-full min-w-0 flex-col items-start gap-1"
          />
        </fieldset>
      </DeskControls>
    ) : null;
  if (focus) return { open, toggle: null, panel: () => alwaysAllow };
  const panel = (extra: ReactNode) => (
    <div
      id={panelId}
      inert={!open}
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
        open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="text-sm leading-6 flex flex-col items-start gap-3 pt-4 text-muted-foreground">
          {title === null ? null : <p className="font-medium text-foreground">{title}</p>}
          {extra}
          {alwaysAllow}
          {rowOpen !== null && scopedThreadKey(rowOpen) === scopedThreadKey(exact) ? null : (
            <InlineButton
              tone="default"
              touchTarget="padded"
              onClick={() => onOpen(exact, item.bot)}
            >
              {opensBot
                ? gt({ context: "link: open the Bot's chat from a Desk card" })`Open chat`
                : gt({ context: "link: open the thread a Desk card is about" })`Open thread`}
            </InlineButton>
          )}
        </div>
      </div>
    </div>
  );
  return { open, toggle, panel };
}

/**
 * The meta line: who asks and when. The machine is quieter still: with a pointer it shows while
 * the card is hovered or holds focus.
 */
function DeskCardMeta(props: { item: Item; machine: string | undefined }) {
  const { bot } = props.item;
  const avatarPx = useDeskDensity() === "compact" ? 20 : 24;
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="flex shrink-0">
        <BotAvatar
          threadId={bot.id}
          choice={bot.botConfig?.avatar}
          state={isInformational(props.item) ? "idle" : "waiting"}
          size={avatarPx}
        />
      </span>
      <span className="text-xs text-muted-foreground tabular-nums min-w-0 truncate font-medium text-foreground">
        {bot.title}
      </span>
      {props.machine === undefined ? null : (
        <span className="text-xs text-muted-foreground tabular-nums min-w-0 truncate transition-opacity duration-150 ease-out pointer-fine:opacity-0 pointer-fine:group-hover/card:opacity-100 pointer-fine:group-focus-within/card:opacity-100 motion-reduce:transition-none">
          {props.machine}
        </span>
      )}
      <span className="text-xs text-muted-foreground tabular-nums ms-auto shrink-0">
        <RelativeTime timestamp={props.item.since} />
      </span>
    </div>
  );
}

function deskActionsOf(item: Item) {
  if (item.approval !== undefined && (item.approval.yes || item.approval.no)) return "approval";
  if (item.proposal !== undefined) return "proposal";
  if (item.kind === "question" && item.questionId !== undefined)
    return item.answerFailed === true ? "failed-answer" : "question";
  if (item.kind === "message") return "message";
  return "open-chat";
}

function rowOpens(item: Item): ScopedThreadRef | null {
  switch (deskActionsOf(item)) {
    case "message":
      return botRefOf(item);
    case "open-chat":
      return openChatTarget(item);
    default:
      return null;
  }
}

function DeskActions(props: ActionsProps & { approvalLoaded: boolean }) {
  const { approvalLoaded, ...actions } = props;
  switch (deskActionsOf(actions.item)) {
    case "approval":
      return <ApprovalActions {...actions} loaded={approvalLoaded} />;
    case "proposal":
      return <ProposalActions {...actions} />;
    case "failed-answer":
      return <FailedAnswerActions {...actions} />;
    case "question":
      return <QuestionActions {...actions} />;
    case "message":
      return <MessageActions {...actions} />;
    case "open-chat":
      return <OpenChatActions {...actions} />;
  }
}

/**
 * One thing on the Desk, showing the thing itself. After a decision the card folds into a
 * one-line confirmation, which stays until the decision leaves the queue.
 */
export function DeskCard(props: {
  /** The decision the card stands for (`deskDecisionKey`), shared by every surface. */
  decision: string;
  item: Item;
  machine: string | undefined;
  resolvedLabel: string | null;
  /** The confirmation is about to go: it fades out. */
  fading?: boolean;
  onResolved: (label: string) => void;
  onOpen: DeskOpenThread;
}) {
  const { item, pending: approval } = useApprovalRequest(props.item);
  // The question itself, read from the thread's pending requests as its chat's panel reads them.
  const question = useDeskQuestionRequests(item);
  return (
    <DeskDecisionContext value={props.decision}>
      <DeskCardBody {...props} item={item} approval={approval} question={question} />
    </DeskDecisionContext>
  );
}

function DeskCardBody(props: {
  item: Item;
  approval: ThreadPendingApproval | null;
  question: ReturnType<typeof useDeskQuestionRequests>;
  machine: string | undefined;
  resolvedLabel: string | null;
  fading?: boolean;
  onResolved: (label: string) => void;
  onOpen: DeskOpenThread;
}) {
  const { item, approval, question } = props;
  // Always allow waits while Approve or Decline is on its way, from any surface.
  const { busy: approvalPending } = useDeskDecision();
  const details = useDetails(
    item,
    props.onOpen,
    approvalPending,
    question === null ? rowOpens(item) : null,
  );
  const resolved = props.resolvedLabel !== null;
  const compact = useDeskDensity() === "compact";
  return (
    <li className="group/card relative" data-nuko-desk-card={item.kind}>
      <span
        aria-hidden
        className={cn(
          // A solid raised surface: its contrast never depends on what scrolls behind it.
          "pointer-events-none absolute inset-0 transition-opacity duration-200 ease-out motion-reduce:transition-none",
          NUKO_DECISION_CARD_SURFACE,
          resolved && "opacity-0",
        )}
      />
      <div className={cn("relative", compact ? "px-3 py-3" : "px-4 py-4 md:px-6 md:py-5")}>
        <div
          inert={resolved}
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
            resolved ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
          )}
        >
          <div className="min-h-0 overflow-hidden">
            <div className={cn("flex flex-col", compact ? "gap-3" : "gap-4")}>
              <DeskCardMeta item={item} machine={props.machine} />
              {question === null ? (
                <>
                  <DeskContent item={item} open={details.open} approval={approval} />
                  <DeskActions
                    item={item}
                    onResolved={props.onResolved}
                    onOpen={props.onOpen}
                    details={details}
                    approvalLoaded={approval !== null}
                  />
                </>
              ) : (
                <DeskPendingQuestion
                  // A new request starts over: no ticks or step carried from the one answered.
                  key={question.firstRequestId}
                  item={item}
                  thread={question.thread}
                  inputs={question.inputs}
                  details={details}
                  onResolved={props.onResolved}
                  onOpen={props.onOpen}
                />
              )}
            </div>
          </div>
        </div>
        <div
          role="status"
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
            resolved && props.fading !== true
              ? "grid-rows-[1fr] opacity-100"
              : "grid-rows-[0fr] opacity-0",
          )}
        >
          <div className="min-h-0 overflow-hidden">
            {resolved ? (
              <p className="text-xs text-muted-foreground tabular-nums flex items-center gap-2 text-foreground">
                <CheckIcon aria-hidden strokeWidth={1.75} className="size-4 shrink-0" />
                <span className="min-w-0 truncate">{props.resolvedLabel}</span>
              </p>
            ) : null}
          </div>
        </div>
      </div>
    </li>
  );
}

function DraftFocus(props: { item: Item; onResolved: (label: string) => void }) {
  const gt = useGT();
  const { bot, card } = props.item;
  const footer = use(DeskFooterContext);
  if (card?.draft === undefined) return null;
  return (
    <div className="flex flex-col gap-4">
      <NukoDraftCard
        environmentId={bot.environmentId}
        botThreadId={bot.id}
        questionId={card.questionId}
        question={card.question}
        draft={card.draft}
        onAnswered={(sent) =>
          props.onResolved(
            sent
              ? gt({
                  context: "receipt: the owner approved a Bot's draft to its recipient",
                })`Approved to send to ${{ to: card.draft?.to ?? "" }}`
              : gt({ context: "an email or message a Bot drafted was not sent" })`Discarded`,
          )
        }
      />
      <DeskControls className="flex flex-wrap items-center gap-1">{footer}</DeskControls>
    </div>
  );
}

export function DeskFocusCard(props: {
  decision: string;
  item: Item;
  onResolved: (label: string) => void;
  onOpen: DeskOpenThread;
  footer: ReactNode;
}) {
  const { item, pending } = useApprovalRequest(props.item);
  const question = useDeskQuestionRequests(item);
  return (
    <DeskDecisionContext value={props.decision}>
      <DeskDensityContext value="focus">
        <DeskFooterContext value={props.footer}>
          {item.card?.draft !== undefined && item.answerFailed !== true ? (
            <DraftFocus item={item} onResolved={props.onResolved} />
          ) : (
            <FocusBody {...props} item={item} approval={pending} question={question} />
          )}
        </DeskFooterContext>
      </DeskDensityContext>
    </DeskDecisionContext>
  );
}

function FocusBody(props: {
  item: Item;
  approval: ThreadPendingApproval | null;
  question: ReturnType<typeof useDeskQuestionRequests>;
  onResolved: (label: string) => void;
  onOpen: DeskOpenThread;
}) {
  const { item, approval, question } = props;
  const { busy } = useDeskDecision();
  const details = useDetails(item, props.onOpen, busy, null);
  return (
    <div className="flex flex-col gap-4" data-nuko-decision-body="">
      {question === null ? (
        <>
          <DeskContent item={item} open approval={approval} />
          <DeskActions
            item={item}
            onResolved={props.onResolved}
            onOpen={props.onOpen}
            details={details}
            approvalLoaded={approval !== null}
          />
        </>
      ) : (
        <DeskPendingQuestion
          key={question.firstRequestId}
          item={item}
          thread={question.thread}
          inputs={question.inputs}
          details={details}
          onResolved={props.onResolved}
          onOpen={props.onOpen}
        />
      )}
    </div>
  );
}
