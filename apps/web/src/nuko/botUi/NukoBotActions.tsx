import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  NukoBotChatEvent,
  NukoInstructionsProposal,
  NukoMemorySave,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowRightIcon,
  BookmarkIcon,
  CalendarClockIcon,
  type LucideIcon,
  MessageSquareIcon,
  LightbulbIcon,
} from "lucide-react";
import { use, useState, type ReactNode } from "react";

import { TimelineRowCtx } from "~/components/chat/timelineRowContext";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { type NukoBotAction, nukoBotActionOf } from "./botActions.logic";
import { nukoShowRoutine } from "./botPanelFocus";
import { botChatEnvironment } from "./state";

export { nukoBotActionOf };

/** One plain line: an icon, what the Bot did, and, when it has one, a click that opens it. */
function ActionLine(props: { icon: LucideIcon; children: ReactNode; onOpen?: () => void }) {
  const Icon = props.icon;
  const body = (
    <>
      <Icon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      <span className="min-w-0 truncate">{props.children}</span>
    </>
  );
  return props.onOpen === undefined ? (
    <div className="flex min-w-0 items-center gap-2 px-1 text-xs text-muted-foreground">{body}</div>
  ) : (
    <button
      type="button"
      onClick={props.onOpen}
      className="flex max-w-full min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-left text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {body}
    </button>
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
      ) : action === "waiting" ? (
        <T>
          Routine <Var>{title}</Var> waits for your OK
        </T>
      ) : (
        <T>
          Changed routine <Var>{title}</Var>
        </T>
      )}
    </ActionLine>
  );
}

function WorkerLine(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  title: string | null;
  onOpen: () => void;
}) {
  const worker = useQuietThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const title = worker?.title ?? props.title;
  return (
    <ActionLine icon={MessageSquareIcon} onOpen={props.onOpen}>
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

const ENGINE_NAMES = { hindsight: "Hindsight", honcho: "Honcho", graphiti: "Graphiti" } as const;

function memoryOutcome(save: NukoMemorySave, gt: ReturnType<typeof useGT>): string | null {
  if (save.status === "saved" && save.kept.length === 0) return null;
  if (save.status === "removed") return gt("Removed from memory.");
  const kept = save.kept
    .map(({ engine, reason }) => `${ENGINE_NAMES[engine]}: ${reason}`)
    .join(" ");
  return save.status === "partly_removed"
    ? gt("Removed from {removed}. Still saved: {kept}", {
        removed: save.removed.map((engine) => ENGINE_NAMES[engine]).join(", "),
        kept,
      })
    : gt("Not removed. {kept}", { kept });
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
  const outcome = save === undefined ? null : memoryOutcome(save, gt);
  const removed = save?.status === "removed";
  return (
    <div
      role="group"
      aria-label={gt("Saved to memory")}
      className="flex max-w-xl min-w-0 flex-col gap-1 rounded-lg border border-border/70 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <BookmarkIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">
          {props.event.memory === "shared" ? <T>Saved to shared memory</T> : <T>Saved to memory</T>}
        </span>
        {saveId === undefined || save === undefined || removed ? null : (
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
            {save.status === "saved" && save.kept.length === 0 ? (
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

/** Lines with keys that stay put when a line repeats: its text and how often it came before. */
function keyedLines(side: string, lines: ReadonlyArray<string>) {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const nth = (seen.get(line) ?? 0) + 1;
    seen.set(line, nth);
    return { key: `${side}:${nth}:${line}`, line };
  });
}

function ProposalStatus(props: { proposal: NukoInstructionsProposal }) {
  switch (props.proposal.status) {
    case "applied":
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
      input: { threadId: props.botThreadId, proposalId: props.event.proposalId, decision },
    }).finally(() => setBusy(false));
  };
  return (
    <div
      role="group"
      aria-label={gt("Suggestion from {name}", { name: props.botName })}
      className="flex max-w-xl min-w-0 flex-col gap-1.5 rounded-lg border border-border/70 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <LightbulbIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        <span className="min-w-0 flex-1 font-medium text-foreground/90">
          <T>
            Suggestion from <Var>{props.botName}</Var>
          </T>
        </span>
      </div>
      {props.event.reason === "" ? null : (
        <p className="text-foreground/90">{props.event.reason}</p>
      )}
      {proposal === undefined ? null : (
        // Every line Update would write, scrolled when long, so nothing applies unread.
        <ul
          aria-label={gt("Changes to its instructions")}
          className="m-0 max-h-72 list-none overflow-y-auto p-0"
        >
          {keyedLines("removed", proposal.removed).map(({ key, line }) => (
            <li
              key={key}
              className="whitespace-pre-wrap break-words text-destructive-foreground line-through"
            >
              <span className="sr-only">{gt("Removed:")} </span>
              {line}
            </li>
          ))}
          {keyedLines("added", proposal.added).map(({ key, line }) => (
            <li key={key} className="whitespace-pre-wrap break-words text-success-foreground">
              <span className="sr-only">{gt("Added:")} </span>
              {line}
            </li>
          ))}
        </ul>
      )}
      {proposal?.clipped === true ? (
        <p className="text-2xs text-muted-foreground">
          <T>Shows the start of the change.</T>
        </p>
      ) : null}
      {proposal?.status === "open" ? (
        <div className="flex items-center gap-2 pt-0.5">
          <Button size="xs" disabled={!canOperate || busy} onClick={() => answer("update")}>
            <T context="apply a suggested change to a Bot's instructions">Update</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={!canOperate || busy}
            onClick={() => answer("dismiss")}
          >
            <T>Not now</T>
          </Button>
        </div>
      ) : proposal === undefined ? null : (
        <p className="text-2xs text-muted-foreground">
          <ProposalStatus proposal={proposal} />
        </p>
      )}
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
      return (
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
        <ActionLine icon={BookmarkIcon}>
          {action.memory === "shared" ? (
            <T>
              Saved to shared memory: <Var>{action.text}</Var>
            </T>
          ) : (
            <T>
              Saved to memory: <Var>{action.text}</Var>
            </T>
          )}
        </ActionLine>
      ) : (
        <MemoryCard environmentId={environmentId} botThreadId={bot.threadId} event={action} />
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
  }
}
