import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { clearNukoAnswerChoice } from "@t3tools/client-runtime/nuko/composer-typing";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  type NukoBotQuestionAnswer,
  type ProviderApprovalDecision,
  type ScopedThreadRef,
  nukoApprovalOffers,
  nukoQuestionOptions,
} from "@t3tools/contracts";
import { nukoQuestionTicks } from "@t3tools/shared/nuko/chatCards";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { part, plural, T, useGT, Var } from "gt-react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { ApprovalText } from "~/components/chat/ApprovalText";
import { RelativeTime } from "~/components/RelativeTime";
import { Button, InlineButton } from "~/components/ui/button";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import {
  NukoAlwaysAllowButton,
  useNukoWorkerBot,
} from "~/nuko/approvalRules/NukoApprovalRuleActions";
import { botChatEnvironment } from "~/nuko/botUi/state";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { environmentThreadDetails, threadEnvironment, useEnvironmentThread } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { type DeskItem, deskPendingApproval, deskPreviewMessage } from "./desk.logic";

const CLIENT = isElectron ? "desktop" : "web";

type Item = DeskItem<EnvironmentThreadShell>;

/** Opens a thread from the Desk, through the Bot's machine when this client is not connected. */
export type DeskOpenThread = (thread: ScopedThreadRef, bot: EnvironmentThreadShell) => void;

/** Sets the accent and the square 2px control corner on the shared Button for everything inside. */
function DeskControls(props: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "[--control-radius:2px] [--primary-foreground:var(--nk-accent-ink)] [--primary:var(--nk-accent)]",
        props.className,
      )}
    >
      {props.children}
    </div>
  );
}

/** Text that shows its first lines until Details opens it in place. */
function Clamp(props: { open: boolean; lines: 2 | 3; className?: string; children: ReactNode }) {
  return (
    <div
      className={cn(
        "break-words whitespace-pre-line",
        !props.open && (props.lines === 2 ? "line-clamp-2" : "line-clamp-3"),
        props.className,
      )}
    >
      {props.children}
    </div>
  );
}

const botRefOf = (item: Item) => scopeThreadRef(item.bot.environmentId, item.bot.id);

/** The exact thread the item is about, for the link under Details. */
function exactThread(item: Item): ScopedThreadRef {
  return (
    item.approval?.thread ??
    item.work?.thread ??
    item.openWork?.thread ??
    (item.worker === null
      ? botRefOf(item)
      : scopeThreadRef(item.worker.environmentId, item.worker.id))
  );
}

const NO_REQUESTS_ATOM = Atom.make(null).pipe(Atom.withLabel("web-desk-no-pending-requests"));

/**
 * An approval item with the request it stands for, read from the thread's pending requests as its
 * chat reads them, so the card shows the command or file and answers it. Unchanged when the
 * request has not loaded or the item is not an approval.
 */
function useApprovalRequest(item: Item): Item {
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
  if (thread === null || requests === null) return item;
  // Only the exact request the item names: a thread may hold several.
  const pending = deskPendingApproval(item, requests.approvals);
  if (pending === null) return item;
  return {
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
  };
}

/** A message, finished work: news, which gets no accent. */
const isInformational = (item: Item) => item.kind === "message" || item.kind === "unreported";

