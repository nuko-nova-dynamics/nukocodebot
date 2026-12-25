import type { EnvironmentThreadShell } from "../state/models.ts";
import { type GroupableThread, workerStatus } from "../state/threadGrouping.ts";
import {
  type WorkLogPresentationEntry,
  workEntryDisplayIndicatesToolFailure,
} from "../work-log/presentation.ts";
import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { type BotSystemActivityKind, isBotSetupPromptCandidate } from "@t3tools/contracts/bots";
import { nukoBotToolStatus, type NukoBotStatusIcon } from "@t3tools/shared/nuko/botToolStatus";
import { mSource, msg, part, plural, type M } from "gt-i18n";

export type { NukoBotStatusIcon };

/** A nongreeting Bot's setup is a server-written opening turn, never a client message,
 * an explicit steer, or a background Nuko/system housekeeping prompt. Old rows without
 * provenance keep the existing first-row fallback. */
export function nukoMaybeSetupPrompt(first: {
  readonly id?: string | undefined;
  readonly createdBy?: string | undefined;
  readonly creationSource?: string | undefined;
  readonly idleCompaction?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly inputIntent?: string | undefined;
}): boolean {
  return isBotSetupPromptCandidate(first);
}

/** Label shown above hidden background items when Bot developer view is turned on. */
export function nukoBotSystemActivityLabel(
  kind: BotSystemActivityKind,
  resolve: M = mSource,
): string {
  switch (kind) {
    case "pre-compact-flush":
      return resolve(msg("System activity · Pre-compaction flush"));
    case "idle-compact":
      return resolve(msg("System activity · Auto-compaction"));
    case "limit-resume":
      return resolve(msg("System activity · Auto-resume"));
    case "backup-continuation":
      return resolve(msg("System activity · Backup continuation"));
    case "setup-prompt":
      return resolve(msg("System activity · Setup prompt"));
    case "routine-prompt":
      return resolve(msg("System activity · Routine prompt"));
    case "system-message":
      return resolve(msg("System activity · System prompt"));
    case "system-reply":
      return resolve(msg("System activity · Background reply"));
    case "system-notification":
      return resolve(msg("System activity · System notification"));
    case "background-activity":
      return resolve(msg("System activity · Background activity"));
    case "compaction":
      return resolve(msg("System activity · Context compaction"));
  }
}

/** One thing a running Bot did, for the step list under its working line. */
export interface NukoBotStep {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly icon?: NukoBotStatusIcon;
  /** Raw tool identifier kept behind hover or expand. */
  readonly rawTool?: string;
  readonly state: "running" | "done" | "failed";
}

function asToolRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stepToolName(work: WorkLogPresentationEntry): string | undefined {
  const item = work.structuredPayload;
  if (item?.type === "dynamic_tool" && item.toolName) return item.toolName;
  const data = asToolRecord(work.toolData);
  if (typeof data?.server === "string" && typeof data.tool === "string") {
    return `${data.server}.${data.tool}`;
  }
  if (typeof data?.toolName === "string") return data.toolName;
  return undefined;
}

function stepToolInput(work: WorkLogPresentationEntry): unknown {
  const item = work.structuredPayload;
  if (item?.type === "dynamic_tool") return item.input;
  const data = asToolRecord(work.toolData);
  return data?.arguments ?? data?.input ?? data?.rawInput;
}

/**
 * A work entry of the Bot's running turn as a step: its tool calls and failures. Thoughts, wakes
 * and other notes are not steps. The caller leaves out the actions the chat draws as their own
 * lines.
 */
export function nukoBotStepOf(
  id: string,
  work: WorkLogPresentationEntry & { readonly sourceActivityKind?: string },
  resolve: M = mSource,
): NukoBotStep | null {
  // A provider failure projects as `info`; the chat shows the same entries as failures.
  const providerFailed =
    work.tone === "error" ||
    work.sourceActivityKind === "runtime.error" ||
    (work.itemType === "error" && work.toolLifecycleStatus === "failed");
  if (work.tone !== "tool" && !providerFailed) return null;
  // A command can complete with a nonzero exit, and a tool call with an error result.
  const failed =
    providerFailed ||
    work.toolLifecycleStatus === "failed" ||
    workEntryDisplayIndicatesToolFailure(work);
  const state: NukoBotStep["state"] = failed
    ? "failed"
    : work.toolLifecycleStatus === "inProgress"
      ? "running"
      : "done";
  const mapped = providerFailed
    ? null
    : nukoBotToolStatus(
        {
          itemType: work.itemType ?? work.structuredPayload?.type,
          toolName: stepToolName(work),
          input: stepToolInput(work),
          toolSurface: work.toolSurface,
          toolSourceKind: work.toolSource?.kind,
          toolTitle: work.toolTitle,
        },
        resolve,
      );
  if (mapped !== null) {
    return {
      id,
      label: mapped.phrase,
      icon: mapped.icon,
      ...(mapped.rawTool ? { rawTool: mapped.rawTool } : {}),
      state,
    };
  }
  const detail = (work.detail ?? work.command)?.trim();
  return {
    id,
    label: work.toolTitle ?? work.label,
    ...(detail ? { detail } : {}),
    state,
  };
}

