import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isProactiveProposalOutcomeUnknown,
  isUnknownProactiveProposalCommandOutcome,
  proactiveProposalCardKey,
  setProactiveProposalCardState,
} from "@t3tools/client-runtime/nuko/bot-chat";
import { AsyncResult } from "effect/reactivity";
import type {
  EnvironmentId,
  NukoBotChatEvent,
  NukoInstructionsProposal,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import {
  type NukoMemoryOutcome,
  nukoKeyedLines,
  nukoMemorySaveView,
} from "@t3tools/shared/nuko/chatCards";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowRightIcon,
  BookmarkIcon,
  CalendarClockIcon,
  type LucideIcon,
  MessageSquareIcon,
  LightbulbIcon,
} from "lucide-react";
import { use, useContext, useState, type ReactNode } from "react";

import { TimelineRowCtx, type TimelineRow } from "~/components/chat/timelineRowContext";
import { useScheduledTaskTitle } from "~/components/chat/TimelineUserMessageRow";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  type NukoBotAction,
  nukoBotActionOf,
  type NukoWorkerLineState,
  nukoWorkerLineState,
} from "./botActions.logic";
import { RoutineApprovalCard } from "../routines/RoutineApprovalCard";
import { NukoAutoApprovedLine } from "../approvalRules/NukoApprovalRuleActions";
import { NukoDecisionCard, NukoDecisionEvidence, NukoDecisionResolved } from "./NukoDecisionCard";
import { NukoQuestionCard } from "./NukoQuestionCard";
import { nukoShowRoutine } from "./botPanelFocus";
import { botChatEnvironment } from "./state";

export { nukoBotActionOf };

/** One plain line: an icon, what the Bot did, and, when it has one, a click that opens it. */
function ActionLine(props: {
  icon: LucideIcon;
  children: ReactNode;
  onOpen?: () => void;
  /** A short state after the text, kept visible when the text truncates. */
  end?: ReactNode;
}) {
  const Icon = props.icon;
  const body = (
    <>
      <Icon aria-hidden strokeWidth={1.75} className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{props.children}</span>
      {props.end}
    </>
  );
  return props.onOpen === undefined ? (
    <div className="flex min-w-0 items-center gap-2 px-1.5 text-sm text-(--nk-ink-2)">{body}</div>
  ) : (
    <button
      type="button"
      onClick={props.onOpen}
      className="flex max-w-full min-w-0 items-center gap-2 rounded-xs px-1.5 py-0.5 text-left text-sm text-(--nk-ink-2) outline-none hover:bg-(--nk-hover) hover:text-(--nk-ink) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--nk-accent)"
    >
      {body}
    </button>
  );
}

/** A memory save from a turn Julio did not start: one line that opens to the whole text. */
function MemoryLine(props: { text: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const line = (
    <button
      type="button"
      aria-expanded={open}
      onClick={() => setOpen((value) => !value)}
      className="flex max-w-full min-w-0 items-start gap-2 rounded-xs px-1 py-0.5 text-left text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <BookmarkIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-icon-muted" />
      <span className={cn("min-w-0", open ? "whitespace-pre-line" : "truncate")}>
        {props.children}
      </span>
    </button>
  );
  if (open) return line;
  return (
    <Tooltip>
      <TooltipTrigger render={line} />
      <TooltipPopup side="top" className="max-w-md whitespace-pre-line">
        {props.text}
      </TooltipPopup>
    </Tooltip>
  );
}

function RoutineLine(props: {
  event: Extract<NukoBotChatEvent, { kind: "routine" }>;
  onOpen: () => void;
}) {
  const { action, title } = props.event;
  return (
    <ActionLine icon={CalendarClockIcon} onOpen={props.onOpen}>
      {action === "created" ? (
        <T>
          Created routine <Var>{title}</Var>
        </T>
      ) : action === "paused" ? (
        <T>
          Paused routine <Var>{title}</Var>
        </T>
      ) : action === "resumed" ? (
        <T>
          Resumed routine <Var>{title}</Var>
        </T>
      ) : (
        <T>
          Changed routine <Var>{title}</Var>
        </T>
      )}
    </ActionLine>
  );
}

/** The worker's state at the end of its line, once it has one worth saying. */
function WorkerLineState(props: { state: NukoWorkerLineState | null }) {
  switch (props.state) {
    case null:
    case "working":
      return null;
    case "needs-you":
      return (
        <span className="shrink-0 text-warning-foreground">
          <T>needs you</T>
        </span>
      );
    case "finished":
      return (
        <span className="shrink-0 text-muted-foreground/80">
          <T context="a worker thread's run ended">finished</T>
        </span>
      );
    case "failed":
      return (
        <span className="shrink-0 text-destructive-foreground">
          <T context="a worker thread's run ended with an error">failed</T>
        </span>
      );
    case "stopped":
      return (
        <span className="shrink-0 text-muted-foreground/80">
          <T context="a worker thread was stopped before it finished">stopped</T>
        </span>
      );
  }
}

function WorkerLine(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  title: string | null;
  onOpen: () => void;
}) {
  const worker = useQuietThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const title = worker?.title ?? props.title;
  const state = nukoWorkerLineState(worker);
  return (
    <ActionLine
      icon={MessageSquareIcon}
      onOpen={props.onOpen}
      end={<WorkerLineState state={state} />}
    >
      {title === null ? (
        <T>Started a worker</T>
      ) : (
        <T>
          Started a worker: <Var>{title}</Var>
        </T>
      )}
    </ActionLine>
  );
}

