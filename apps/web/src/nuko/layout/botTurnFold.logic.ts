import { RunId } from "@t3tools/contracts";
import { msg, mSource, part, plural } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import type { TimelineEntry } from "~/session-logic";
import type {
  MessagesTimelineRow,
  MessagesTimelineRowsInput,
} from "~/components/chat/MessagesTimeline.logic";
import { type NukoBotAction, nukoBotActionOf } from "@t3tools/shared/nuko/chatEvent";
import { nukoBotRunSteps } from "~/nuko/botUi/botSteps.logic";

/*
 * nuko: the Conversations layout's folded work in a Bot chat. A settled Bot turn's
 * worker lines, tool lines and its own tool steps fold into one line, "Worked 6 min, 3 workers",
 * that opens them. deriveBotTimelineRows calls this only while the layout is on, so Classic Bot
 * chats keep every line.
 */

type BotTurnFoldInput = Pick<
  MessagesTimelineRowsInput,
  "timelineEntries" | "latestRun" | "expandedRunIds"
>;

function isBotReply(
  row: MessagesTimelineRow | undefined,
): row is Extract<MessagesTimelineRow, { kind: "message" }> {
  return row?.kind === "message" && row.botAvatar === true && row.nukoSystemActivity === undefined;
}

/** The Bot's replies in a row sit close together, as one sender's bubbles do in a chat. */
export function groupBotReplies(rows: MessagesTimelineRow[]): MessagesTimelineRow[] {
  return rows.map((row, index) =>
    isBotReply(row) && isBotReply(rows[index + 1]) ? { ...row, groupedWithNext: true } : row,
  );
}

type BotTurnFoldRow = Extract<MessagesTimelineRow, { kind: "nuko-bot-turn-fold" }>;

/**
 * Whether a settled turn folds this action line: something the Bot did, which the user can open
 * but need not read. What asks the user (questions, a routine waiting on approval)
 * and a memory save the user may undo stay in the chat.
 */
function botActionFolds(action: NukoBotAction | null): boolean {
  switch (action?.kind) {
    case "worker":
    case "handoff":
    case "approval_rule":
      return true;
    case "routine":
      return action.action !== "waiting";
    case "memory":
      return action.saveId === undefined;
    default:
      return false;
  }
}

function entryRunId(entry: TimelineEntry): string | null {
  switch (entry.kind) {
    case "message":
      return entry.message.runId ?? null;
    case "work":
      return entry.entry.runId ?? entry.entry.projectedItem?.item.runId ?? null;
    case "event":
      return entry.projectedItem.item.runId ?? null;
    case "proposed-plan":
      return entry.proposedPlan.runId ?? null;
    default:
      return entry.runId ?? null;
  }
}

/**
 * How long a settled turn worked: the run's own start and end when the latest run is this one;
 * otherwise from its first loaded entry to its last, but only when what started the turn (a
 * message or a wake) is loaded. A turn that began above the loaded history has no known start.
 */
function botTurnDurationMs(
  entries: ReadonlyArray<TimelineEntry>,
  runId: string,
  latestRun: BotTurnFoldInput["latestRun"],
): number | null {
  if (latestRun?.runId === runId && latestRun.startedAt && latestRun.completedAt) {
    const elapsed = Date.parse(latestRun.completedAt) - Date.parse(latestRun.startedAt);
    if (Number.isFinite(elapsed)) return Math.max(0, elapsed);
  }
  const startLoaded = entries.some(
    (entry) =>
      (entry.kind === "message" &&
        entry.message.role === "user" &&
        entry.message.runId === runId &&
        entry.message.inputIntent !== "steer" &&
        entry.message.inputIntent !== "promoted_queued_to_steer") ||
      (entry.kind === "work" &&
        entry.entry.itemType === "notification" &&
        entry.entry.runId === runId),
  );
  if (!startLoaded) return null;
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (entryRunId(entry) !== runId) continue;
    const at = Date.parse(entry.createdAt);
    const until = entry.kind === "message" ? Date.parse(entry.message.updatedAt) : at;
    if (Number.isFinite(at)) start = Math.min(start, at);
    if (Number.isFinite(until)) end = Math.max(end, until);
    if (Number.isFinite(at)) end = Math.max(end, at);
  }
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
}