/** The headline for items whose content is a short statement rather than text from the Bot. */
function useStatement(item: Item): string {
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
    case "unreported":
      return gt`${{ title: item.openWork?.title ?? "" }} finished, not reported`;
    case "tools":
      return gt`${plural({ count: item.toolsCount ?? 1 }, { one: part`A skill or tool needs you`, other: part`${{ count: item.toolsCount ?? 1 }} skills or tools need you` })}`;
    case "work":
      return gt`${{ title: item.work?.title ?? "" }} waits for your input`;
    case "message":
      return gt`Sent you a message`;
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
function DeskContent(props: { item: Item; open: boolean }) {
  const { item, open } = props;
  const statement = useStatement(item);
  const fullMessage = useLatestBotMessage(item, open && item.kind === "message");
  const draft = item.card?.draft;
  if (item.proposal !== undefined) {
    const { proposal } = item;
    return (
      <div className="flex flex-col gap-2">
        <Clamp open={open} lines={3} className="nk-heading">
          {proposal.reason}
        </Clamp>
        {proposal.added.length === 0 ? null : (
          <Clamp open={open} lines={3} className="nk-body text-(--nk-ink-2)">
            {proposal.added.join("\n")}
          </Clamp>
        )}
        {/* What Update reaches, next to the decision, as the chat card says it. */}
        {proposal.target === "voice" ? (
          <p className="nk-body font-medium">
            <T>A change to your voice profile, which every Bot follows when it writes for you.</T>
          </p>
        ) : null}
        {proposal.forAllBots === true ? (
          <p className="nk-body font-medium">
            <T>A rule for every Bot: Update also saves it to shared memory.</T>
          </p>
        ) : null}
        {proposal.removes === undefined ? null : (
          <p className="nk-body font-medium">
            <T>
              Removes <Var>{proposal.removes.lines}</Var> of <Var>{proposal.removes.of}</Var> lines
              of its instructions.
            </T>
          </p>
        )}
      </div>
    );
  }
  if (item.suggestion !== undefined) {
    return (
      <div className="flex flex-col gap-2">
        <Clamp open={open} lines={2} className="nk-heading">
          {item.suggestion.title}
        </Clamp>
        <Clamp open={open} lines={3} className="nk-body text-(--nk-ink-2)">
          {item.suggestion.rationale}
        </Clamp>
        {/* What Accept does, next to the decision. */}
        <Clamp open={open} lines={3} className="nk-body">
          <T>
            It will: <Var>{item.suggestion.proposedAction}</Var>
          </T>
        </Clamp>
      </div>
    );
  }
  if (draft !== undefined) {
    return (
      <div className="flex flex-col gap-2">
        <Clamp open={open} lines={2} className="nk-heading">
          {statement}
        </Clamp>
        <div className="flex flex-col gap-1 border-s border-(--nk-glass-line) ps-3">
          <p className="nk-meta truncate">
            <T>
              To <Var>{draft.to}</Var>
            </T>
          </p>
          {draft.subject === undefined ? null : (
            <p className="nk-body font-medium">{draft.subject}</p>
          )}
          <Clamp open={open} lines={3} className="nk-body text-(--nk-ink-2)">
            {draft.body}
          </Clamp>
        </div>
      </div>
    );
  }
  if (item.kind === "message") {
    const preview = item.bot.botConfig?.messagePreview;
    return (
      <Clamp open={open} lines={3} className="nk-body">
        {open ? (fullMessage ?? preview ?? statement) : (preview ?? statement)}
      </Clamp>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <Clamp open={open} lines={3} className="nk-heading">
        {statement}
      </Clamp>
      {item.approval?.detail === undefined ? null : (
        <div className="rounded-xs bg-(--nk-hover) px-3 py-2">
          <ApprovalText text={item.approval.detail} className="text-sm text-(--nk-ink)" />
        </div>
      )}
    </div>
  );
}

interface DeskDetails {
  readonly open: boolean;
  readonly toggle: ReactNode;
  readonly panel: (extra: ReactNode) => ReactNode;
}

interface ActionsProps {
  item: Item;
  onResolved: (label: string) => void;
  onOpen: DeskOpenThread;
  details: DeskDetails;
}

/** One primary action, at most one quiet secondary, then Details and its folded evidence. */
function ActionRow(props: {
  primary: ReactNode;
  secondary?: ReactNode;
  details: DeskDetails;
  extra?: ReactNode;
}) {
  return (
    <div className="flex flex-col">
      <DeskControls className="flex flex-wrap items-center gap-2">
        {props.primary}
        {props.secondary ?? null}
        <span className="ms-auto">{props.details.toggle}</span>
      </DeskControls>
      {props.details.panel(props.extra ?? null)}
    </div>
  );
}

/**
 * Approve or decline the one request the Bot asked about, on the worker's own thread. Decline is
 * the primary action when the request offers no one-time accept.
 */
function ApprovalActions(props: ActionsProps & { onPendingChange: (pending: boolean) => void }) {
  const gt = useGT();
  const approval = props.item.approval!;
  const { thread, requestId } = approval;
  const connected = Option.isSome(usePreparedConnection(thread.environmentId));
  const canRespond =
    useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) &&
    connected &&
    approval.live;
  const respond = useAtomCommand(threadEnvironment.respondToApproval);
  const [busy, setBusy] = useState(false);
  const answer = async (decision: ProviderApprovalDecision) => {
    if (!canRespond || busy) return;
    setBusy(true);
    props.onPendingChange(true);
    const result = await respond({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId, decision },
    });
    setBusy(false);
    props.onPendingChange(false);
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
          <Button size="lg" disabled={!canRespond || busy} onClick={() => void answer("accept")}>
            <T>Approve</T>
          </Button>
        ) : (
          <Button size="lg" disabled={!canRespond || busy} onClick={() => void answer("decline")}>
            <T>Decline</T>
          </Button>
        )
      }
      secondary={
        approval.yes && approval.no ? (
          <Button
            size="lg"
            variant="ghost-muted"
            disabled={!canRespond || busy}
            onClick={() => void answer("decline")}
          >
            <T>Decline</T>
          </Button>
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
  const [busy, setBusy] = useState(false);
  const questionId = item.questionId;
  if (questionId === undefined) return null;
  return (
    <Button
      size="lg"
      variant="ghost-muted"
      disabled={!canDismiss || busy}
      onClick={() => {
        setBusy(true);
        void dismiss({
          environmentId: item.bot.environmentId,
          input: { threadId: item.bot.id, questionId },
        })
          .then((result) => {
            if (result._tag === "Success") {
              nukoQuestionTicks.clear(questionId);
              onResolved(gt({ context: "a card was removed from the Desk" })`Dismissed`);
            }
          })
          .finally(() => setBusy(false));
      }}
    >
      {gt({ context: "button: remove an item from the Desk" })`Dismiss`}
    </Button>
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
  const [busy, setBusy] = useState(false);
  const [ticked, setTicked] = useState<ReadonlyArray<number>>([]);
  const dismissButton = useDismissQuestion(props.item, props.onResolved);
  const botRef = botRefOf(props.item);
  const options = card === undefined ? [] : nukoQuestionOptions(card);
  const send = (picked: NukoBotQuestionAnswer) => {
    setBusy(true);
    void answer({
      environmentId: bot.environmentId,
      input: { threadId: bot.id, questionId, answer: picked, client: CLIENT },
    })
      .then((result) => {
        if (result._tag === "Success" && result.value.accepted) {
          nukoQuestionTicks.clear(questionId);
          clearNukoAnswerChoice(scopedThreadKey(botRef), questionId);
          props.onResolved(
            gt({ context: "a Bot's question was answered" })`Answered ${{ name: bot.title }}`,
          );
        }
      })
      .finally(() => setBusy(false));
  };
  const optionDetails = options.some((option) => option.detail !== undefined) ? (
    <ul className="flex flex-col gap-1">
      {options.map((option) => (
        <li key={option.label}>
          <span className="text-(--nk-ink)">{option.label}</span>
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
          <Button size="lg" onClick={() => props.onOpen(botRef, bot)}>
            {card?.draft === undefined ? <T>Answer</T> : <T>Review draft</T>}
          </Button>
        }
        secondary={dismissButton}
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
                size="lg-multiline"
                variant="outline"
                className="max-w-full"
                aria-pressed={ticked.includes(index)}
                disabled={!canAnswer || busy}
                onClick={() =>
                  setTicked(
                    ticked.includes(index)
                      ? ticked.filter((picked) => picked !== index)
                      : [...ticked, index].toSorted((left, right) => left - right),
                  )
                }
              >
                {ticked.includes(index) ? <CheckIcon aria-hidden strokeWidth={1.75} /> : null}
                {option.label}
              </Button>
            ))}
            <Button
              size="lg"
              disabled={!canAnswer || busy || ticked.length === 0}
              onClick={() => send({ options: ticked })}
            >
              <T>Send</T>
            </Button>
          </div>
        }
        secondary={dismissButton}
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
              size="lg-multiline"
              variant="outline"
              className="max-w-full"
              disabled={!canAnswer || busy}
              onClick={() => send({ option: index })}
            >
              {option.label}
            </Button>
          ))}
        </div>
      }
      secondary={dismissButton}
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
  const [busy, setBusy] = useState(false);
  const dismissButton = useDismissQuestion(props.item, props.onResolved);
  const questionId = props.item.questionId!;
  return (
    <ActionRow
      details={props.details}
      primary={
        <Button
          size="lg"
          disabled={!canAnswer || busy}
          onClick={() => {
            setBusy(true);
            void retry({
              environmentId: bot.environmentId,
              input: { threadId: bot.id, questionId },
            })
              .then((result) => {
                // The call can succeed while the answer still fails to arrive: keep the card then.
                if (
                  result._tag === "Success" &&
                  result.value.delivery !== null &&
                  result.value.delivery !== "failed"
                )
                  props.onResolved(
                    gt({ context: "an answer was sent to a Bot again" })`Sent again`,
                  );
              })
              .finally(() => setBusy(false));
          }}
        >
          <T>Send again</T>
        </Button>
      }
      secondary={dismissButton}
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
  const [busy, setBusy] = useState(false);
  const answer = (decision: "update" | "dismiss") => {
    setBusy(true);
    void decide({
      environmentId: bot.environmentId,
      input: {
        threadId: bot.id,
        proposalId: proposal.proposalId,
        decision,
        // The card says that Update also saves the rule to shared memory.
        ...(proposal.forAllBots === true ? { sharedMemory: true } : {}),
      },
    })
      .then((result) => {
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
      })
      .finally(() => setBusy(false));
  };
  const diff = (
    <div className="flex w-full flex-col gap-2">
      {proposal.removed.length === 0 ? null : (
        <div className="flex flex-col gap-1">
          <p className="nk-meta">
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
        <Button size="lg" disabled={!canDecide || busy} onClick={() => answer("update")}>
          <T>Update</T>
        </Button>
      }
      secondary={
        <Button
          size="lg"
          variant="ghost-muted"
          disabled={!canDecide || busy}
          onClick={() => answer("dismiss")}
        >
          <T>Not now</T>
        </Button>
      }
    />
  );
}

/** A suggestion the Bot queued: Accept or Dismiss, as its chat offers. */
function SuggestionActions(props: ActionsProps) {
  const gt = useGT();
  const { bot } = props.item;
  const suggestion = props.item.suggestion!;
  const decide = useAtomCommand(botChatEnvironment.decideProactiveProposal, {
    label: "proactive proposal decide",
  });
  const canDecide = useAtomValue(
    botChatEnvironment.decideProactiveProposal.permissionAtom(bot.environmentId),
  );
  const [busy, setBusy] = useState(false);
  const answer = (decision: "accept" | "dismiss") => {
    setBusy(true);
    void decide({
      environmentId: bot.environmentId,
      input: { threadId: bot.id, proposalId: suggestion.proposalId, decision },
    })
      .then((result) => {
        if (result._tag === "Success")
          props.onResolved(
            decision === "accept"
              ? gt({ context: "a Bot's suggestion was accepted" })`Accepted`
              : gt({ context: "a card was removed from the Desk" })`Dismissed`,
          );
      })
      .finally(() => setBusy(false));
  };
  return (
    <ActionRow
      details={props.details}
      primary={
        <Button size="lg" disabled={!canDecide || busy} onClick={() => answer("accept")}>
          <T>Accept</T>
        </Button>
      }
      secondary={
        <Button
          size="lg"
          variant="ghost-muted"
          disabled={!canDecide || busy}
          onClick={() => answer("dismiss")}
        >
          {gt({ context: "button: remove an item from the Desk" })`Dismiss`}
        </Button>
      }
    />
  );
}

/** Finished work the Bot never reported: news, so a quiet way to its chat and a Dismiss. */
function UnreportedActions(props: ActionsProps) {
  const gt = useGT();
  const { bot } = props.item;
  const dismiss = useAtomCommand(botChatEnvironment.dismissOpenWork, {
    label: "dismiss open work",
  });
  const canDismiss = useAtomValue(
    botChatEnvironment.dismissOpenWork.permissionAtom(bot.environmentId),
  );
  const [busy, setBusy] = useState(false);
  const itemId = props.item.openWork!.id;
  return (
    <ActionRow
      details={props.details}
      primary={
        <Button size="lg" variant="ghost" onClick={() => props.onOpen(botRefOf(props.item), bot)}>
          <T>Open chat</T>
        </Button>
      }
      secondary={
        <Button
          size="lg"
          variant="ghost-muted"
          disabled={!canDismiss || busy}
          onClick={() => {
            setBusy(true);
            void dismiss({
              environmentId: bot.environmentId,
              input: { threadId: bot.id, itemId },
            })
              .then((result) => {
                if (result._tag === "Success")
                  props.onResolved(gt({ context: "a card was removed from the Desk" })`Dismissed`);
              })
              .finally(() => setBusy(false));
          }}
        >
          {gt({ context: "button: remove an item from the Desk" })`Dismiss`}
        </Button>
      }
    />
  );
}

/** Everything answered in its chat: the card opens it, quietly when it is only news. */
function OpenChatActions(props: ActionsProps) {
  const { item } = props;
  const isQuestion = item.kind === "question";
  // A worker's approval opens the worker, where every choice the request offers is shown.
  const target =
    item.work?.thread ??
    item.approval?.thread ??
    (item.worker !== null && (item.kind === "approval" || isQuestion)
      ? scopeThreadRef(item.worker.environmentId, item.worker.id)
      : botRefOf(item));
  return (
    <ActionRow
      details={props.details}
      primary={
        <Button
          size="lg"
          // An approval whose request has not loaded is answered in its chat: no accent for that.
          variant={isInformational(item) || item.kind === "approval" ? "ghost" : "default"}
          onClick={() => props.onOpen(target, item.bot)}
        >
          {isQuestion ? <T>Answer</T> : <T>Open chat</T>}
        </Button>
      }
    />
  );
}

/** "Details": opens the card's text in full and the evidence under it, in place. */
function useDetails(item: Item, onOpen: DeskOpenThread, approvalPending: boolean): DeskDetails {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const exact = exactThread(item);
  const botRef = useNukoWorkerBot(item.approval?.thread ?? exact);
  const connected = Option.isSome(
    usePreparedConnection(item.approval?.thread.environmentId ?? item.bot.environmentId),
  );
  const opensBot = scopedThreadKey(exact) === scopedThreadKey(botRefOf(item));
  const title =
    item.worker?.title ?? item.work?.title ?? item.openWork?.title ?? item.routine?.title ?? null;
  const toggle = (
    <Button
      size="lg"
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
          "transition-transform duration-200 ease-(--nk-ease-out) motion-reduce:transition-none",
          open && "rotate-180",
        )}
      />
    </Button>
  );
  const panel = (extra: ReactNode) => (
    <div
      id={panelId}
      inert={!open}
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-220 ease-(--nk-ease-out) motion-reduce:transition-none",
        open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="nk-body flex flex-col items-start gap-3 pt-4 text-(--nk-ink-2)">
          {title === null ? null : <p className="font-medium text-(--nk-ink)">{title}</p>}
          {extra}
          {item.approval?.yes === true ? (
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
          ) : null}
          <InlineButton tone="default" touchTarget="padded" onClick={() => onOpen(exact, item.bot)}>
            {opensBot
              ? gt({ context: "link: open the Bot's chat from a Desk card" })`Open chat`
              : gt({ context: "link: open the thread a Desk card is about" })`Open thread`}
          </InlineButton>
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
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="flex shrink-0">
        <BotAvatar
          threadId={bot.id}
          choice={bot.botConfig?.avatar}
          state={isInformational(props.item) ? "idle" : "waiting"}
          size={24}
        />
      </span>
      <span className="nk-meta min-w-0 truncate font-medium text-(--nk-ink)">{bot.title}</span>
      {props.machine === undefined ? null : (
        <span className="nk-meta min-w-0 truncate transition-opacity duration-180 ease-(--nk-ease-out) pointer-fine:opacity-0 pointer-fine:group-hover/card:opacity-100 pointer-fine:group-focus-within/card:opacity-100 motion-reduce:transition-none">
          {props.machine}
        </span>
      )}
      <span className="nk-meta ms-auto shrink-0">
        <RelativeTime timestamp={props.item.since} />
      </span>
    </div>
  );
}

