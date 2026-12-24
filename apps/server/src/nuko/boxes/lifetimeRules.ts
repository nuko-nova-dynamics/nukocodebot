import type { NukoBotQuestion, OrchestratorMcpThreadListItem } from "@t3tools/contracts";

import { hourlyCostUsd } from "./limits.ts";
import type { BoxLifetimeRow, BoxPullRequestRow } from "./lifetimeStore.ts";
import type { BoxRow } from "./store.ts";

/** A delegated child's box goes this long after its run ended with no open pull request. */
export const CHILD_GRACE_MS = 2 * 3_600_000;

export type DeleteReason =
  | "settled"
  | "merged"
  | "parent-settled"
  | "child-finished"
  | "expired"
  | "owner";

/**
 * Why the box should go now, or null to keep it (design doc, "Lifetime and delete"). A delegated
 * child settles itself when its run ends, so only its parent's settle counts for it. An open pull
 * request keeps a finished box that is not settled.
 */
export const deleteReason = (input: {
  readonly row: Pick<BoxRow, "parent_thread_id">;
  readonly life: Pick<BoxLifetimeRow, "watching" | "turn_ended_at" | "settled_at">;
  readonly pullRequests: ReadonlyArray<Pick<BoxPullRequestRow, "state">>;
  readonly parentSettled: boolean;
  readonly nowMs: number;
}): DeleteReason | null => {
  const { row, life, pullRequests } = input;
  const ended = life.watching === 0 && life.turn_ended_at !== null;
  const open = pullRequests.some((pr) => pr.state === null || pr.state === "open");
  if (row.parent_thread_id !== null) {
    if (input.parentSettled) return "parent-settled";
    if (!ended || open) return null;
    const endedMs = Date.parse(life.turn_ended_at!);
    return Number.isFinite(endedMs) && input.nowMs - endedMs >= CHILD_GRACE_MS
      ? "child-finished"
      : null;
  }
  if (life.settled_at !== null) return "settled";
  if (ended && pullRequests.length > 0 && pullRequests.every((pr) => pr.state === "merged"))
    return "merged";
  return null;
};

export const threadOpen = (
  thread: Pick<OrchestratorMcpThreadListItem, "settled" | "relationshipToParent" | "movedTo">,
) => !thread.settled && thread.relationshipToParent !== "subagent" && thread.movedTo === undefined;

/**
 * The box's cost from creation to `endMs`, priced as running the whole time: an upper bound, the
 * same one the daily stop uses, until the spend watcher records running intervals.
 */
export const upperBoundCostUsd = (row: Pick<BoxRow, "size" | "created_at">, endMs: number) => {
  const startMs = Date.parse(row.created_at);
  if (!Number.isFinite(startMs) || endMs <= startMs) return 0;
  return Math.round(((endMs - startMs) / 3_600_000) * hourlyCostUsd(row.size) * 10_000) / 10_000;
};

/** A GitHub pull request URL, normalized, or null. */
export const pullRequestUrl = (value: string) => {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(
    value.trim(),
  );
  return match === null ? null : `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`;
};

/** `gh pr view --json state`'s OPEN, CLOSED or MERGED, as the ledger stores it. */
export const pullRequestState = (ghState: string) => {
  const state = ghState.trim().toLowerCase();
  return state === "open" || state === "closed" || state === "merged" ? state : null;
};

/**
 * What a kept box's card says to do: option 0 deletes, any other keeps, a card dismissed, closed
 * or gone keeps it too. The chief of staff answers reporting Bots' cards for the owner, so its pick
 * counts like the owner's; only an open card waits.
 */
export const boxCardAnswer = (
  question: Pick<NukoBotQuestion, "status" | "closed" | "picked" | "answer"> | null,
): "pending" | "delete" | "keep" | "closed" => {
  if (question === null || question.closed !== undefined) return "closed";
  if (question.status === "open") return "pending";
  const picked =
    question.picked?.[0] ??
    (question.answer !== null && "option" in question.answer ? question.answer.option : undefined);
  return picked === 0 ? "delete" : "keep";
};
