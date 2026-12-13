import { type NukoProposalsWaiting, ThreadId } from "@t3tools/contracts";

/** One open proposal, as its store lists it. */
export interface NukoWaitingProposalRow {
  readonly botThreadId: string;
  readonly proposalId: string;
  readonly createdAt: string;
}

/** Per Bot, its open proposals in the order given, by thread id. A Bot with none is left out. */
export function nukoProposalsWaiting(
  proposals: ReadonlyArray<NukoWaitingProposalRow>,
): ReadonlyArray<NukoProposalsWaiting> {
  const byBot = new Map<
    string,
    Array<{ readonly proposalId: string; readonly createdAt: string }>
  >();
  for (const row of proposals) {
    const entry = byBot.get(row.botThreadId) ?? [];
    entry.push({ proposalId: row.proposalId, createdAt: row.createdAt });
    byBot.set(row.botThreadId, entry);
  }
  return [...byBot.keys()].toSorted().map((botThreadId) => ({
    threadId: ThreadId.make(botThreadId),
    proposals: byBot.get(botThreadId)!,
    suggestions: [],
  }));
}