function useBotChatState(environmentId: EnvironmentId, threadId: ThreadId) {
  const m = useMessages();
  return useEnvironmentQuery(botChatEnvironment.live({ environmentId, input: { threadId } }), m)
    .data;
}

function memoryOutcome(outcome: NukoMemoryOutcome, gt: ReturnType<typeof useGT>): string {
  switch (outcome.kind) {
    case "removed":
      return gt`Removed from memory.`;
    case "partly_removed":
      return gt`Removed from ${{ removed: outcome.removed }}. Still saved: ${{ kept: outcome.kept }}`;
    case "not_removed":
      return gt`Not removed. ${{ kept: outcome.kept }}`;
  }
}

/** "Saved to memory" with the text, and Undo when Julio started the turn. */
function MemoryCard(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  event: Extract<NukoBotChatEvent, { kind: "memory" }>;
}) {
  const gt = useGT();
  const { saveId } = props.event;
  const state = useBotChatState(props.environmentId, props.botThreadId);
  const undo = useAtomCommand(botChatEnvironment.undoMemory, { label: "memory undo" });
  const canOperate = useAtomValue(
    botChatEnvironment.undoMemory.permissionAtom(props.environmentId),
  );
  const [busy, setBusy] = useState(false);
  const save = saveId === undefined ? undefined : state?.saves.find((s) => s.saveId === saveId);
  const view = nukoMemorySaveView(save);
  const outcome = view.outcome === null ? null : memoryOutcome(view.outcome, gt);
  const removed = save?.status === "removed";
  return (
    <div
      role="group"
      aria-label={gt`Saved to memory`}
      className="flex max-w-xl min-w-0 flex-col gap-1 rounded-none border border-border/70 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <BookmarkIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">
          {props.event.memory === "shared" ? <T>Saved to shared memory</T> : <T>Saved to memory</T>}
        </span>
        {saveId === undefined || view.button === null ? null : (
          <Button
            size="xs"
            variant="ghost"
            disabled={!canOperate || busy}
            onClick={() => {
              setBusy(true);
              void undo({
                environmentId: props.environmentId,
                input: { threadId: props.botThreadId, saveId },
              }).finally(() => setBusy(false));
            }}
          >
            {view.button === "undo" ? (
              <T>Undo</T>
            ) : (
              <T context="undo a memory save again">Try again</T>
            )}
          </Button>
        )}
      </div>
      <p
        className={cn(
          "line-clamp-4 whitespace-pre-line text-foreground/80",
          removed && "text-muted-foreground line-through",
        )}
      >
        {props.event.text}
      </p>
      {outcome === null ? null : <p className="text-2xs text-muted-foreground">{outcome}</p>}
    </div>
  );
}