/** The run a chat row belongs to, when it belongs to one. */
function rowRunId(row: MessagesTimelineRow): string | null {
  switch (row.kind) {
    case "message":
      return row.message.runId ?? null;
    case "event":
      return row.projectedItem.item.runId ?? null;
    case "work":
      return row.groupedEntries[0]?.runId ?? null;
    default:
      return null;
  }
}

/**
 * Folds each settled turn's worker lines, tool lines and its own tool steps into one line where
 * the turn's lines start. Never folds the running turn, a card asking the user, an error, an
 * answer, or a reply. An open fold lists its workers and steps and shows its other lines below.
 */
export function nukoFoldBotTurns(
  rows: ReadonlyArray<MessagesTimelineRow>,
  input: BotTurnFoldInput,
  activeRunId: string | null,
  chatRunIds: ReadonlySet<string>,
  resolve: MessageResolver = mSource,
): MessagesTimelineRow[] {
  const folds = new Map<string, { readonly members: Set<number>; fold: BotTurnFoldRow }>();
  const foldFor = (runId: string, createdAt: string) => {
    let group = folds.get(runId);
    if (group === undefined) {
      group = {
        members: new Set(),
        fold: {
          kind: "nuko-bot-turn-fold",
          id: `turn-fold:${runId}`,
          createdAt,
          runId: RunId.make(runId),
          durationMs: botTurnDurationMs(input.timelineEntries, runId, input.latestRun),
          workers: [],
          steps: [],
          expanded: input.expandedRunIds?.has(RunId.make(runId)) ?? false,
        },
      };
      folds.set(runId, group);
    }
    return group;
  };
  for (const [index, row] of rows.entries()) {
    if (row.kind !== "event" || row.nukoSystemActivity !== undefined) continue;
    const runId = row.projectedItem.item.runId;
    if (runId == null || runId === activeRunId) continue;
    const action = nukoBotActionOf(row.projectedItem.item);
    if (!botActionFolds(action)) continue;
    const group = foldFor(runId, row.createdAt);
    group.members.add(index);
    if (action?.kind === "worker") {
      group.fold = {
        ...group.fold,
        workers: [
          ...group.fold.workers,
          { id: row.id, threadId: action.threadId, title: action.title },
        ],
      };
    }
  }
  // The tools a settled chat turn ran itself: one quiet step each, only inside its fold. A turn a
  // wake started (a worker finishing, a background continuation) shows only its reply; a wake that
  // arrives during a turn the user started does not change that turn.
  const wokenRuns = new Set<string>();
  const startedRuns = new Set<string>();
  for (const entry of input.timelineEntries) {
    const runId = entryRunId(entry);
    if (runId === null || startedRuns.has(runId)) continue;
    startedRuns.add(runId);
    if (entry.kind !== "work" || entry.entry.itemType !== "notification") continue;
    const item = entry.entry.projectedItem?.item;
    if (!(item?.type === "notification" && item.source?.kind === "nuko_bot_group")) {
      wokenRuns.add(runId);
    }
  }
  const toolRuns = new Set<string>();
  for (const entry of input.timelineEntries) {
    if (entry.kind !== "work") continue;
    const runId = entry.entry.runId;
    if (runId == null || runId === activeRunId || !chatRunIds.has(runId) || wokenRuns.has(runId)) {
      continue;
    }
    toolRuns.add(runId);
  }
  // A question or approval is a decision, never a tool step.
  const decisions = new Set(
    input.timelineEntries.flatMap((entry) => {
      if (entry.kind !== "work") return [];
      const type = entry.entry.projectedItem?.item.type;
      return entry.entry.questionAnswer !== undefined ||
        type === "user_input_request" ||
        type === "approval_request"
        ? [entry.id]
        : [];
    }),
  );
  for (const runId of toolRuns) {
    const steps = nukoBotRunSteps(input.timelineEntries, runId, false, resolve).filter(
      (step) => !decisions.has(step.id),
    );
    if (steps.length === 0) continue;
    const group = foldFor(runId, "");
    group.fold = { ...group.fold, steps };
  }
  if (folds.size === 0) return [...rows];
  // Each fold sits where its turn's own lines start: before the first line of the run that is
  // not the user's message, or after the user's message when the turn drew nothing else.
  const anchors = new Map<number, BotTurnFoldRow[]>();
  const pageRuns = new Map(
    input.timelineEntries.flatMap((entry) =>
      entry.kind === "html-render" ? [[entry.id, entryRunId(entry)] as const] : [],
    ),
  );
  for (const [runId, group] of folds) {
    let first = -1;
    let lastOfRun = -1;
    for (const [index, row] of rows.entries()) {
      if ((rowRunId(row) ?? pageRuns.get(row.id)) !== runId) continue;
      lastOfRun = index;
      if (first < 0 && !(row.kind === "message" && row.message.role === "user")) first = index;
    }
    const at = first >= 0 ? first : lastOfRun >= 0 ? lastOfRun + 1 : -1;
    if (at < 0) continue;
    const anchorRow = rows[Math.min(at, rows.length - 1)];
    const fold =
      group.fold.createdAt === "" && anchorRow !== undefined
        ? { ...group.fold, createdAt: anchorRow.createdAt ?? "" }
        : group.fold;
    group.fold = fold;
    anchors.set(at, [...(anchors.get(at) ?? []), fold]);
  }
  const result: MessagesTimelineRow[] = [];
  const pushFolds = (index: number) => {
    for (const fold of anchors.get(index) ?? []) result.push(fold);
  };
  for (const [index, row] of rows.entries()) {
    pushFolds(index);
    const runId = rowRunId(row);
    const group = runId === null ? undefined : folds.get(runId);
    if (group === undefined || !group.members.has(index)) {
      result.push(row);
      continue;
    }
    const isWorker = group.fold.workers.some((worker) => worker.id === row.id);
    if (group.fold.expanded && !isWorker) result.push(row);
  }
  pushFolds(rows.length);
  return result;
}