/**
 * A Bot thread's entries in order, as far as picking its replies needs them: messages, and
 * `work` for anything else it did except thinking and plan updates.
 */
export type NukoBotReplyLine =
  | {
      readonly role: "user" | "assistant" | "system";
      readonly id: string;
      readonly runId: string | null;
      readonly text: string;
      /** How a user message entered its turn: a steer joins a running one. */
      readonly inputIntent?: string | undefined;
      readonly streaming?: boolean;
      /** The turn item's status; a reply a steer cut off is `interrupted`. */
      readonly status?: string | undefined;
      /** The provider's own label for an assistant message, when it gives one. */
      readonly phase?: string | undefined;
      /** `async`: an alert the provider sent mid-turn, apart from the turn's answer. */
      readonly delivery?: string | undefined;
    }
  | { readonly role: "work" };

/**
 * The Bot's replies: each turn's last message with text (`last`), and, in a turn a loaded chat
 * input started, completed text that the turn's next message directly follows (`answered`). A
 * tool call between them, or the provider calling it commentary, makes the text narration.
 */
export function nukoBotReplies(
  lines: Iterable<NukoBotReplyLine>,
  /** The user's or another agent's chat messages (`isBotChatMessage`). */
  chatInputIds: ReadonlySet<string>,
): { readonly last: ReadonlySet<string>; readonly answered: ReadonlySet<string> } {
  const lastByRun = new Map<string, string>();
  const answered = new Set<string>();
  // A wake or routine turn's text before a chat message joined it is private, and the clients
  // cannot place every join yet, so only turns a loaded chat message started have answers.
  const seenRunIds = new Set<string>();
  const chatStartedRunIds = new Set<string>();
  let answer: { readonly id: string; readonly runId: string | null } | null = null;
  for (const line of lines) {
    if (line.role === "work") {
      answer = null;
      continue;
    }
    if (line.runId !== null && !seenRunIds.has(line.runId)) {
      seenRunIds.add(line.runId);
      const steer = line.inputIntent === "steer" || line.inputIntent === "promoted_queued_to_steer";
      if (line.role === "user" && chatInputIds.has(line.id) && !steer) {
        chatStartedRunIds.add(line.runId);
      }
    }
    if (line.role === "assistant") {
      if (line.text.trim() === "") continue;
      lastByRun.set(line.runId ?? line.id, line.id);
      const finished =
        line.streaming !== true &&
        (line.status === undefined || line.status === "completed") &&
        line.phase !== "commentary" &&
        line.delivery !== "async";
      answer = finished && line.runId !== null && chatStartedRunIds.has(line.runId) ? line : null;
    } else if (line.role === "user") {
      if (answer !== null && line.runId === answer.runId) answered.add(answer.id);
      answer = null;
    }
  }
  return { last: new Set(lastByRun.values()), answered };
}

/** Whether two step lists draw the same, so a memoized working row can be kept. */
export function nukoSameBotSteps(
  left: ReadonlyArray<NukoBotStep> | undefined,
  right: ReadonlyArray<NukoBotStep> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((step, index) => {
    const other = right[index]!;
    return (
      step.id === other.id &&
      step.state === other.state &&
      step.label === other.label &&
      step.detail === other.detail &&
      step.icon === other.icon &&
      step.rawTool === other.rawTool
    );
  });
}

/**
 * What the presence row under a Bot's latest message shows: its avatar's pose and one status
 * line. `working` carries the current action.
 */
export type NukoBotPresence =
  | { readonly kind: "idle" }
  | { readonly kind: "waiting" }
  | { readonly kind: "blocked" }
  | { readonly kind: "thinking" }
  | { readonly kind: "typing" }
  | { readonly kind: "waiting-on-bots"; readonly action: string }
  | {
      readonly kind: "working";
      readonly action: string;
      readonly icon?: NukoBotStatusIcon;
      readonly rawTool?: string;
    };

export function nukoPresenceWaitingOnBots(
  presence: NukoBotPresence,
  bots: ReadonlyArray<{ readonly name: string }>,
  resolve: M = mSource,
): NukoBotPresence {
  const [first, second] = bots;
  if (presence.kind !== "idle" || first === undefined) return presence;
  const bot = first.name;
  const count = bots.length - 1;
  return {
    kind: "waiting-on-bots",
    action:
      second === undefined
        ? resolve(msg`Waiting on ${{ bot }}`)
        : count === 1
          ? resolve(msg`Waiting on ${{ bot }} and ${{ other: second.name }}`)
          : resolve(
              msg`Waiting on ${{ bot }} and ${plural({ count }, { one: part`${{ count }} other`, other: part`${{ count }} others` })}`,
            ),
  };
}

/**
 * Where the Bot's turn stands, for its presence row. After its first tool call a turn stays
 * working: models narrate between calls, so the row keeps the action (the Bot's progress line,
 * else the tool's title) instead of flickering through "Typing…".
 */