function ProposalStatus(props: { proposal: NukoInstructionsProposal }) {
  switch (props.proposal.status) {
    case "applied":
      if (props.proposal.target === "voice") {
        return <T>Updated. Every Bot writes this way now.</T>;
      }
      if (props.proposal.shared?.saved === true && props.proposal.shared.note !== undefined) {
        return (
          <T>
            Updated. Shared memory for every Bot: <Var>{props.proposal.shared.note}</Var>
          </T>
        );
      }
      if (props.proposal.shared?.saved === true) {
        return <T>Updated, and saved to shared memory for every Bot.</T>;
      }
      if (props.proposal.shared?.saved === false) {
        return (
          <T>
            Updated. Not saved to shared memory: <Var>{props.proposal.shared.note ?? ""}</Var>
          </T>
        );
      }
      return <T>Updated. These are its instructions now.</T>;
    case "dismissed":
      return <T>Not now. Its instructions stay as they are.</T>;
    case "outdated":
      return <T>No longer applies: its instructions changed after this was suggested.</T>;
    case "open":
      return null;
  }
}

/** A change the Bot suggests to its own instructions, with Update and Not now. */
function ProposalCard(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  botName: string;
  event: Extract<NukoBotChatEvent, { kind: "instructions" }>;
}) {
  const gt = useGT();
  const state = useBotChatState(props.environmentId, props.botThreadId);
  const decide = useAtomCommand(botChatEnvironment.decideProposal, { label: "proposal decide" });
  const canOperate = useAtomValue(
    botChatEnvironment.decideProposal.permissionAtom(props.environmentId),
  );
  const [busy, setBusy] = useState(false);
  const proposal = state?.proposals.find((p) => p.proposalId === props.event.proposalId);
  const answer = (decision: "update" | "dismiss") => {
    setBusy(true);
    void decide({
      environmentId: props.environmentId,
      input: {
        threadId: props.botThreadId,
        proposalId: props.event.proposalId,
        decision,
        // The card shows that Update also saves the rule to shared memory.
        ...(props.event.forAllBots === true ? { sharedMemory: true } : {}),
      },
    }).finally(() => setBusy(false));
  };
  const label = gt`Suggestion from ${{ name: props.botName }}`;
  if (proposal !== undefined && proposal.status !== "open") {
    return (
      <NukoDecisionResolved
        aria-label={label}
        closed={proposal.status !== "applied"}
        text={<ProposalStatus proposal={proposal} />}
      />
    );
  }
  const added = proposal?.added.length ?? 0;
  const removed = proposal?.removed.length ?? 0;
  return (
    <NukoDecisionCard
      aria-label={label}
      icon={LightbulbIcon}
      kind={<T context="label on a Bot's card that suggests a change">Suggestion</T>}
      ask={props.event.reason === "" ? <T>Change its instructions</T> : props.event.reason}
      context={
        props.event.target === "voice" ? (
          <T>A change to your voice profile, which every Bot follows when it writes for you.</T>
        ) : props.event.forAllBots === true ? (
          <T>A rule for every Bot: Update also saves it to shared memory.</T>
        ) : proposal === undefined ? undefined : (
          gt({
            context:
              "a suggested change to a Bot's instructions: how many lines it adds and removes",
          })`Lines added: ${{ added }}. Removed: ${{ removed }}.`
        )
      }
      actions={
        proposal?.status === "open" ? (
          <>
            <Button size="sm" disabled={!canOperate || busy} onClick={() => answer("update")}>
              <T context="apply a suggested change to a Bot's instructions">Update</T>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={!canOperate || busy}
              onClick={() => answer("dismiss")}
            >
              <T>Not now</T>
            </Button>
          </>
        ) : undefined
      }
      details={
        proposal === undefined && props.event.corrections === undefined ? undefined : (
          <div className="flex flex-col gap-2 text-sm">
            {props.event.corrections === undefined ? null : (
              <div className="flex flex-col gap-1">
                <p className="nk-meta">
                  <T>What you said each time:</T>
                </p>
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {nukoKeyedLines("said", props.event.corrections).map(({ key, line }) => (
                    <li key={key} className="whitespace-pre-wrap break-words text-(--nk-ink)">
                      “{line}”
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {proposal === undefined ? null : (
              // Every line Update would write, scrolled when long, so nothing applies unread.
              <NukoDecisionEvidence>
                <ul
                  aria-label={gt`Changes to its instructions`}
                  className="m-0 max-h-72 list-none overflow-y-auto p-0"
                >
                  {nukoKeyedLines("removed", proposal.removed).map(({ key, line }) => (
                    <li
                      key={key}
                      className="whitespace-pre-wrap break-words text-destructive-foreground line-through"
                    >
                      <span className="sr-only">{gt`Removed:`} </span>
                      {line}
                    </li>
                  ))}
                  {nukoKeyedLines("added", proposal.added).map(({ key, line }) => (
                    <li
                      key={key}
                      className="whitespace-pre-wrap break-words text-success-foreground"
                    >
                      <span className="sr-only">{gt`Added:`} </span>
                      {line}
                    </li>
                  ))}
                </ul>
              </NukoDecisionEvidence>
            )}
            {proposal?.clipped === true ? (
              <p className="nk-meta">
                <T>Shows the start of the change.</T>
              </p>
            ) : null}
          </div>
        )
      }
      notice={
        proposal?.removes === undefined ? undefined : (
          <span className="font-medium text-destructive-foreground">
            <T>
              Removes <Var>{proposal.removes.lines}</Var> of <Var>{proposal.removes.of}</Var> lines
              of its instructions.
            </T>
          </span>
        )
      }
    />
  );
}

/** A proactive suggestion the Bot queued for Julio, with Accept and Dismiss. */
function ProactiveProposalCard(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  botName: string;
  event: Extract<NukoBotChatEvent, { kind: "proactive_proposal" }>;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const listAtom = botChatEnvironment.listProactiveProposals({
    environmentId: props.environmentId,
    input: { threadId: props.botThreadId, includeDecided: true },
  });
  const query = useEnvironmentQuery(listAtom, m);
  const cardStates = useAtomValue(botChatEnvironment.proactiveProposalCardStates);
  const cardKey = proactiveProposalCardKey(props.environmentId, props.event.proposalId);
  const cardState = cardStates.get(cardKey);
  const decide = useAtomCommand(botChatEnvironment.decideProactiveProposal, {
    label: "proactive proposal decide",
  });
  const canOperate = useAtomValue(
    botChatEnvironment.decideProactiveProposal.permissionAtom(props.environmentId),
  );
  const busy = cardState?.kind === "in_flight";
  const pageProposal = query.data?.proposals.find((p) => p.proposalId === props.event.proposalId);
  const lookupQuery = useEnvironmentQuery(
    pageProposal === undefined && query.data?.truncated === true
      ? botChatEnvironment.getProactiveProposal({
          environmentId: props.environmentId,
          input: { threadId: props.botThreadId, proposalId: props.event.proposalId },
        })
      : null,
    m,
  );
  const proposal = pageProposal ?? lookupQuery.data?.proposal ?? undefined;
  const state = cardState?.kind === "settled" ? cardState.state : proposal?.state;
  const outcomeUnknown = isProactiveProposalOutcomeUnknown(cardState, query.data);
  const resolvedMissing =
    proposal === undefined &&
    ((query.data != null && !query.data.truncated) ||
      (query.data?.truncated === true &&
        lookupQuery.data != null &&
        lookupQuery.data.proposal === null));
  const answer = (decision: "accept" | "dismiss") => {
    const current = registry.get(botChatEnvironment.proactiveProposalCardStates).get(cardKey);
    if (current?.kind === "in_flight" || current?.kind === "settled") return;
    setProactiveProposalCardState(
      registry,
      botChatEnvironment.proactiveProposalCardStates,
      cardKey,
      {
        kind: "in_flight",
        decision,
      },
    );
    void decide({
      environmentId: props.environmentId,
      input: {
        threadId: props.botThreadId,
        proposalId: props.event.proposalId,
        decision,
      },
    }).then(
      (result) => {
        if (result._tag === "Success") {
          setProactiveProposalCardState(
            registry,
            botChatEnvironment.proactiveProposalCardStates,
            cardKey,
            { kind: "settled", state: result.value.state },
          );
        } else if (isUnknownProactiveProposalCommandOutcome(result)) {
          const seenAtFailure = AsyncResult.getOrElse(registry.get(listAtom), () => null);
          const alreadySettled = seenAtFailure?.proposals.some(
            (row) => row.proposalId === props.event.proposalId && row.state !== "pending",
          );
          setProactiveProposalCardState(
            registry,
            botChatEnvironment.proactiveProposalCardStates,
            cardKey,
            alreadySettled ? null : { kind: "unknown", seen: seenAtFailure },
          );
          if (!alreadySettled) query.refresh();
        } else {
          setProactiveProposalCardState(
            registry,
            botChatEnvironment.proactiveProposalCardStates,
            cardKey,
            null,
          );
          query.refresh();
        }
      },
      () => {
        setProactiveProposalCardState(
          registry,
          botChatEnvironment.proactiveProposalCardStates,
          cardKey,
          null,
        );
      },
    );
  };
  const label = gt`Suggestion from ${{ name: props.botName }}`;
  if (state === "accepted" || state === "dismissed" || state === "withdrawn" || resolvedMissing) {
    return (
      <NukoDecisionResolved
        aria-label={label}
        closed={state !== "accepted"}
        text={
          state === "accepted" ? (
            gt({
              context: "a Bot's proactive suggestion the user accepted",
            })`You accepted: ${{ title: props.event.title }}`
          ) : state === "dismissed" ? (
            <T>Dismissed. This suggestion will not be proposed again.</T>
          ) : (
            <T>Withdrawn.</T>
          )
        }
      />
    );
  }
  return (
    <NukoDecisionCard
      aria-label={label}
      icon={LightbulbIcon}
      kind={<T context="label on a Bot's card that suggests a change">Suggestion</T>}
      ask={props.event.title}
      details={
        props.event.rationale === "" ? undefined : (
          <p className="text-sm whitespace-pre-line text-(--nk-ink-2)">{props.event.rationale}</p>
        )
      }
      notice={
        outcomeUnknown ? (
          <span role="alert">
            <T>
              That did not go through, or its result is unknown. It shows here once Nuko answers
              again.
            </T>
          </span>
        ) : undefined
      }
      actions={
        state === "pending" && !outcomeUnknown ? (
          <>
            <Button size="sm" disabled={!canOperate || busy} onClick={() => answer("accept")}>
              <T context="accept a Bot's proactive proposal">Accept</T>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={!canOperate || busy}
              onClick={() => answer("dismiss")}
            >
              <T context="permanently dismiss a Bot's proactive proposal">Dismiss</T>
            </Button>
          </>
        ) : undefined
      }
    >
      <p className="text-sm whitespace-pre-line text-(--nk-ink)">{props.event.proposedAction}</p>
    </NukoDecisionCard>
  );
}

/**
 * Live pending proactive proposals for a Bot, rendered in the Bot panel so pending suggestions
 * remain decidable even if a `t3_bot_propose` tool result was lost before reaching the chat timeline.
 */
export function NukoPendingProactiveProposals(props: {
  environmentId: EnvironmentId;
  botThreadId: ThreadId;
  botName: string;
}) {
  const m = useMessages();
  const query = useEnvironmentQuery(
    botChatEnvironment.listProactiveProposals({
      environmentId: props.environmentId,
      input: { threadId: props.botThreadId, includeDecided: false },
    }),
    m,
  );
  const pending = (query.data?.proposals ?? []).filter((row) => row.state === "pending");
  if (pending.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 px-2.5 pt-2">
      {pending.map((row) => (
        <ProactiveProposalCard
          key={row.proposalId}
          environmentId={props.environmentId}
          botThreadId={props.botThreadId}
          botName={props.botName}
          event={{
            kind: "proactive_proposal",
            proposalId: row.proposalId,
            dedupKey: row.dedupKey,
            title: row.title,
            rationale: row.rationale,
            proposedAction: row.proposedAction,
          }}
        />
      ))}
    </div>
  );
}

/** A line in a Bot's chat for something it did, opening what it made or reached. */
export function NukoBotActionTimelineRow(props: { item: OrchestrationV2TurnItem }) {
  const ctx = use(TimelineRowCtx);
  const environmentId = ctx.activeThreadEnvironmentId;
  const bot = ctx.bot;
  const action: NukoBotAction | null = nukoBotActionOf(props.item);
  if (bot === null || action === null) return null;
  switch (action.kind) {
    case "routine":
      return action.action === "waiting" ? (
        <RoutineApprovalCard
          environmentId={environmentId}
          botName={bot.name}
          event={action}
          onOpen={() =>
            nukoShowRoutine(scopeThreadRef(environmentId, bot.threadId), action.routineId)
          }
        />
      ) : (
        <RoutineLine
          event={action}
          onOpen={() =>
            nukoShowRoutine(scopeThreadRef(environmentId, bot.threadId), action.routineId)
          }
        />
      );
    case "handoff":
      return (
        <ActionLine icon={ArrowRightIcon} onOpen={() => ctx.onOpenThread(action.threadId)}>
          <T>
            Asked <Var>{action.name}</Var>: <Var>{action.text}</Var>
          </T>
        </ActionLine>
      );
    case "worker":
      return (
        <WorkerLine
          environmentId={environmentId}
          threadId={action.threadId}
          title={action.title}
          onOpen={() => ctx.onOpenThread(action.threadId)}
        />
      );
    case "memory":
      return action.saveId === undefined ? (
        <MemoryLine text={action.text}>
          {action.memory === "shared" ? (
            <T>
              Saved to shared memory: <Var>{action.text}</Var>
            </T>
          ) : (
            <T>
              Saved to memory: <Var>{action.text}</Var>
            </T>
          )}
        </MemoryLine>
      ) : (
        <MemoryCard environmentId={environmentId} botThreadId={bot.threadId} event={action} />
      );
    case "question":
      return (
        <NukoQuestionCard environmentId={environmentId} botThreadId={bot.threadId} event={action} />
      );
    case "instructions":
      return (
        <ProposalCard
          environmentId={environmentId}
          botThreadId={bot.threadId}
          botName={bot.name}
          event={action}
        />
      );
    case "approval_rule":
      return (
        <div className="flex flex-col gap-0.5">
          {action.approvals.map((approved) => (
            <NukoAutoApprovedLine
              key={`${approved.threadId}:${approved.ruleId}`}
              botRef={scopeThreadRef(environmentId, bot.threadId)}
              title={approved.title}
              ruleId={approved.ruleId}
              onOpenWorker={() => ctx.onOpenThread(approved.threadId)}
            />
          ))}
        </div>
      );
    case "proactive_proposal":
      return (
        <ProactiveProposalCard
          environmentId={environmentId}
          botThreadId={bot.threadId}
          botName={bot.name}
          event={action}
        />
      );
  }
}

/** One line for a routine that ran, once or several times in a row; it opens the routine. */
export function NukoRoutineRunTimelineRow(props: {
  row: Extract<TimelineRow, { kind: "nuko-routine-run" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const title = useScheduledTaskTitle(ctx.activeThreadEnvironmentId, props.row.taskId);
  const bot = ctx.bot;
  const time = new Date(props.row.lastRunAt).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  const name = title ?? gt({ context: "a routine whose name is not loaded" })`a routine`;
  return (
    <ActionLine
      icon={CalendarClockIcon}
      {...(bot === null
        ? {}
        : {
            onOpen: () =>
              nukoShowRoutine(
                scopeThreadRef(ctx.activeThreadEnvironmentId, bot.threadId),
                props.row.taskId,
              ),
          })}
      end={
        <time
          dateTime={props.row.lastRunAt}
          className="shrink-0 tabular-nums text-muted-foreground/70"
        >
          {time}
        </time>
      }
    >
      {props.row.runs === 1 ? (
        <T>
          Ran <Var>{name}</Var>
        </T>
      ) : (
        gt({
          context: "a Bot's routine ran several times in a row",
        })`Ran ${{ name }} ${{ count: props.row.runs }} times`
      )}
    </ActionLine>
  );
}