/** A turn's time as the fold line says it: seconds, minutes, or hours and minutes. */
function botTurnDurationText(durationMs: number, resolve: MessageResolver): string {
  const seconds = Math.max(1, Math.round(durationMs / 1_000));
  if (seconds < 60) {
    return resolve(msg({ context: "how long a Bot worked, in seconds" })`${{ seconds }} sec`);
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return resolve(msg({ context: "how long a Bot worked, in minutes" })`${{ minutes }} min`);
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0
    ? resolve(msg({ context: "how long a Bot worked, in hours" })`${{ hours }} h`)
    : resolve(
        msg({ context: "how long a Bot worked, in hours and minutes" })`${{ hours }} h ${{
          minutes: rest,
        }} min`,
      );
}

/** "Worked 6 min, 3 workers": the fold line's label, without the workers part when it has none. */
export function nukoBotTurnFoldLabel(
  fold: Pick<BotTurnFoldRow, "durationMs" | "workers">,
  resolve: MessageResolver = mSource,
): string {
  const count = fold.workers.length;
  const workers =
    count === 0
      ? null
      : resolve(
          msg`${plural(
            { count },
            {
              one: part`${{ count }} worker`,
              other: part`${{ count }} workers`,
            },
          )}`,
        );
  const duration = fold.durationMs === null ? null : botTurnDurationText(fold.durationMs, resolve);
  if (duration !== null && workers !== null) {
    return resolve(msg`Worked ${{ duration }}, ${{ workers }}`);
  }
  if (duration !== null) return resolve(msg`Worked ${{ duration }}`);
  if (workers !== null) return resolve(msg`Worked, ${{ workers }}`);
  return resolve(msg("Worked"));
}
