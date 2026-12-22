import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  nukoWorkerFailureReason,
  nukoWorkerOutcome,
  type NukoWorkerOutcome,
} from "@t3tools/client-runtime/nuko/worker-outcome";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { type BotGroups, botWorkersBoard } from "@t3tools/client-runtime/state/thread-grouping";
import { nukoBotLatestLine, type ScopedThreadRef } from "@t3tools/contracts";

/** One line of Bot home's "What's been happening". */
export type HomeFeedEvent<T> =
  | {
      readonly kind: "message";
      readonly key: string;
      readonly at: string;
      readonly bot: T;
      /** The start of what the Bot said. */
      readonly text: string;
      readonly opens: ScopedThreadRef;
    }
  | {
      readonly kind: NukoWorkerOutcome | "started";
      readonly key: string;
      readonly at: string;
      readonly bot: T;
      /** The worker's thread title. */
      readonly text: string;
      readonly reason?: string;
      readonly opens: ScopedThreadRef;
    };

/** How many lines the feed shows. */
const HOME_FEED_LIMIT = 8;

const validTime = (value: string | null | undefined): value is string =>
  value !== null && value !== undefined && !Number.isNaN(Date.parse(value));

/**
 * What the Bots did lately, newest first, from the thread shells this client already holds: each
 * Bot's latest message to the user, and each worker that started or ended, and how it ended. Nothing is fetched
 * for it.
 */
export function buildHomeFeed<T extends EnvironmentThreadShell>(
  groups: BotGroups<T>,
  limit = HOME_FEED_LIMIT,
): ReadonlyArray<HomeFeedEvent<T>> {
  const events: Array<HomeFeedEvent<T>> = [];
  for (const bot of groups.bots) {
    const botRef = scopeThreadRef(bot.environmentId, bot.id);
    const botKey = scopedThreadKey(botRef);
    const line = nukoBotLatestLine(bot.botConfig);
    if (line !== undefined && !line.byUser && line.text !== undefined && validTime(line.at)) {
      events.push({
        kind: "message",
        key: `message:${botKey}`,
        at: line.at,
        bot,
        text: line.text,
        opens: botRef,
      });
    }
    const board = botWorkersBoard(groups, botKey);
    for (const worker of board.done) {
      const at = worker.latestRun?.completedAt ?? worker.updatedAt;
      if (!validTime(at)) continue;
      const reason = nukoWorkerFailureReason(worker);
      events.push({
        kind: nukoWorkerOutcome(worker),
        key: `ended:${worker.environmentId}:${worker.id}`,
        at,
        bot,
        text: worker.title,
        ...(reason === null ? {} : { reason }),
        opens: scopeThreadRef(worker.environmentId, worker.id),
      });
    }
    for (const worker of [...board.working, ...board.needsYou]) {
      const at = worker.latestRun?.startedAt ?? worker.createdAt;
      if (!validTime(at)) continue;
      events.push({
        kind: "started",
        key: `started:${worker.environmentId}:${worker.id}`,
        at,
        bot,
        text: worker.title,
        opens: scopeThreadRef(worker.environmentId, worker.id),
      });
    }
  }
  return events
    .toSorted((left, right) => Date.parse(right.at) - Date.parse(left.at))
    .slice(0, limit);
}
