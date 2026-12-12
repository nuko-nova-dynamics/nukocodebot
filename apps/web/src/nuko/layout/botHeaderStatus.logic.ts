import type { EnvironmentId, NukoOpenWorkItem } from "@t3tools/contracts";

/** A worker on the Bot's board, as far as counting it needs. */
interface BoardThread {
  readonly id: string;
  readonly environmentId: EnvironmentId;
}

/**
 * How many of a Bot's workers run and how many wait for the user, for its chat header: the Bot's
 * board (its workers on this machine) and its open work on linked machines, each thread once.
 */
export function nukoBotHeaderCounts(input: {
  readonly board: {
    readonly working: ReadonlyArray<BoardThread>;
    readonly needsYou: ReadonlyArray<BoardThread>;
  };
  readonly openWork: ReadonlyArray<NukoOpenWorkItem> | undefined;
  /** The Bot's own machine, where open work without a machine runs. */
  readonly botEnvironmentId: EnvironmentId;
}): { readonly working: number; readonly needsYou: number } {
  const keyOf = (environmentId: EnvironmentId, threadId: string) =>
    `${environmentId}\u0000${threadId}`;
  const working = new Set(input.board.working.map((t) => keyOf(t.environmentId, t.id)));
  const needsYou = new Set(input.board.needsYou.map((t) => keyOf(t.environmentId, t.id)));
  for (const item of input.openWork ?? []) {
    const environmentId = item.environmentId ?? input.botEnvironmentId;
    // This machine's workers are the board's to count; open work here is a handoff to another
    // Bot, which is not this Bot's worker.
    if (environmentId === input.botEnvironmentId) continue;
    const key = keyOf(environmentId, item.threadId);
    if (working.has(key) || needsYou.has(key)) continue;
    if (item.state === "running") working.add(key);
    else if (item.state === "needsInput") needsYou.add(key);
  }
  return { working: working.size, needsYou: needsYou.size };
}
