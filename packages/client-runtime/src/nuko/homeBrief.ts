import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import { type EnvironmentThreadShell, threadRuntimeIsActive } from "../state/models.ts";
import { type BotGroups, botWorkersBoard } from "../state/threadGrouping.ts";
import { type DeskItem, deskDecisionKey } from "./desk.ts";
import { nukoEndedWorkers, nukoWorkerFailureReason, nukoWorkerOutcome } from "./workerOutcome.ts";

export interface HomeFailure<T> {
  readonly key: string;
  readonly bot: T;
  readonly worker: T;
  readonly reason: string | null;
  readonly at: string;
  readonly botIsWorking: boolean;
}

export interface HomeFinished<T> {
  readonly key: string;
  readonly bot: T;
  readonly worker: T;
  readonly at: string;
}

const HOME_FINISHED_WINDOW_MS = 24 * 60 * 60_000;

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const endedAt = (worker: Pick<EnvironmentThreadShell, "latestRun" | "updatedAt">) =>
  worker.latestRun?.completedAt ?? worker.updatedAt;

const newestFirst = (left: { readonly at: string }, right: { readonly at: string }) =>
  Date.parse(right.at) - Date.parse(left.at);

export function homeFailures<T extends EnvironmentThreadShell>(
  groups: BotGroups<T>,
): ReadonlyArray<HomeFailure<T>> {
  return groups.bots
    .flatMap((bot) =>
      nukoEndedWorkers(botWorkersBoard(groups, keyOf(bot)).done).failed.map((worker) => ({
        key: keyOf(worker),
        bot,
        worker,
        reason: nukoWorkerFailureReason(worker),
        at: endedAt(worker),
        botIsWorking: threadRuntimeIsActive(bot.runtime),
      })),
    )
    .sort(newestFirst);
}

export function nukoHandledApproval(board: {
  readonly needsYou: ReadonlyArray<
    Pick<EnvironmentThreadShell, "title" | "hasPendingApprovals" | "hasPendingUserInput">
  >;
}): string | null {
  const worker = board.needsYou.find(
    (candidate) => candidate.hasPendingApprovals && !candidate.hasPendingUserInput,
  );
  return worker?.title ?? null;
}

export function userWroteSinceFailure<T extends EnvironmentThreadShell>(
  failure: Pick<HomeFailure<T>, "bot" | "at">,
): boolean {
  const { latestUserAuthoredMessageAt: authored, latestUserMessageAt } = failure.bot;
  const wrote = authored === undefined ? latestUserMessageAt : authored;
  return wrote !== null && Date.parse(wrote) > Date.parse(failure.at);
}

export function homeFinished<T extends EnvironmentThreadShell>(
  groups: BotGroups<T>,
  now: number,
): ReadonlyArray<HomeFinished<T>> {
  return groups.bots
    .flatMap((bot) =>
      botWorkersBoard(groups, keyOf(bot))
        .done.filter((worker) => nukoWorkerOutcome(worker) === "finished")
        .map((worker) => ({ key: keyOf(worker), bot, worker, at: endedAt(worker) })),
    )
    .filter((entry) => now - Date.parse(entry.at) < HOME_FINISHED_WINDOW_MS)
    .sort(newestFirst);
}

export const isDecision = <T>(item: Pick<DeskItem<T>, "kind">) => item.kind !== "message";

export function homeDecisions<T extends EnvironmentThreadShell>(
  queue: ReadonlyArray<DeskItem<T>>,
  skipped: ReadonlyArray<string>,
): ReadonlyArray<DeskItem<T>> {
  const place = (item: DeskItem<T>) => skipped.indexOf(deskDecisionKey(item));
  const holdsUpWork = (item: DeskItem<T>) => Number(item.worker === null);
  return queue
    .filter(isDecision)
    .sort((left, right) => place(left) - place(right) || holdsUpWork(left) - holdsUpWork(right));
}

const RECOMMENDED = /\s*[([]recommended[)\]]\s*$/i;

export function nukoOptionLabel(label: string): {
  readonly text: string;
  readonly recommended: boolean;
} {
  const text = label.replace(RECOMMENDED, "");
  return text !== "" && text !== label
    ? { text, recommended: true }
    : { text: label, recommended: false };
}
