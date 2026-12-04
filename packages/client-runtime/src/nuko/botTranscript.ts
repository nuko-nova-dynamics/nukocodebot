import type { EnvironmentThreadShell } from "../state/models.ts";
import { type GroupableThread, workerStatus } from "../state/threadGrouping.ts";
import {
  type WorkLogPresentationEntry,
  workEntryDisplayIndicatesToolFailure,
} from "../work-log/presentation.ts";
import type { ScheduledTaskId } from "@t3tools/contracts";

/** One thing a running Bot did, for the step list under its working line. */
export interface NukoBotStep {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly state: "running" | "done" | "failed";
}

/**
 * A work entry of the Bot's running turn as a step: its tool calls and failures. Thoughts, wakes
 * and other notes are not steps. The caller leaves out the actions the chat draws as their own
 * lines.
 */
export function nukoBotStepOf(
  id: string,
  work: WorkLogPresentationEntry & { readonly sourceActivityKind?: string },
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
  const detail = (work.detail ?? work.command)?.trim();
  return {
    id,
    label: work.toolTitle ?? work.label,
    ...(detail ? { detail } : {}),
    state: failed ? "failed" : work.toolLifecycleStatus === "inProgress" ? "running" : "done",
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
      readonly streaming?: boolean;
      /** The turn item's status; a reply a steer cut off is `interrupted`. */
      readonly status?: string | undefined;
      /** The provider's own label for an assistant message, when it gives one. */
      readonly phase?: string | undefined;
    }
  | {
      readonly role: "work";
      /** Set on a question card the user answered: a chat input of that turn, folded into it. */
      readonly answeredRunId?: string | null | undefined;
    };

/**
 * The Bot's replies: each turn's last message with text (`last`), and completed text that the
 * next message of its turn directly follows, once a chat input opened that turn (`answered`).
 * A tool call between them, or the provider calling it commentary, makes the text narration.
 */
export function nukoBotReplies(
  lines: Iterable<NukoBotReplyLine>,
  /** The messages that make a turn a chat: the user's or another agent's, and the setup prompt. */
  chatInputIds: ReadonlySet<string>,
): { readonly last: ReadonlySet<string>; readonly answered: ReadonlySet<string> } {
  const all = [...lines];
  // Text a wake or routine turn wrote before a chat input joined it stays private. Known only
  // when the turn is not the first loaded one (so its start is loaded) and the join is loaded.
  let firstRunId: string | null = null;
  const joinedAt = new Map<string, number>();
  for (const [index, line] of all.entries()) {
    const runId = line.role === "work" ? line.answeredRunId : line.runId;
    if (runId == null) continue;
    firstRunId ??= runId;
    const chatInput = line.role === "work" || (line.role === "user" && chatInputIds.has(line.id));
    if (chatInput && !joinedAt.has(runId)) joinedAt.set(runId, index);
  }
  const lastByRun = new Map<string, string>();
  const answered = new Set<string>();
  let chatRunId: string | null = null;
  let answer: { readonly id: string; readonly runId: string | null } | null = null;
  for (const [index, line] of all.entries()) {
    if (line.role === "work") {
      answer = null;
      if (line.answeredRunId != null) chatRunId = line.answeredRunId;
    } else if (line.role === "assistant") {
      if (line.text.trim() === "") continue;
      if (
        line.runId !== null &&
        line.runId !== firstRunId &&
        index < (joinedAt.get(line.runId) ?? -1)
      ) {
        answer = null;
        continue;
      }
      lastByRun.set(line.runId ?? line.id, line.id);
      const finished =
        line.streaming !== true &&
        (line.status === undefined || line.status === "completed") &&
        line.phase !== "commentary";
      answer = finished && line.runId !== null && line.runId === chatRunId ? line : null;
    } else if (line.role === "user") {
      if (answer !== null && line.runId === answer.runId) answered.add(answer.id);
      answer = null;
      if (line.runId !== null && chatInputIds.has(line.id)) chatRunId = line.runId;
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
      step.detail === other.detail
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
  | { readonly kind: "working"; readonly action: string };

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
    return { kind: "working", action: input.progressLine || current.label };
  }
  if (input.sentToUser === true && input.progressLine) {
    return { kind: "working", action: input.progressLine };
  }
  return input.replying ? { kind: "typing" } : { kind: "thinking" };
}

/** The avatar pose for a presence: a Bot typing its reply looks up from its work. */
export function nukoBotPresencePose(
  presence: NukoBotPresence,
): "idle" | "waiting" | "blocked" | "thinking" | "working" {
  return presence.kind === "typing" ? "idle" : presence.kind;
}

/**
 * What the avatar reacts to: a Bot typing its reply is still busy, so its `done` plays when the
 * turn ends, not when the reply starts.
 */
export function nukoBotPresenceActivity(
  presence: NukoBotPresence,
): "idle" | "waiting" | "blocked" | "thinking" | "working" {
  return presence.kind === "typing" ? "thinking" : presence.kind;
}

/** Whether two presences draw the same, so a memoized row can be kept. */
export function nukoSameBotPresence(left: NukoBotPresence, right: NukoBotPresence): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind !== "working" || left.action === (right as typeof left).action;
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
 * Where a worker stands, read from its shell: waiting on Julio, still running, or how its last run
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