function DeskActions(props: ActionsProps & { onPendingChange: (pending: boolean) => void }) {
  const { item } = props;
  if (item.approval !== undefined && (item.approval.yes || item.approval.no))
    return <ApprovalActions {...props} />;
  if (item.proposal !== undefined) return <ProposalActions {...props} />;
  if (item.suggestion !== undefined) return <SuggestionActions {...props} />;
  if (item.kind === "question" && item.questionId !== undefined)
    return item.answerFailed === true ? (
      <FailedAnswerActions {...props} />
    ) : (
      <QuestionActions {...props} />
    );
  if (item.kind === "unreported" && item.openWork !== undefined)
    return <UnreportedActions {...props} />;
  return <OpenChatActions {...props} />;
}

/**
 * One thing on the Desk, showing the thing itself. After a decision the card folds into a
 * one-line confirmation, which stays until the decision leaves the queue.
 */
export function DeskCard(props: {
  item: Item;
  machine: string | undefined;
  resolvedLabel: string | null;
  /** The confirmation is about to go: it fades out. */
  fading?: boolean;
  onResolved: (label: string) => void;
  onOpen: DeskOpenThread;
}) {
  const item = useApprovalRequest(props.item);
  const [approvalPending, setApprovalPending] = useState(false);
  const details = useDetails(item, props.onOpen, approvalPending);
  const resolved = props.resolvedLabel !== null;
  return (
    <li className="group/card relative">
      <span
        aria-hidden
        className={cn(
          "nk-raised pointer-events-none absolute inset-0 rounded-none transition-opacity duration-220 ease-(--nk-ease-out) motion-reduce:transition-none",
          resolved && "opacity-0",
        )}
      />
      <div className="relative px-5 py-5 md:px-8 md:py-7">
        <div
          inert={resolved}
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-220 ease-(--nk-ease-out) motion-reduce:transition-none",
            resolved ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
          )}
        >
          <div className="min-h-0 overflow-hidden">
            <div className="flex flex-col gap-4">
              <DeskCardMeta item={item} machine={props.machine} />
              <DeskContent item={item} open={details.open} />
              <DeskActions
                item={item}
                onResolved={props.onResolved}
                onOpen={props.onOpen}
                details={details}
                onPendingChange={setApprovalPending}
              />
            </div>
          </div>
        </div>
        <div
          role="status"
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-220 ease-(--nk-ease-out) motion-reduce:transition-none",
            resolved && props.fading !== true
              ? "grid-rows-[1fr] opacity-100"
              : "grid-rows-[0fr] opacity-0",
          )}
        >
          <div className="min-h-0 overflow-hidden">
            {resolved ? (
              // Its card's glass fades out: on bare sky only primary ink keeps its contrast.
              <p className="nk-meta flex items-center gap-2 text-(--nk-ink)">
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
