import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { visibleThreadPullRequests } from "../../sourceControl/threadPullRequests.ts";

const UPKEEP = ["idle-compact:", "pre-compact-flush:"];

const isUpkeep = (messageId: string) => UPKEEP.some((prefix) => messageId.startsWith(prefix));

export const lastTurnEndedAt = (
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "userMessageId" | "completedAt">>,
): string | undefined =>
  runs
    .flatMap(({ userMessageId, completedAt }) =>
      completedAt === null || isUpkeep(userMessageId) ? [] : [DateTime.formatIso(completedAt)],
    )
    .toSorted()
    .at(-1);

export const nukoWatchedWorker = (
  { nukoWatchAfter }: { readonly nukoWatchAfter?: number | undefined },
  { pullRequests }: Pick<OrchestrationV2ThreadShell, "pullRequests">,
  runs: Parameters<typeof lastTurnEndedAt>[0],
) => {
  if (nukoWatchAfter === undefined) return {};
  const merged = visibleThreadPullRequests(pullRequests ?? [])
    .filter(({ snapshot }) => snapshot?.state === "merged")
    .map(({ url, linkedAt }) => ({ url, linkedAt }));
  const endedAt = lastTurnEndedAt(runs);
  return {
    ...(merged.length === 0 ? {} : { nukoMergedPullRequests: merged }),
    ...(endedAt === undefined ? {} : { nukoLastTurnEndedAt: endedAt }),
  };
};
