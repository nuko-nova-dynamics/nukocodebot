import { type NukoProposalsWaiting, ThreadId } from "@t3tools/contracts";

/** One open proposal or pending suggestion, as its store lists it. */
export interface NukoWaitingProposalRow {
  readonly botThreadId: string;
  readonly proposalId: string;
  readonly createdAt: string;
}

type Waiting = { readonly proposalId: string; readonly createdAt: string };

/**
 * Per Bot, its open proposals and pending suggestions in the order given, by thread id. A Bot with
 * neither is left out.
 */
export function nukoProposalsWaiting(
  proposals: ReadonlyArray<NukoWaitingProposalRow>,
  suggestions: ReadonlyArray<NukoWaitingProposalRow>,
): ReadonlyArray<NukoProposalsWaiting> {
  const byBot = new Map<string, { proposals: Array<Waiting>; suggestions: Array<Waiting> }>();
  const entryOf = (botThreadId: string) => {
    const entry = byBot.get(botThreadId) ?? { proposals: [], suggestions: [] };
    byBot.set(botThreadId, entry);
    return entry;
  };
  const waiting = (row: NukoWaitingProposalRow): Waiting => ({
    proposalId: row.proposalId,
    createdAt: row.createdAt,
  });
  for (const row of proposals) entryOf(row.botThreadId).proposals.push(waiting(row));
  for (const row of suggestions) entryOf(row.botThreadId).suggestions.push(waiting(row));
  return [...byBot.keys()].toSorted().map((botThreadId) => ({
    threadId: ThreadId.make(botThreadId),
    ...byBot.get(botThreadId)!,
  }));
}