export function nukoBotPresence(input: {
  readonly running: boolean;
  /** The Bot's latest turn failed, so it is not idle and has nothing to celebrate. */
  readonly failed?: boolean;
  readonly awaitingUser: boolean;
  readonly replying: boolean;
  readonly progressLine: string | undefined;
  /** Every tool call of the turn, including those the chat draws as their own lines. */
  readonly tools: ReadonlyArray<NukoBotStep>;
  /** The turn sent or rendered something for the user, which is a tool call too. */
  readonly sentToUser?: boolean;
}): NukoBotPresence {
  if (input.awaitingUser) return { kind: "waiting" };
  if (!input.running) return input.failed === true ? { kind: "blocked" } : { kind: "idle" };
  const current = input.tools.findLast((step) => step.state === "running") ?? input.tools.at(-1);
  if (current !== undefined) {
    if (current.state === "running" && current.icon !== undefined) {
      return {
        kind: "working",
        action: current.label,
        icon: current.icon,
        ...(current.rawTool === undefined ? {} : { rawTool: current.rawTool }),
      };
    }
    if (input.progressLine) {
      return { kind: "working", action: input.progressLine };
    }
    return {
      kind: "working",
      action: current.label,
      ...(current.icon === undefined ? {} : { icon: current.icon }),
      ...(current.rawTool === undefined ? {} : { rawTool: current.rawTool }),
    };
  }
  if (input.sentToUser === true && input.progressLine) {
    return { kind: "working", action: input.progressLine };
  }
  return input.replying ? { kind: "typing" } : { kind: "thinking" };
}

/** The avatar pose for a presence: a Bot typing its reply or waiting on Bots looks up from its work. */
export function nukoBotPresencePose(
  presence: NukoBotPresence,
): "idle" | "waiting" | "blocked" | "thinking" | "working" {
  return presence.kind === "typing" || presence.kind === "waiting-on-bots" ? "idle" : presence.kind;
}

/**
 * What the avatar reacts to: a Bot typing its reply is still busy, so its `done` plays when the
 * turn ends, not when the reply starts. One that waits on Bots is not done either.
 */
export function nukoBotPresenceActivity(
  presence: NukoBotPresence,
): "idle" | "waiting" | "blocked" | "thinking" | "working" {
  return presence.kind === "typing" || presence.kind === "waiting-on-bots"
    ? "thinking"
    : presence.kind;
}

/** Whether two presences draw the same, so a memoized row can be kept. */
export function nukoSameBotPresence(left: NukoBotPresence, right: NukoBotPresence): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind !== "working") return true;
  const other = right as typeof left;
  return left.action === other.action && left.icon === other.icon && left.rawTool === other.rawTool;
}

/**
 * The turn item a message became, such as the notification that woke a run. Mirrors the server's
 * `userTurnItem` id (packages/provider-core/src/server/IdAllocator.ts), which clients cannot import.
 */
export function nukoMessageTurnItemId(messageId: string): string {
  return `turn-item:message:${encodeURIComponent(messageId)}`;
}

/** How a worker the Bot started stands now, for the line that opens it. */
export type NukoWorkerLineState = "working" | "needs-you" | "finished" | "failed" | "stopped";

/**
 * Where a worker stands, read from its shell: waiting on the owner, still running, or how its last run
 * ended. Null when this client has not loaded the worker, or it has not run yet.
 */
export function nukoWorkerLineState(
  worker: (GroupableThread & Pick<EnvironmentThreadShell, "latestRun">) | null | undefined,
): NukoWorkerLineState | null {
  if (worker == null) return null;
  const status = workerStatus(worker);
  if (status === "needs-input") return "needs-you";
  if (status === "working") return "working";
  switch (worker.latestRun?.status) {
    case "completed":
      return "finished";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "stopped";
    default:
      return null;
  }
}

/** One line in a Bot's chat for a routine that ran there, once or several times in a row. */
export interface NukoRoutineRun {
  readonly id: string;
  readonly createdAt: string;
  readonly taskId: ScheduledTaskId;
  readonly runs: number;
  readonly lastRunAt: string;
}

/**
 * The line for a routine run, given the chat's line before it: runs of the same routine with
 * nothing shown between them share one line, so an hourly routine reads as one line, not one per
 * hour. `merged` says the result replaces that previous line.
 */
export function nukoRoutineRunLine(
  previous: NukoRoutineRun | null,
  run: { readonly id: string; readonly createdAt: string; readonly taskId: ScheduledTaskId },
): { readonly line: NukoRoutineRun; readonly merged: boolean } {
  if (previous !== null && previous.taskId === run.taskId) {
    return {
      line: { ...previous, runs: previous.runs + 1, lastRunAt: run.createdAt },
      merged: true,
    };
  }
  return {
    line: {
      id: run.id,
      createdAt: run.createdAt,
      taskId: run.taskId,
      runs: 1,
      lastRunAt: run.createdAt,
    },
    merged: false,
  };
}
